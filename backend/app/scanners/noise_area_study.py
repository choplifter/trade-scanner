"""The "noise area" intraday momentum rules on SPY and QQQ.

Zarattini, Aziz, Barbon: "Beat the Market: An Effective Intraday Momentum
Strategy for S&P500 ETF (SPY)", 2024, the final model (stop at the current
band and the VWAP):

- The noise area at a time of day is the average absolute move from the open
  to that time over the last 14 sessions, laid above the higher and below the
  lower of today's open and yesterday's close.
- Every full and half hour from 10:00 ET: long above the area and the session
  VWAP, short below both, flat otherwise. So a long is closed on the first
  half hour that finds price under the band or the VWAP, whichever is higher.
- Whatever is open is closed at the bell.

Shares are the day's opening equity over the opening price, once at one times
and once at the paper's volatility target (2 % a day over 14-day volatility,
at most four times). Decided on the 5-minute candle that ends at the half
hour, filled at the next one's open. Yesterday's close is not adjusted for
the dividend, which shifts one band by about 0.3 % on four days a year.

chart_view is the same rules as the chart draws them (Levels -> Noise Area).
"""

import math
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from pathlib import Path

from app.alpaca.client import AlpacaClients
from app.scanners.bar_cache import DEFAULT_CACHE_DIR, get_cached_5m_bars_multi
from app.scanners.opening_range_study import BAR, PAIR, regular_days
from app.services.market_clock import ET, sessions_between

LOOKBACK = 14
FIRST_CHECK = time(10, 0)
TARGET_VOL = 0.02
MAX_LEVERAGE = 4.0
YEAR = 252
# Sessions the chart shows: those of an intraday chart (bars._INTRADAY_SESSION_LOOKBACK).
CHART_SESSIONS = 10


@dataclass(frozen=True)
class Trade:
    day: date
    side: int
    entry_at: datetime
    entry: float
    exit: float
    ret: float  # after costs, on the day's opening price


@dataclass(frozen=True)
class Day:
    day: date
    trades: list[Trade]
    leverage: float  # the volatility target's

    @property
    def ret(self) -> float:
        return sum(t.ret for t in self.trades)


def _checks(bars: list, closed: time = time(16, 0)) -> dict[time, tuple[int, float, float]]:
    """At each full and half hour from FIRST_CHECK to before the bell: the
    index of the candle filled into (one past the last while that candle is
    still to come), the price then and the session VWAP up to then."""
    traded = volume = 0.0
    out = {}
    for i, b in enumerate(bars):
        traded += (getattr(b, "vwap", None) or (b.high + b.low + b.close) / 3) * b.volume
        volume += b.volume
        at = (b.timestamp + BAR).astimezone(ET).time()
        if FIRST_CHECK <= at < closed and at.minute % 30 == 0:
            out[at] = (i + 1, b.close, traded / volume if volume else b.close)
    return out


def _usual(moves: dict[date, dict[time, float]], before: list[date]) -> dict[time, float]:
    """The average move from the open by each time of day over the sessions
    `before`; a half day among them has no afternoon to average."""
    seen: dict[time, list[float]] = {}
    for d in before:
        for at, move in moves[d].items():
            seen.setdefault(at, []).append(move)
    return {at: sum(own) / len(own) for at, own in seen.items()}


def _bands(opened: float, prev_close: float, usual: dict[time, float]) -> dict[time, tuple[float, float]]:
    high, low = max(opened, prev_close), min(opened, prev_close)
    return {at: (low * (1 - move), high * (1 + move)) for at, move in usual.items()}


def _bound(side: int, band: tuple[float, float], vwap: float) -> float:
    """What the price has to be beyond for the position on `side`."""
    lower, upper = band
    return max(upper, vwap) if side > 0 else min(lower, vwap)


