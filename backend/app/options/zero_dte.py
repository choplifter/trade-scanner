"""0DTE put credit spreads on SPY, backtested on Alpaca's real option bars.

Each trading day: at a fixed entry time, sell the same-day put nearest a
target delta and buy the one `width` dollars below it; close early if the
spread's value reaches a stop multiple of the credit (or falls to a profit
target), otherwise let it settle on SPY's 16:00 close.

What the data can and cannot say, because it decides how far to trust the
result:

- Prices are Alpaca's option *trade* bars (one-minute OHLC of prints).
  Alpaca keeps no historical bid/ask for options, so a fill is the last
  trade at or before the minute, and the crossing cost is modelled as a
  fixed `slippage` per leg per side. SPY's same-day puts trade every few
  seconds near the money, so a recent print is close to the mid; far out
  of the money they print less often, which is why a price older than
  `stale_minutes` is not used.
- Delta at entry comes from the IV solved out of that print (Black-Scholes,
  time to the 16:00 close in calendar minutes). It picks the strike the way
  a trader looking at the chain would; it is not the broker's delta.
- The stop is checked on minute closes of both legs, each no older than
  `stale_minutes`. A gap through the stop inside a minute fills at that
  minute's value, not at the stop -- the real fill is often worse still.
- Settlement is cash at intrinsic on SPY's last regular-session close. SPY
  options are physically settled: a close between the strikes leaves an
  assignment (shares over the night) the backtest does not price. Those
  days are counted as `pinned` so the risk is visible.
- History starts where Alpaca's option bars do (early 2024).

Pure core (simulate_day, summarize) and an async fetcher (load_day) that
caches each day's bars on disk, so a second run with other parameters
fetches nothing.
"""

from __future__ import annotations

import asyncio
import logging
import math
import pickle
from dataclasses import asdict, dataclass, field
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path

from app.options.payoff import bs_greeks, implied_vol
from app.services.market_clock import ET, sessions_between

logger = logging.getLogger(__name__)

CACHE_DIR = Path(__file__).resolve().parent.parent.parent / ".cache" / "zero_dte"
MINUTES_PER_YEAR = 365 * 24 * 60
# How far below the open the fetched strikes reach. 5 % was not enough: on
# the crash days (5 Aug 2024, the April 2025 tariff week) implied vol ran
# near 100 % and a 0.05-delta put sat further out than that -- the very
# days a backtest must not lose. A day is refetched when even its lowest
# strike was still worth more than COVERED_PRICE (see covers).
STRIKE_REACH = 0.12
COVERED_PRICE = 0.10
# And above the open: a put just under the spot after a rally (a 0.20-delta
# short at 13:00) lies above the open's price.
STRIKE_REACH_UP = 0.03
# Same-day calls, for the iron condor (app.options.zero_dte_condor): from
# the day's low up this far above the open (and above the day's high) plus
# CALL_WING for the long leg. 6 % reaches a 0.05-delta call even at the
# ~100 % implied vol of a crash day.
CALL_REACH = 0.06
CALL_WING = 10
# Alpaca's option bar history begins here.
FIRST_DAY = date(2024, 2, 1)


@dataclass(frozen=True)
class Params:
    underlying: str = "SPY"
    entry: time = time(10, 0)  # ET
    short_delta: float = 0.10
    width: float = 2.0  # dollars between the strikes
    stop_mult: float | None = 2.0  # close when the spread is worth this x the credit
    take_profit: float | None = None  # close when this share of the credit is earned
    slippage: float = 0.01  # per leg per side, per share
    fee: float = 0.03  # per contract per leg per side (regulatory and clearing)
    stale_minutes: int = 5
    min_credit: float = 0.05  # per share; below it the day is skipped


@dataclass
class Trade:
    day: str
    spot: float
    short_strike: float
    long_strike: float
    short_delta: float
    credit: float  # per share, after slippage
    exit_value: float  # per share, what was paid to close (0 when it expired worthless)
    exit: str  # "stop" | "target" | "expiry"
    exit_at: str
    close: float  # SPY at the exit
    pnl: float  # dollars per spread, after slippage and fees
    pinned: bool = False
    # Each leg's own price per share: the print it was opened at, and the
    # print it was closed at (intrinsic on SPY's close when held to expiry).
    # The credit and exit value are these netted, plus the slippage.
    short_entry: float = 0.0
    long_entry: float = 0.0
    short_exit: float = 0.0
    long_exit: float = 0.0
    # The market at entry: the at-the-money put's implied vol (None when its
    # print does not solve), and SPY's move since its first regular-session
    # bar, in per cent.
    entry_iv: float | None = None
    move_open: float | None = None


