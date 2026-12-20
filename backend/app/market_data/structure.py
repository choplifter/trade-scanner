"""Market structure: BOS, CHoCH, order blocks and fair value gaps.

The rules, and why they are these, are described in the chart's own
frontend/src/utils/structure.ts; this is the same for the breakout study
(app.scanners.structure_study). frontend/src/utils/structure.fixture.json
holds both to one answer (tests/test_structure.py).

Everything here is as known at the close of its `index` candle: a swing
point is used only once the candles that confirm it exist.
"""

from dataclasses import dataclass, field

SWING_LENGTH = 50
INTERNAL_LENGTH = 5
_ATR_LENGTH = 200


@dataclass
class Break:
    index: int
    start: int
    level: float
    up: bool
    choch: bool
    internal: bool


@dataclass
class Zone:
    """An order block, or a fair value gap (`internal` None)."""

    start: int
    index: int
    high: float
    low: float
    up: bool
    internal: bool | None = None
    end: int | None = None


@dataclass
class Structure:
    breaks: list[Break] = field(default_factory=list)
    blocks: list[Zone] = field(default_factory=list)
    gaps: list[Zone] = field(default_factory=list)
    swings: list[tuple[int, float, bool]] = field(default_factory=list)


@dataclass
class _Level:
    price: float
    index: int
    crossed: bool = False


@dataclass
class _Layer:
    length: int
    internal: bool
    leg_up: bool = False
    high: _Level | None = None
    low: _Level | None = None
    trend: int = 0


def average_range(highs, lows, closes, length: int = _ATR_LENGTH) -> list[float]:
    """Wilder's ATR, over the candles there are while fewer than `length`."""
    out, atr = [], 0.0
    for i, (high, low) in enumerate(zip(highs, lows)):
        prev = closes[i - 1] if i else closes[i]
        true_range = max(high - low, abs(high - prev), abs(low - prev))
        atr += (true_range - atr) / min(i + 1, length)
        out.append(atr)
    return out


def structure(
    opens, highs, lows, closes, swing_length: int = SWING_LENGTH, internal_length: int = INTERNAL_LENGTH
) -> Structure:
    out = Structure()
    atr = average_range(highs, lows, closes)
    swing, internal = _Layer(swing_length, False), _Layer(internal_length, True)
    open_blocks: list[Zone] = []
    open_gaps: list[Zone] = []
    body_sum = 0.0

    def update_swing(s: _Layer, i: int) -> None:
        p = i - s.length
        if p < 0:
            return
        is_high = highs[p] > max(highs[p + 1 : i + 1])
        is_low = not is_high and lows[p] < min(lows[p + 1 : i + 1])
        if not (is_high and s.leg_up) and not (is_low and not s.leg_up):
            return
        s.leg_up = is_low
        if is_high:
            s.high = _Level(highs[p], p)
        else:
            s.low = _Level(lows[p], p)
        if not s.internal:
            out.swings.append((p, highs[p] if is_high else lows[p], is_high))

    def break_level(s: _Layer, up: bool, i: int, before: float | None) -> None:
        level = s.high if up else s.low
        if level is None or level.crossed or before is None or i == 0:
            return
        was, now = closes[i - 1], closes[i]
        if not ((now > level.price and was <= before) if up else (now < level.price and was >= before)):
            return
        other = swing.high if up else swing.low
        if s.internal and other is not None and other.price == level.price:
            return
        out.breaks.append(Break(i, level.index, level.price, up, s.trend == (-1 if up else 1), s.internal))
        level.crossed = True
        s.trend = 1 if up else -1

        best = None
        for j in range(level.index, i):
            wide = highs[j] - lows[j] >= 2 * atr[j]
            high, low = (lows[j], highs[j]) if wide else (highs[j], lows[j])
            extreme = low if up else -high
            if best is None or extreme < best[0]:
                best = (extreme, j)
        j = best[1]
        block = Zone(j, i, highs[j], lows[j], up, s.internal)
        out.blocks.append(block)
        open_blocks.append(block)

    def close_zones(zones: list[Zone], i: int) -> list[Zone]:
        kept = []
        for zone in zones:
            if lows[i] < zone.low if zone.up else highs[i] > zone.high:
                zone.end = i
            else:
                kept.append(zone)
        return kept

    for i in range(len(closes)):
        before = [(s.high.price if s.high else None, s.low.price if s.low else None) for s in (internal, swing)]
        update_swing(swing, i)
        update_swing(internal, i)
        for s, (high, low) in zip((internal, swing), before):
            break_level(s, True, i, high)
            break_level(s, False, i, low)
        open_blocks = close_zones(open_blocks, i)
        open_gaps = close_zones(open_gaps, i)

        if i < 2:
            continue
        body = (closes[i - 1] - opens[i - 1]) / opens[i - 1] if opens[i - 1] else 0.0
        body_sum += abs(body)
        large = 2 * body_sum / i
        gap = None
        if lows[i] > highs[i - 2] and closes[i - 1] > highs[i - 2] and body > large:
            gap = Zone(i - 1, i, lows[i], highs[i - 2], True)
        elif highs[i] < lows[i - 2] and closes[i - 1] < lows[i - 2] and -body > large:
            gap = Zone(i - 1, i, lows[i - 2], highs[i], False)
        if gap:
            out.gaps.append(gap)
            open_gaps.append(gap)
    return out