def _turns(checks: dict, bands: dict) -> list[tuple[time, int, int]]:
    """Each check that changed the position: when, the candle filled into and
    the new side (1 long, -1 short, 0 flat)."""
    out, side = [], 0
    for at, (i, price, vwap) in sorted(checks.items()):
        if at not in bands:
            continue
        want = 1 if price > _bound(1, bands[at], vwap) else -1 if price < _bound(-1, bands[at], vwap) else 0
        if want != side:
            out.append((at, i, want))
            side = want
    return out


def replay_day(day: date, bars: list, checks: dict, bands: dict[time, tuple[float, float]], cost_bps: float) -> list[Trade]:
    opened = bars[0].open
    trades: list[Trade] = []
    side, entry, entry_at = 0, 0.0, None

    def leave(price: float) -> None:
        cost = (entry + price) * cost_bps / 10_000
        trades.append(Trade(day, side, entry_at, entry, price, (side * (price - entry) - cost) / opened))

    for _, i, want in _turns(checks, bands):
        if side:
            leave(bars[i].open)
        side, entry, entry_at = want, bars[i].open, bars[i].timestamp.astimezone(ET)
    if side:
        leave(bars[-1].close)
    return trades


def replay(days: dict[date, list], cost_bps: float = 1.0) -> list[Day]:
    """Every session after the first LOOKBACK + 1, traded or not."""
    order = sorted(days)
    checks = {d: _checks(days[d], (days[d][-1].timestamp + BAR).astimezone(ET).time()) for d in order}
    moves = {d: {at: abs(price / days[d][0].open - 1) for at, (_, price, _) in checks[d].items()} for d in order}
    closes = [days[d][-1].close for d in order]
    out = []
    for n in range(LOOKBACK + 1, len(order)):
        d, bars = order[n], days[order[n]]
        bands = _bands(bars[0].open, closes[n - 1], _usual(moves, order[n - LOOKBACK : n]))
        rets = [closes[k] / closes[k - 1] - 1 for k in range(n - LOOKBACK, n)]
        mean = sum(rets) / LOOKBACK
        vol = math.sqrt(sum((r - mean) ** 2 for r in rets) / (LOOKBACK - 1))
        leverage = min(MAX_LEVERAGE, TARGET_VOL / vol) if vol else MAX_LEVERAGE
        out.append(Day(d, replay_day(d, bars, checks[d], bands, cost_bps), leverage))
    return out


def chart_view(bars: list, as_of: datetime) -> list[dict]:
    """The last sessions' zones and signals from 5-minute bars, as known at
    `as_of`: the candle still forming is not looked at. The zone of every
    check of a session is known from its open on. Times are unix seconds."""
    bars = [b for b in bars if b.timestamp + BAR <= as_of]
    if not bars:
        return []
    sessions = sessions_between(bars[0].timestamp.astimezone(ET).date(), as_of.astimezone(ET).date())
    days = regular_days(bars, sessions, running=True)
    order = sorted(days)
    checks = {d: _checks(days[d], sessions[d][1].time()) for d in order}
    moves = {d: {at: abs(price / days[d][0].open - 1) for at, (_, price, _) in checks[d].items()} for d in order}
    out = []
    for n in range(max(LOOKBACK, len(order) - CHART_SESSIONS), len(order)):
        d, own = order[n], days[order[n]]
        opened, closed = sessions[d]
        bands = _bands(own[0].open, days[order[n - 1]][-1].close, _usual(moves, order[n - LOOKBACK : n]))
        steps, at = [], datetime.combine(d, FIRST_CHECK, tzinfo=ET)
        while at < closed:
            if at.time() in bands:
                lower, upper = bands[at.time()]
                steps.append({"t": int(at.timestamp()), "lower": lower, "upper": upper})
            at += timedelta(minutes=30)
        turns, before = [], 0
        for at, i, side in _turns(checks[d], bands):
            _, seen, vwap = checks[d][at]
            # What decided it: the new side's bound, or the one the position
            # fell back behind.
            bound = _bound(side or before, bands[at], vwap)
            turns.append({
                "t": int(datetime.combine(d, at, tzinfo=ET).timestamp()),
                "side": side,
                "price": own[i].open if i < len(own) else own[-1].close,
                "seen": seen,
                "bound": bound,
                "by_vwap": bound == vwap,
            })
            before = side
        if turns and turns[-1]["side"] and own[-1].timestamp + BAR >= closed:
            turns.append({"t": int(closed.timestamp()), "side": 0, "price": own[-1].close})
        checked = [int(datetime.combine(d, at, tzinfo=ET).timestamp()) for at in checks[d]]
        out.append({
            "open": int(opened.timestamp()),
            "close": int(closed.timestamp()),
            "steps": steps,
            "turns": turns,
            "checked": max(checked, default=None),
        })
    return out