@dataclass
class DayBars:
    """One day's minute closes: SPY, and each fetched put by strike. Keys
    are minutes since midnight ET."""

    spot: dict[int, float]
    puts: dict[float, dict[int, float]] = field(default_factory=dict)
    # How far below the open the strikes were fetched (older caches: 0.05).
    reach: float = 0.05
    reach_up: float = 0.0
    # Same-day calls by strike (caches from before the condor have none).
    calls: dict[float, dict[int, float]] = field(default_factory=dict)
    call_reach: float = 0.0


def covers(bars: DayBars) -> bool:
    """Whether the fetched strikes reach far enough: the lowest one never
    traded above COVERED_PRICE, so every lower strike was cheaper still and
    no delta a trade could aim for lies below the fetched range -- and the
    highest one is at or above every price SPY traded at, so a put just
    under the spot exists whenever the trade looks."""
    if not bars.puts:
        return False
    lowest = bars.puts[min(bars.puts)]
    low_ok = max(lowest.values(), default=0.0) <= COVERED_PRICE
    high_ok = max(bars.puts) >= max(bars.spot.values(), default=0.0)
    return low_ok and high_ok


def occ_symbol(underlying: str, expiry: date, strike: float, kind: str = "P") -> str:
    return f"{underlying}{expiry:%y%m%d}{kind}{int(round(strike * 1000)):08d}"


def _minute(t: time) -> int:
    return t.hour * 60 + t.minute


def _last(series: dict[int, float], minute: int, stale: int) -> float | None:
    """The latest close at or before `minute`, no older than `stale`."""
    for m in range(minute, minute - stale - 1, -1):
        if m in series:
            return series[m]
    return None


def _atm_iv(bars: DayBars, spot: float, minute: int, years: float, stale: int) -> float | None:
    """The implied vol of the put nearest the spot at `minute`."""
    if not bars.puts:
        return None
    strike = min(bars.puts, key=lambda k: abs(k - spot))
    sigma = implied_vol("put", _last(bars.puts[strike], minute, stale), spot, strike, years)
    return round(sigma, 4) if sigma is not None else None


def simulate_day(day: date, bars: DayBars, p: Params, close_minute: int = 16 * 60) -> Trade | None:
    """One day's trade, or None when no spread fits (no prints, no strike
    near the delta, a credit under the minimum)."""
    entry = _minute(p.entry)
    spot = _last(bars.spot, entry, p.stale_minutes)
    if spot is None:
        return None
    years = (close_minute - entry) / MINUTES_PER_YEAR
    candidates = []
    for strike, series in bars.puts.items():
        if strike >= spot:
            continue
        px = _last(series, entry, p.stale_minutes)
        sigma = implied_vol("put", px, spot, strike, years)
        if sigma is None:
            continue
        delta, _, _ = bs_greeks("put", spot, strike, years, sigma)
        candidates.append((abs(abs(delta) - p.short_delta), strike, px, delta))
    if not candidates:
        return None
    _, short_k, short_px, short_delta = min(candidates)
    long_k = short_k - p.width
    long_px = _last(bars.puts.get(long_k, {}), entry, p.stale_minutes)
    if long_px is None:
        return None
    credit = short_px - long_px - 2 * p.slippage
    if credit < p.min_credit:
        return None

    short_s, long_s = bars.puts[short_k], bars.puts[long_k]
    exit_kind, exit_value, exit_minute = "expiry", None, close_minute
    leg_exit = (0.0, 0.0)
    for m in range(entry + 1, close_minute):
        a, b = _last(short_s, m, p.stale_minutes), _last(long_s, m, p.stale_minutes)
        if a is None or b is None or (m not in short_s and m not in long_s):
            continue
        value = max(0.0, a - b) + 2 * p.slippage  # what closing costs
        if p.stop_mult is not None and value >= p.stop_mult * credit:
            exit_kind, exit_value, exit_minute, leg_exit = "stop", value, m, (a, b)
            break
        if p.take_profit is not None and value <= (1 - p.take_profit) * credit:
            exit_kind, exit_value, exit_minute, leg_exit = "target", value, m, (a, b)
            break

    last_spot = max((m for m in bars.spot if m <= close_minute), default=None)
    settle = bars.spot[last_spot] if last_spot is not None else spot
    close_at = _last(bars.spot, exit_minute, 60) or settle
    pinned = False
    if exit_value is None:
        leg_exit = (max(0.0, short_k - settle), max(0.0, long_k - settle))
        exit_value = leg_exit[0] - leg_exit[1]
        pinned = long_k < settle < short_k
    legs_closed = 2 if exit_kind != "expiry" else 0
    pnl = (credit - exit_value) * 100 - p.fee * (2 + legs_closed)
    return Trade(
        day=day.isoformat(),
        spot=round(spot, 2),
        short_strike=short_k,
        long_strike=long_k,
        short_delta=round(short_delta, 3),
        credit=round(credit, 4),
        exit_value=round(exit_value, 4),
        exit=exit_kind,
        exit_at=f"{exit_minute // 60:02d}:{exit_minute % 60:02d}",
        close=round(close_at, 2),
        pnl=round(pnl, 2),
        pinned=pinned,
        short_entry=round(short_px, 2),
        long_entry=round(long_px, 2),
        short_exit=round(leg_exit[0], 2),
        long_exit=round(leg_exit[1], 2),
        entry_iv=_atm_iv(bars, spot, entry, years, p.stale_minutes),
        move_open=round((spot / bars.spot[min(bars.spot)] - 1) * 100, 2),
    )


