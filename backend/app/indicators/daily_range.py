"""The prior trading day's regular-session high/low/close -- PDH/PDL
and yesterday's close.

The day-scale sibling of the weekly and monthly ranges, and the level most
day-trading setups are stated against: a break of yesterday's high, or a
rejection at yesterday's low.

Regular session only (09:30-16:00 ET, or the calendar's early close on a
half day). Extended-hours prints are deliberately excluded: they are thin
enough that one stray tick can set a "high" no meaningful volume traded at,
and today's premarket already has its own indicator.

Computed from the minute bars the chart request already fetched -- those
cover ten sessions (see bars._INTRADAY_SESSION_LOOKBACK), so no extra Alpaca
call is needed for one day back.
"""

from app.market_data import session_marks
from app.services.market_clock import trading_hours_for

NAME = "Daily Range"
KIND = "level"
# Close in a lighter shade of the same teal, matching the weekly range's
# convention: same period, different kind of level -- where price was
# accepted at the end of the day, not where it reached. Drawn here because
# the strategies may target it (session_marks.prior_session_close), and a
# target line landing on nothing would not be checkable by eye.
COLORS = {"High": "#2f9c8f", "Low": "#2f9c8f", "Close": "#6fbfb5"}
# How these lines are drawn. Width in pixels, dash one of solid / dotted /
# dashed / large-dashed / sparse-dotted. Omit either key for the default.
STYLE = {"width": 1, "dash": "dashed"}
# A day's range is contained inside a single weekly candle, so above 1Day
# these lines describe something the chart cannot show being crossed.
MAX_TIMEFRAME = "1Day"

_EMPTY = {"High": None, "Low": None, "Close": None}


class _Bar:
    """The fields session_marks reads, off a chart frame row."""

    __slots__ = ("close", "high", "low", "timestamp")

    def __init__(self, timestamp, high, low, close):
        self.timestamp = timestamp
        self.high = high
        self.low = low
        self.close = close


def compute(ctx) -> dict:
    """The regular-session high, low and close of the day before the latest
    trading day on the chart.

    The latest trading day is read from the bars, not the wall clock: while
    a session is running (or its premarket has printed) that is today, so
    the lines show yesterday; after the close and over the weekend it is the
    session just finished, so the lines show the one before it -- the prior
    day of the candles the chart ends on, as PDH/PDL is drawn on TradingView.
    The same answer session_marks.prior_session_range gives a strategy for
    the session being traded.

    The measurement lives in app.market_data.session_marks so a strategy can
    aim at the same number this draws.
    """
    trading_days = [day for day in ctx.minute_dates if trading_hours_for(day) is not None]
    if not trading_days:
        return _EMPTY
    current = trading_days[-1]
    # One day at a time, newest first: session_marks would find the same day
    # in the whole window, but only by reading every bar of it.
    for day in reversed(trading_days[:-1]):
        bars = [_Bar(row.timestamp, row.high, row.low, row.close) for row in ctx.minute_bars_on(day).itertuples()]
        high, low = session_marks.prior_session_range(bars, current)
        if high is not None:
            return {
                "High": high,
                "Low": low,
                "Close": session_marks.prior_session_close(bars, current),
            }
    return _EMPTY