def curve(rets: list[float]) -> dict:
    """What a series of daily returns, compounded, came to."""
    n = len(rets)
    mean = sum(rets) / n if n else 0.0
    vol = math.sqrt(sum((r - mean) ** 2 for r in rets) / (n - 1)) if n > 1 else 0.0
    equity = peak = 1.0
    worst = 0.0
    for r in rets:
        equity *= 1 + r
        peak = max(peak, equity)
        worst = max(worst, 1 - equity / peak)
    return {
        "total": equity - 1,
        "yearly": equity ** (YEAR / n) - 1 if n and equity > 0 else None,
        "sharpe": mean / vol * math.sqrt(YEAR) if vol else None,
        "t": mean / vol * math.sqrt(n) if vol else None,
        "drawdown": worst,
    }


def summarise(rets: list[float], trades: list[Trade], label: str) -> dict:
    n = len(trades)
    return {
        "label": label,
        "trades": n,
        "won": sum(t.ret > 0 for t in trades) / n if n else None,
        "avg_bps": sum(t.ret for t in trades) / n * 10_000 if n else None,
        **curve(rets),
    }


def report(replayed: list[Day], days: dict[date, list]) -> list[dict]:
    """The strategy at one times and at the volatility target, its two sides,
    its years, and holding the ETF over the same sessions."""
    if not replayed:
        return []
    trades = [t for d in replayed for t in d.trades]
    rows = [
        summarise([d.ret for d in replayed], trades, "all trades"),
        summarise([d.ret * d.leverage for d in replayed], trades, "volatility target, up to 4x"),
    ]
    for label, side in (("long", 1), ("short", -1)):
        rows.append(summarise(
            [sum(t.ret for t in d.trades if t.side == side) for d in replayed], [t for t in trades if t.side == side], label
        ))
    for year in sorted({d.day.year for d in replayed}):
        own = [d for d in replayed if d.day.year == year]
        rows.append(summarise([d.ret for d in own], [t for d in own for t in d.trades], str(year)))
    order = sorted(days)
    closes = [days[d][-1].close for d in order]
    held = [b / a - 1 for a, b in zip(closes, closes[1:])][-len(replayed):]
    rows.append(summarise(held, [], "just holding it"))
    return rows


async def run_noise_area_study(
    clients: AlpacaClients,
    lookback_days: int = 1100,
    cost_bps: float = 1.0,
    cache_dir: Path = DEFAULT_CACHE_DIR,
    force_refresh: bool = False,
) -> dict:
    bars = await get_cached_5m_bars_multi(
        clients, list(PAIR), lookback_days, cache_dir=cache_dir, force_refresh=force_refresh
    )
    rows, seen = [], []
    for symbol in PAIR:
        own = bars.get(symbol) or []
        if not own:
            continue
        sessions = sessions_between(own[0].timestamp.astimezone(ET).date(), own[-1].timestamp.astimezone(ET).date())
        days = regular_days(own, sessions)
        replayed = replay(days, cost_bps)
        seen = [d.day for d in replayed] or seen
        rows += [{"symbol": symbol, **row} for row in report(replayed, days)]
    return {"sessions": len(seen), "first": seen[0] if seen else None, "last": seen[-1] if seen else None, "rows": rows}
