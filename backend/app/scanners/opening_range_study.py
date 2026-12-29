"""Three fixed opening-range rules on SPY and QQQ, replayed day by day.

1. Entry: nothing in the first 15 minutes. Then a 5-minute candle that closes
   beyond their range and on the same side of the session VWAP, with the other
   index beyond its own range on that side too. No entry after 11:30 ET.
2. Stop in the middle of the range; that distance is 1R.
3. Target at 2R, whatever is open 15 minutes before the bell is closed, two
   trades a day at most.

Fills are the pessimistic reading of a candle: the entry is the next candle's
open, a candle that touches stop and target counts as stopped, and one that
opens beyond the stop fills at its open. Costs are charged on both sides.
"""

import math
from collections import defaultdict
from dataclasses import dataclass, replace
from datetime import date, datetime, time, timedelta
from pathlib import Path

from app.alpaca.client import AlpacaClients
from app.scanners.bar_cache import DEFAULT_CACHE_DIR, get_cached_5m_bars_multi
from app.services.market_clock import ET, sessions_between

PAIR = ("SPY", "QQQ")
RANGE_BARS = 3
BAR = timedelta(minutes=5)
LAST_ENTRY = time(11, 30)
CLOSE_BEFORE_BELL = timedelta(minutes=15)
TARGET_R = 2.0
MAX_TRADES = 2


@dataclass(frozen=True)
class Trade:
    symbol: str
    day: date
    side: int  # +1 long, -1 short
    entry_at: datetime
    entry: float
    stop: float
    exit: float
    reason: str  # target, stop, time
    r: float  # after costs, in units of the entry-to-stop distance
    risk_pct: float


def _breaks(bars: list) -> dict[datetime, tuple[int, bool]]:
    """Per candle after the range: the side of the range it closed on (0 inside)
    and whether the session VWAP is behind that close."""
    high = max(b.high for b in bars[:RANGE_BARS])
    low = min(b.low for b in bars[:RANGE_BARS])
    traded = volume = 0.0
    out = {}
    for i, b in enumerate(bars):
        price = getattr(b, "vwap", None) or (b.high + b.low + b.close) / 3
        traded += price * b.volume
        volume += b.volume
        if i < RANGE_BARS:
            continue
        side = 1 if b.close > high else -1 if b.close < low else 0
        vwap = traded / volume if volume else b.close
        out[b.timestamp] = (side, side * (b.close - vwap) > 0)
    return out


def replay_day(
    symbol: str,
    bars: list,
    other: list,
    opened: datetime,
    closed: datetime,
    cost_bps: float = 1.0,
    confirm: bool = True,
) -> list[Trade]:
    """One session's trades in `symbol`. `bars` and `other` are that session's
    regular 5-minute candles; a day whose range is incomplete is skipped."""
    range_stamps = [opened + BAR * i for i in range(RANGE_BARS)]
    for series in (bars, other):
        if [b.timestamp.astimezone(ET) for b in series[:RANGE_BARS]] != range_stamps:
            return []
    mine, theirs = _breaks(bars), _breaks(other)
    middle = (max(b.high for b in bars[:RANGE_BARS]) + min(b.low for b in bars[:RANGE_BARS])) / 2
    flat_at = closed - CLOSE_BEFORE_BELL
    last_entry = datetime.combine(opened.date(), LAST_ENTRY, tzinfo=ET)

    trades: list[Trade] = []
    armed = True  # a new trade needs a new break, not the old one still running
    i = RANGE_BARS
    while i < len(bars) - 1 and len(trades) < MAX_TRADES:
        side, with_vwap = mine[bars[i].timestamp]
        signal = side != 0 and with_vwap
        if signal and confirm:
            signal = theirs.get(bars[i].timestamp, (0, False))[0] == side
        entry_at = bars[i + 1].timestamp.astimezone(ET)
        if entry_at > last_entry:
            break
        if not signal:
            armed = True
        entry = bars[i + 1].open
        risk = side * (entry - middle)
        if not signal or not armed or risk <= 0:
            i += 1
            continue
        target = entry + side * TARGET_R * risk
        j, price, reason = i + 1, None, "time"
        while j < len(bars):
            b = bars[j]
            if b.timestamp.astimezone(ET) >= flat_at:
                price = b.open
                break
            if side * (b.open - middle) <= 0:
                price, reason = b.open, "stop"
                break
            if (b.low if side > 0 else b.high) * side <= middle * side:
                price, reason = middle, "stop"
                break
            if (b.high if side > 0 else b.low) * side >= target * side:
                price, reason = target, "target"
                break
            j += 1
        if price is None:
            j, price = len(bars) - 1, bars[-1].close
        cost = (entry + price) * cost_bps / 10_000
        trades.append(
            Trade(
                symbol, opened.date(), side, entry_at, entry, middle, price, reason,
                (side * (price - entry) - cost) / risk, risk / entry * 100,
            )
        )
        armed = False
        i = j
    return trades