def summarize(trades: list[Trade], days_tried: int) -> dict:
    """Win rate, the sizes of wins and losses, the drawdown and the years --
    the numbers that say whether a high win rate pays for its losses."""
    if not trades:
        return {"trades": 0, "days": days_tried}
    pnls = [t.pnl for t in trades]
    wins = [x for x in pnls if x > 0]
    losses = [x for x in pnls if x <= 0]
    equity, peak, drawdown, curve = 0.0, 0.0, 0.0, []
    for t in trades:
        equity += t.pnl
        peak = max(peak, equity)
        drawdown = min(drawdown, equity - peak)
        curve.append({"day": t.day, "equity": round(equity, 2)})
    years: dict[str, dict] = {}
    for t in trades:
        y = years.setdefault(t.day[:4], {"trades": 0, "pnl": 0.0, "wins": 0, "worst": 0.0})
        y["trades"] += 1
        y["pnl"] = round(y["pnl"] + t.pnl, 2)
        y["wins"] += t.pnl > 0
        y["worst"] = round(min(y["worst"], t.pnl), 2)
    worst = sorted(trades, key=lambda t: t.pnl)[:10]
    return {
        "days": days_tried,
        "trades": len(trades),
        "win_rate": round(len(wins) / len(trades), 4),
        "total": round(sum(pnls), 2),
        "avg": round(sum(pnls) / len(trades), 2),
        "avg_win": round(sum(wins) / len(wins), 2) if wins else None,
        "avg_loss": round(sum(losses) / len(losses), 2) if losses else None,
        "profit_factor": round(sum(wins) / -sum(losses), 2) if losses and sum(losses) < 0 else None,
        "max_drawdown": round(drawdown, 2),
        "avg_credit": round(sum(t.credit for t in trades) / len(trades) * 100, 2),
        "stops": sum(t.exit == "stop" for t in trades),
        "targets": sum(t.exit == "target" for t in trades),
        "pinned": sum(t.pinned for t in trades),
        "by_year": years,
        "worst": [asdict(t) for t in worst],
        # Every trade, oldest first -- the panel's full list.
        "trade_list": [asdict(t) for t in trades],
        "equity": curve,
    }


def _minute_closes(rows) -> dict[int, float]:
    out = {}
    for bar in rows:
        ts = bar.timestamp.astimezone(ET)
        out[ts.hour * 60 + ts.minute] = float(bar.close)
    return out


