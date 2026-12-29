"""Intraday reference prices: today's premarket range, and the prior
session's high, low and close.

The other kind of level. app.market_data.levels finds structure the hard way
-- pivots, clustering, counting separate returns -- and answers "where has
this stock repeatedly turned over sixty days". These are read straight off
the tape and answer something much simpler: "where did the night, and
yesterday, leave the boundaries". No threshold, no counting. Yesterday's high
is a fact, not a finding.

That difference is why both exist. Structure levels sit multiple percent away
and a trade entered at VWAP rarely reaches one inside a session; these sit
where the day is actually being fought, which is what a rule holding "to the
next level" is aiming at.

Parameterised by session date rather than by "now", which is the whole reason
this is not just the two indicator files. A chart asks for today; a replay
asks for the day it is walking, and must get the answer that was knowable
then. Both are complete before the opening bell -- the premarket ends at the
open and yesterday ended yesterday -- so neither leaks the future into a
session being replayed.
"""

from statistics import median

from app.services.market_clock import ET, PREMARKET_START, trading_hours_for


# A premarket wick reaching further than this past the closes around it is a
# stray print, not a price: so many typical 5-minute ranges of that morning,
# and at least this share of the price. The feed carries trades reported at
# an older price (yesterday's close, a crossing price), most days just after
# 04:00 and again around 08:00-08:35. QQQ, 2026-11-19: 660.00 at 08:33, in a
# premarket that otherwise never traded below 670.21.
_STRAY_RANGES = 4.0
_STRAY_MIN_SHARE = 0.0015
_PREMARKET_BUCKET_SECONDS = 300


def _et_date(bar):
    return bar.timestamp.astimezone(ET).date()


def latest_session_date(bars: list):
    """The session the bars actually describe, which is not always today.

    Anchoring an intraday reference to the wall clock breaks the moment the
    clock and the data disagree -- on a Saturday there is no "today's
    premarket", so the line vanishes while the chart still shows Friday, and
    a strategy that aimed at Friday's premarket high is left pointing at a
    level the reader cannot see. Observed exactly that way: ALOY's target was
    11.43, its premarket high, with no premarket line drawn anywhere.

    During a live session this returns today and nothing changes.
    """
    return bars[-1].timestamp.astimezone(ET).date() if bars else None


def premarket_range(bars: list, session_date) -> tuple[float | None, float | None]:
    """High and low of `session_date`'s premarket, 04:00 ET to the opening bell.

    The overnight session before 04:00 does not count: the SIP feed carries
    its prints, and they put the high or low off TradingView's on most names.

    Stray prints do not count either (see _range_without_strays).

    The open comes from the calendar rather than a literal 09:30 so a half
    day is measured against its own bell.
    """
    hours = trading_hours_for(session_date)
    if hours is None:
        return None, None
    market_open = hours[0]

    session = [
        bar
        for bar in bars
        if _et_date(bar) == session_date
        and PREMARKET_START <= bar.timestamp.astimezone(ET).time()
        and bar.timestamp.astimezone(ET) < market_open
    ]
    if not session:
        return None, None
    return _range_without_strays(session)


def _range_without_strays(bars: list) -> tuple[float, float]:
    """High and low of `bars` (chronological), a stray wick counted only as
    far as the closes of its own and the neighbouring candles.

    Measured on 5-minute candles whatever the bars are: a replay has only
    those, and the live chart's minutes must give the same line. A minute can
    also close on a stray print, which five of them rarely do. A real move is
    kept: price stays there, so the closes follow it.
    """
    candles: list[list[float]] = []  # bucket, high, low, close
    for bar in bars:
        bucket = bar.timestamp.timestamp() // _PREMARKET_BUCKET_SECONDS
        if candles and candles[-1][0] == bucket:
            last = candles[-1]
            candles[-1] = [bucket, max(last[1], bar.high), min(last[2], bar.low), bar.close]
        else:
            candles.append([bucket, bar.high, bar.low, bar.close])

    typical = median([h - l for _, h, l, _ in candles if h > l] or [0.0])
    highs, lows = [], []
    for i, (_, high, low, close) in enumerate(candles):
        closes = [c[3] for c in candles[max(0, i - 1) : i + 2]]
        allowed = max(_STRAY_RANGES * typical, _STRAY_MIN_SHARE * close)
        highs.append(max(closes) if high - max(closes) > allowed else high)
        lows.append(min(closes) if min(closes) - low > allowed else low)
    return max(highs), min(lows)


def _prior_session(bars: list, session_date) -> list:
    """The most recent prior trading day's regular-session bars, or [].

    Extended-hours prints are excluded on purpose, matching the chart
    indicator: they are thin enough that one stray tick sets a "high" no
    meaningful volume traded at, and the premarket has its own range above.

    "Previous" is the most recent date before `session_date` that actually
    traded, not `session_date` minus one -- otherwise every Monday would
    measure a Sunday and report nothing.
    """
    earlier = sorted({_et_date(bar) for bar in bars if _et_date(bar) < session_date}, reverse=True)

    for day in earlier:
        hours = trading_hours_for(day)
        if hours is None:
            continue
        market_open, market_close = hours
        session = [
            bar
            for bar in bars
            if _et_date(bar) == day and market_open <= bar.timestamp.astimezone(ET) <= market_close
        ]
        if session:
            return session
    return []


def prior_session_range(bars: list, session_date) -> tuple[float | None, float | None]:
    """PDH/PDL: the previous trading day's *regular-session* high and low."""
    session = _prior_session(bars, session_date)
    if not session:
        return None, None
    return max(b.high for b in session), min(b.low for b in session)


def prior_session_close(bars: list, session_date) -> float | None:
    """Yesterday's regular-session close -- a different kind of level from
    the range bounds: where price was *accepted* at the end of the day, not
    where it reached. Aziz names it alongside the intraday levels as a
    target in its own right, which is why it is a mark here and not just a
    field on some chart.

    Read off the latest bar by timestamp rather than the last of the list,
    so an unsorted bar series cannot quietly report a mid-afternoon print
    as the close.
    """
    session = _prior_session(bars, session_date)
    if not session:
        return None
    return max(session, key=lambda b: b.timestamp).close


def marks_for_session(bars: list, session_date) -> list[float]:
    """Every intraday reference price knowable at `session_date`'s open.

    Absent ones are dropped rather than reported as zero: a symbol that did
    not trade premarket has no premarket range, and a zero would read as a
    level at zero and pull a target down to it.
    """
    marks = [
        *premarket_range(bars, session_date),
        *prior_session_range(bars, session_date),
        prior_session_close(bars, session_date),
    ]
    return [price for price in marks if price is not None and price > 0]
