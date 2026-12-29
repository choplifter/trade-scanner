"""Stray prints outside the regular session, and candles without them.

The feed carries trades reported at an older price (yesterday's close, a
crossing price), most days just after 04:00 and again around 08:00-08:35 ET.
Each leaves a wick to a price the market was nowhere near: QQQ on 2026-11-19
printed 660.00 at 08:33 in a premarket that otherwise never traded below
670.21. Such a wick sets the premarket range, starts an order block and
counts as a break of structure.

A wick is stray when it reaches far past the closes of its own and the two
neighbouring 5-minute candles. A real move is kept: price stays there, so the
closes follow it. A real spike that is given back within the same five
minutes cannot be told apart and is trimmed too -- which is why the regular
session, where the feed leaves such prints out itself, is never touched.
"""

from dataclasses import dataclass
from datetime import date, datetime
from statistics import median

from app.services.market_clock import ET, PREMARKET_START, trading_hours_for

# Measured on 5-minute candles whatever the bars are: a replay has only
# those, and the live chart's minutes must come out the same. A minute can
# also close on a stray print, which five of them rarely do.
_CANDLE_SECONDS = 300
# How far past the closes a wick may reach: so many typical steps from one
# close to the next, and at least this share of the price. Closes, because
# trimming leaves them alone: trimming twice changes nothing.
_TYPICAL_STEPS = 8.0
_MIN_SHARE = 0.0015
# With fewer candles than this the typical step is a guess.
_FEW_CANDLES = 6
_MIN_SHARE_FEW = 0.005
# Below this there is nothing to call a wick stray against.
_TOO_FEW = 3

Limits = tuple[float | None, float | None]


@dataclass(frozen=True)
class TrimmedBar:
    """A bar with its stray prints cut off, as the bar consumers read one."""

    symbol: str | None
    timestamp: datetime
    open: float
    high: float
    low: float
    close: float
    volume: float
    trade_count: float | None
    vwap: float | None


def limits(bars: list) -> list[Limits]:
    """Per bar the (lowest, highest) price to believe, None where nothing
    was stray. `bars` are one stretch of extended hours, oldest first."""
    candles: list[list[float]] = []  # bucket, high, low, close
    index: list[int] = []
    for bar in bars:
        bucket = bar.timestamp.timestamp() // _CANDLE_SECONDS
        if candles and candles[-1][0] == bucket:
            last = candles[-1]
            last[1], last[2], last[3] = max(last[1], bar.high), min(last[2], bar.low), bar.close
        else:
            candles.append([bucket, bar.high, bar.low, bar.close])
        index.append(len(candles) - 1)

    if len(candles) < _TOO_FEW:
        return [(None, None)] * len(bars)
    steps = [abs(b[3] - a[3]) for a, b in zip(candles, candles[1:])]
    typical = median(steps) if steps else 0.0
    share = _MIN_SHARE if len(candles) >= _FEW_CANDLES else _MIN_SHARE_FEW
    found: list[Limits] = []
    for i, (_, high, low, close) in enumerate(candles):
        closes = [c[3] for c in candles[max(0, i - 1) : i + 2]]
        allowed = max(_TYPICAL_STEPS * typical, share * close)
        top, bottom = max(closes), min(closes)
        found.append((bottom if bottom - low > allowed else None, top if high - top > allowed else None))
    return [found[i] for i in index]


def _clamp(price: float, limit: Limits) -> float:
    low, high = limit
    if low is not None and price < low:
        return low
    if high is not None and price > high:
        return high
    return price


def price_range(bars: list) -> tuple[float, float]:
    """High and low of one stretch of extended hours without its strays."""
    found = limits(bars)
    return (
        max(_clamp(bar.high, limit) for bar, limit in zip(bars, found)),
        min(_clamp(bar.low, limit) for bar, limit in zip(bars, found)),
    )


def _stretch(at: datetime) -> tuple[date, str] | None:
    """The extended-hours stretch a moment belongs to; None in the regular
    session. The night is split at midnight, so days stay independent."""
    at = at.astimezone(ET)
    day = at.date()
    hours = trading_hours_for(day)
    if hours is None:
        return day, "closed"
    if hours[0] <= at < hours[1]:
        return None
    if at >= hours[1]:
        return day, "after"
    return day, "pre" if at.time() >= PREMARKET_START else "night"


def without_strays(bars: list) -> list:
    """`bars` (minutes or 5-minute, oldest first) with stray wicks trimmed.
    A new list; bars that need no trimming are the same objects."""
    out = list(bars)
    start, key = 0, None
    keys = [_stretch(b.timestamp) for b in bars]
    for end in range(len(bars) + 1):
        if end < len(bars) and keys[end] == key:
            continue
        if key is not None:
            for i, limit in enumerate(limits(bars[start:end]), start):
                if limit != (None, None):
                    out[i] = _trimmed(bars[i], limit)
        if end < len(bars):
            start, key = end, keys[end]
    return out


def _trimmed(bar, limit: Limits) -> TrimmedBar:
    return TrimmedBar(
        symbol=getattr(bar, "symbol", None),
        timestamp=bar.timestamp,
        open=_clamp(bar.open, limit),
        high=_clamp(bar.high, limit),
        low=_clamp(bar.low, limit),
        close=_clamp(bar.close, limit),
        volume=bar.volume,
        trade_count=getattr(bar, "trade_count", None),
        vwap=getattr(bar, "vwap", None),
    )