async def load_day(
    clients, day: date, hours: tuple[datetime, datetime], underlying: str = "SPY", cache_dir: Path = CACHE_DIR
) -> DayBars | None:
    """SPY's regular-session minute closes, the same-day puts from the
    open's spot down STRIKE_REACH and the calls from the day's low up
    CALL_REACH, from disk when fetched before. None on
    a day with no SPY bars (or no 0DTE listed)."""
    path = cache_dir / underlying / f"{day.isoformat()}.pkl"
    if path.exists():
        try:
            cached = pickle.loads(path.read_bytes())
            # A day fetched with a narrower reach than today's, whose lowest
            # strike was still priced, is fetched again with the wider one.
            has_calls = getattr(cached, "call_reach", 0.0) >= CALL_REACH
            if has_calls and (covers(cached) or (cached.reach >= STRIKE_REACH and cached.reach_up >= STRIKE_REACH_UP)):
                return cached
            logger.info("0DTE cache %s does not reach far enough; fetching again", path)
        except Exception:
            logger.warning("Unreadable 0DTE cache %s; fetching again", path)
    from alpaca.data.requests import OptionBarsRequest, StockBarsRequest
    from alpaca.data.timeframe import TimeFrame

    start, end = hours[0].astimezone(timezone.utc), hours[1].astimezone(timezone.utc) + timedelta(minutes=1)
    stock = await asyncio.to_thread(
        clients.data.get_stock_bars,
        StockBarsRequest(symbol_or_symbols=underlying, timeframe=TimeFrame.Minute, start=start, end=end, feed=clients.feed),
    )
    spot = _minute_closes(stock.data.get(underlying, []))
    if not spot:
        return None
    first = spot[min(spot)]
    top = max(math.ceil(first * (1 + STRIKE_REACH_UP)), math.ceil(max(spot.values())))
    strikes = [float(k) for k in range(math.floor(first * (1 - STRIKE_REACH)), top + 1)]
    symbols = {occ_symbol(underlying, day, k): ("P", k) for k in strikes}
    call_top = max(math.ceil(first * (1 + CALL_REACH)), math.ceil(max(spot.values()))) + CALL_WING
    for k in range(math.floor(min(spot.values())), call_top + 1):
        symbols[occ_symbol(underlying, day, float(k), "C")] = ("C", float(k))
    puts: dict[float, dict[int, float]] = {}
    calls: dict[float, dict[int, float]] = {}
    names = list(symbols)
    for i in range(0, len(names), 100):
        chunk = names[i : i + 100]
        result = await asyncio.to_thread(
            clients.options.get_option_bars,
            OptionBarsRequest(symbol_or_symbols=chunk, timeframe=TimeFrame.Minute, start=start, end=end),
        )
        for name, rows in result.data.items():
            closes = _minute_closes(rows)
            if closes:
                kind, k = symbols[name]
                (puts if kind == "P" else calls)[k] = closes
    bars = DayBars(spot=spot, puts=puts, reach=STRIKE_REACH, reach_up=STRIKE_REACH_UP, calls=calls, call_reach=CALL_REACH)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(pickle.dumps(bars))
    return bars


async def run(clients, start: date, end: date, p: Params, concurrency: int = 4) -> dict:
    """The backtest over [start, end]: each day loaded (cached), simulated,
    and the trades summarized. Days without data are counted, not hidden."""
    sessions = await asyncio.to_thread(sessions_between, max(start, FIRST_DAY), end)
    days = sorted(sessions)
    gate = asyncio.Semaphore(concurrency)
    missing: list[str] = []

    async def one(d: date) -> Trade | None:
        async with gate:
            try:
                bars = await load_day(clients, d, sessions[d], p.underlying)
            except Exception:
                logger.exception("0DTE bars failed for %s", d)
                bars = None
        if bars is None or not bars.puts:
            missing.append(d.isoformat())
            return None
        close = sessions[d][1]
        return simulate_day(d, bars, p, close.hour * 60 + close.minute)

    results = await asyncio.gather(*(one(d) for d in days))
    trades = [t for t in results if t is not None]
    trades.sort(key=lambda t: t.day)
    out = summarize(trades, len(days))
    out["no_data"] = len(missing)
    out["no_data_days"] = sorted(missing)[:20]
    out["params"] = {**asdict(p), "entry": p.entry.strftime("%H:%M")}
    out["strategy"] = f"0DTE bull put spread on {p.underlying}"
    out["first_day"] = days[0].isoformat() if days else None
    out["last_day"] = days[-1].isoformat() if days else None
    out["generated_at"] = datetime.now(timezone.utc).isoformat()
    return out