def with_cost(trade: Trade, cost_bps: float) -> Trade:
    """A trade replayed at no cost, charged `cost_bps` on each side."""
    risk = abs(trade.entry - trade.stop)
    return replace(trade, r=trade.r - (trade.entry + trade.exit) * cost_bps / 10_000 / risk)


def regular_days(bars: list, sessions: dict, running: bool = False) -> dict[date, list]:
    """The regular session's candles by day; a session still running or cut
    short in the feed is left out, having no outcome yet, unless `running`."""
    days: dict[date, list] = defaultdict(list)
    for b in bars:
        at = b.timestamp.astimezone(ET)
        hours = sessions.get(at.date())
        if hours and hours[0] <= at < hours[1]:
            days[at.date()].append(b)
    return {day: own for day, own in sorted(days.items()) if running or own[-1].timestamp + BAR >= sessions[day][1]}


def replay(bars_by_symbol: dict[str, list], cost_bps: float = 1.0, confirm: bool = True) -> tuple[list[Trade], list[date]]:
    """Every trade in both symbols, and the sessions both had candles for."""
    stamps = [b.timestamp.astimezone(ET).date() for s in PAIR for b in bars_by_symbol.get(s, [])]
    if not stamps:
        return [], []
    sessions = sessions_between(min(stamps), max(stamps))
    one, two = (regular_days(bars_by_symbol.get(s, []), sessions) for s in PAIR)
    trades, counted = [], []
    for day in sorted(one.keys() & two.keys()):
        opened, closed = sessions[day]
        first, second = one[day], two[day]
        counted.append(day)
        for symbol, own, other in ((PAIR[0], first, second), (PAIR[1], second, first)):
            trades += replay_day(symbol, own, other, opened, closed, cost_bps, confirm)
    return trades, counted


def summarise(trades: list[Trade], label: str) -> dict:
    n = len(trades)
    if not n:
        return {"label": label, "trades": 0, "won": None, "avg_r": None, "t": None, "total_r": 0.0,
                "drawdown_r": 0.0, "target": None, "stop": None, "time": None, "risk_pct": None}
    rs = [t.r for t in trades]
    mean = sum(rs) / n
    spread = math.sqrt(sum((r - mean) ** 2 for r in rs) / (n - 1)) if n > 1 else 0.0
    peak = total = worst = 0.0
    for r in rs:
        total += r
        peak = max(peak, total)
        worst = max(worst, peak - total)
    return {
        "label": label,
        "trades": n,
        "won": sum(r > 0 for r in rs) / n,
        "avg_r": mean,
        "t": mean / (spread / math.sqrt(n)) if spread else None,
        "total_r": total,
        "drawdown_r": worst,
        **{reason: sum(t.reason == reason for t in trades) / n for reason in ("target", "stop", "time")},
        "risk_pct": sum(t.risk_pct for t in trades) / n,
    }


def report(trades: list[Trade], days: list[date]) -> list[dict]:
    if not days:
        return []
    middle = days[len(days) // 2]
    rows = []
    for symbol in PAIR:
        own = [t for t in trades if t.symbol == symbol]
        parts = [
            ("all trades", own),
            ("long", [t for t in own if t.side > 0]),
            ("short", [t for t in own if t.side < 0]),
            ("first half", [t for t in own if t.day < middle]),
            ("second half", [t for t in own if t.day >= middle]),
        ]
        rows += [{"symbol": symbol, **summarise(part, label)} for label, part in parts]
    return rows


async def run_opening_range_study(
    clients: AlpacaClients,
    lookback_days: int = 180,
    cost_bps: float = 1.0,
    confirm: bool = True,
    cache_dir: Path = DEFAULT_CACHE_DIR,
    force_refresh: bool = False,
) -> dict:
    bars = await get_cached_5m_bars_multi(
        clients, list(PAIR), lookback_days, cache_dir=cache_dir, force_refresh=force_refresh
    )
    trades, days = replay(bars, cost_bps, confirm)
    return {"sessions": len(days), "first": days[0] if days else None, "last": days[-1] if days else None,
            "rows": report(trades, days)}
