"""What one scheduled US release did to a symbol before, for the window that
opens on a click in the chart: forecast, result, and the moves that followed
the same release in the past.

Measured, not predicted: the median move from the last price before the
release to 5, 30 and 60 minutes after it, next to what the same half hour
does on days without a release, and split by whether the result came in above
or below the forecast. FMP's calendar reaches back about nine months on this
plan, so a monthly release has some ten cases and a weekly one some forty --
the counts are part of the answer.

Next to that, the rule of thumb where there is one (RULES), and how often the
symbol followed it.
"""

from __future__ import annotations

import asyncio
from collections import OrderedDict
from datetime import date, datetime, time as clock_time, timedelta, timezone
from statistics import median

from alpaca.data.enums import Adjustment
from alpaca.data.requests import StockBarsRequest

from app.market_data.bars import MOMENTUM_BAR_TIMEFRAME, _shared_fetch
from app.market_data.macro_calendar import FIGURE_NAMES, MacroEvent
from app.services.market_clock import ET

LOOKBACK_DAYS = 290
HORIZONS = (5, 30, 60)
# The horizon the verdict is about.
MAIN = 30
_BAR = 300
# A thin name has no bar every five minutes: how many to step back for one.
_STEPS_BACK = 3
_FETCH_PARTS = 4
_MIN_NORMAL_DAYS = 10
# An index has no bars at the feed; its fund moves the same in percent.
STAND_INS = {"SPX": "SPY", "XSP": "SPY", "NDX": "QQQ", "XND": "QQQ", "RUT": "IWM", "DJX": "DIA"}

# What is known about the direction for stocks. "inflation": above the forecast
# tends to push them down (a mean -0.31% in S&P futures after seven large CPI
# surprises, LSEG tick study), below it up, though the same study found little
# there. "rate": an unexpected hike down, a cut up (Bernanke/Kuttner: about 1%
# per 25 bp); as expected says nothing, the outlook and the press conference
# do. "fed": good figures lifted stocks on average (Law/Song/Yaron, 1998-2017)
# but not while a tightening Fed is feared, and here payrolls went the other
# way, so no direction is given. Any other label has no rule.
RULES = {
    "CPI": "inflation",
    "PCE": "inflation",
    "PPI": "inflation",
    "FOMC": "rate",
    "NFP": "fed",
    "ISM Mfg": "fed",
    "ISM Services": "fed",
    "Jobless Claims": "fed",
    "Consumer Confidence": "fed",
}
# The kinds whose rule is "above the forecast is down".
_DIRECTED = ("inflation", "rate")

# Close by bar start (unix seconds), per (symbol, last day). A few tens of
# thousands of numbers each.
_closes: OrderedDict[tuple, dict[int, float]] = OrderedDict()
_MAX_ENTRIES = 12


def _at_or_before(closes: dict[int, float], start: int, floor: int) -> float | None:
    for step in range(_STEPS_BACK):
        ts = start - step * _BAR
        if ts < floor:
            return None
        if ts in closes:
            return closes[ts]
    return None


def move(closes: dict[int, float], t: int, minutes: int) -> float | None:
    """Percent from the last close before `t` to the one `minutes` after."""
    t -= t % _BAR
    before = _at_or_before(closes, t - _BAR, t - _STEPS_BACK * _BAR)
    after = _at_or_before(closes, t + minutes * 60 - _BAR, t)
    return None if not before or after is None else (after / before - 1) * 100


def _summary(moves: list[float]) -> dict:
    return {
        "n": len(moves),
        "median": round(median(moves), 3) if moves else None,
        "size": round(median(abs(m) for m in moves), 3) if moves else None,
        "up": sum(m > 0 for m in moves),
        "down": sum(m < 0 for m in moves),
    }


def _normal_size(closes: dict[int, float], t: int, before: int, busy: list[int]) -> dict:
    """The size of the same half hour on earlier days without a release."""
    clock = datetime.fromtimestamp(t, tz=timezone.utc).astimezone(ET).time()
    days = sorted({datetime.fromtimestamp(ts, tz=timezone.utc).astimezone(ET).date() for ts in closes})
    moves = []
    for day in days:
        at = int(datetime.combine(day, clock, tzinfo=ET).timestamp())
        if at + MAIN * 60 > before or any(abs(at - b) < MAIN * 60 for b in busy):
            continue
        m = move(closes, at, MAIN)
        if m is not None:
            moves.append(m)
    found = _summary(moves)
    return {"n": found["n"], "size": found["size"] if found["n"] >= _MIN_NORMAL_DAYS else None}


def _rule(label: str, done: list[tuple[int, MacroEvent]], closes: dict[int, float]) -> dict | None:
    """The rule for a label, and how often its kind of release followed it."""
    kind = RULES.get(label)
    if kind is None:
        return None
    hits = n = 0
    if kind in _DIRECTED:
        for at, e in done:
            if RULES.get(e.label) == kind and e.surprise and (m := move(closes, at, MAIN)):
                n += 1
                hits += m * e.surprise < 0
    return {"kind": kind, "hits": hits, "n": n}


def _gap_rank(e: MacroEvent, past: list[MacroEvent]) -> dict | None:
    """How many earlier results were nearer to their forecast than this one."""
    gaps = [abs(o.gap) for o in past if o.gap is not None]
    return {"smaller": sum(g < abs(e.gap) for g in gaps), "n": len(gaps)} if e.gap and gaps else None


def impact(events: list[MacroEvent], closes: dict[int, float], t: int, as_of: datetime) -> dict:
    """The releases of the minute `t` as known at `as_of`: nothing counts
    that had not happened by then, nor a bar still running."""
    now = int(as_of.timestamp())
    closes = {ts: c for ts, c in closes.items() if ts + _BAR <= now}
    timed = [(int(e.at.timestamp()), e) for e in events if e.at is not None]
    out = t <= now
    # What came before this one and whose hour was over by then.
    done = [(at, e) for at, e in timed if at < t and at + HORIZONS[-1] * 60 <= now]
    releases = []
    for at, e in timed:
        if at != t:
            continue
        past = [(p, o) for p, o in done if o.label == e.label]
        moves = [(o.surprise, move(closes, p, MAIN)) for p, o in past]
        moves = [(s, m) for s, m in moves if m is not None]
        releases.append(
            {
                "label": e.label,
                "figure": FIGURE_NAMES.get(e.label),
                "expected": e.expected,
                "actual": e.actual if out else None,
                "previous": e.previous,
                "surprise": e.surprise if out else None,
                "gap": _gap_rank(e, [o for _, o in past]) if out else None,
                "rule": _rule(e.label, done, closes),
                "past": _summary([m for _, m in moves]),
                "above": _summary([m for s, m in moves if s == 1]),
                "below": _summary([m for s, m in moves if s == -1]),
            }
        )
    return {
        "t": t,
        "minutes": MAIN,
        # The latest price, for the moves in dollars.
        "price": closes[max(closes)] if closes else None,
        "releases": releases,
        "normal": _normal_size(closes, t, min(t, now), [at for at, _ in timed]),
        # The moves since this one, each once its time is up.
        "since": [
            {"minutes": h, "move": round(m, 3)}
            for h in HORIZONS
            if t + h * 60 <= now and (m := move(closes, t, h)) is not None
        ],
    }


async def _load_closes(clients, symbol: str, start: datetime, end: datetime | None) -> dict[int, float]:
    request = StockBarsRequest(
        symbol_or_symbols=symbol,
        timeframe=MOMENTUM_BAR_TIMEFRAME,
        start=start,
        end=end,
        feed=clients.feed,
        adjustment=Adjustment.SPLIT,
    )
    bar_set = await asyncio.to_thread(clients.data.get_stock_bars, request)
    return {int(b.timestamp.timestamp()): b.close for b in bar_set.data.get(symbol, [])}


async def _closes_through(clients, symbol: str, day: date) -> dict[int, float]:
    """5-minute closes of `day` (an ET date) and LOOKBACK_DAYS before it; the
    days before are kept, `day` itself is read each time while it runs."""
    midnight = datetime.combine(day, clock_time(0), tzinfo=ET)
    end = midnight + timedelta(days=1)
    now = datetime.now(timezone.utc)

    async def kept(key: tuple, load) -> dict[int, float]:
        if key in _closes:
            _closes.move_to_end(key)
            return _closes[key]
        found = await _shared_fetch(key, load)
        _closes[key] = found
        while len(_closes) > _MAX_ENTRIES:
            _closes.popitem(last=False)
        return found

    async def before() -> dict[int, float]:
        cuts = [midnight - timedelta(days=round(LOOKBACK_DAYS * i / _FETCH_PARTS)) for i in range(_FETCH_PARTS, -1, -1)]
        parts = await asyncio.gather(*(_load_closes(clients, symbol, a, b) for a, b in zip(cuts, cuts[1:])))
        return {ts: c for part in parts for ts, c in part.items()}

    key = ("release-impact", symbol, clients.feed, day)
    held, own = await asyncio.gather(
        kept(key, before),
        # A day that is over (a replay's) is kept as well.
        kept((*key, "own"), lambda: _load_closes(clients, symbol, midnight, end))
        if end <= now
        else _load_closes(clients, symbol, midnight, None),
    )
    return {**held, **own}


async def release_impact(clients, history, symbol: str, t: int, as_of: datetime) -> dict:
    """`impact` from the app's calendar and the feed's bars."""
    measured = STAND_INS.get(symbol, symbol)
    day = as_of.astimezone(ET).date()
    released = datetime.fromtimestamp(t, tz=timezone.utc).date()
    events, closes = await asyncio.gather(
        history.between(day - timedelta(days=LOOKBACK_DAYS), max(day, released) + timedelta(days=1)),
        _closes_through(clients, measured, day),
    )
    return {"symbol": measured, **await asyncio.to_thread(impact, events, closes, t, as_of)}
