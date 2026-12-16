"""Shared input data and small utilities for indicator files -- built once
per /bars request (see app.routers.symbols) and handed to every indicator's
compute() so no indicator file has to fetch its own bars from Alpaca.

This module itself is excluded from the indicator loader's directory scan
(see app.indicators.loader) -- it's infrastructure, not an indicator.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from functools import cached_property

import pandas as pd

from app.services.market_clock import ET


# Chart timeframes, finest to coarsest. The ordering is what lets an
# indicator declare a single ceiling ("not above this") instead of
# enumerating every timeframe it applies to -- see MAX_TIMEFRAME in
# app.indicators.loader.
#
# 1m/5m/15m are all fetched as "1Min" and bucketed client-side (see
# utils/aggregateBars in the frontend), so they arrive here as one key.
TIMEFRAME_ORDER: tuple[str, ...] = ("1Min", "1Hour", "4Hour", "1Day", "1Week", "1Month")


def timeframe_rank(timeframe: str) -> int:
    """Position on TIMEFRAME_ORDER.

    An unrecognised timeframe ranks finest rather than raising, so adding a
    new chart resolution shows every indicator until someone decides
    otherwise -- the opposite default would silently blank the whole panel.
    """
    try:
        return TIMEFRAME_ORDER.index(timeframe)
    except ValueError:
        return 0


@dataclass
class IndicatorContext:
    symbol: str
    minute_bars: pd.DataFrame
    weekly_bars: pd.DataFrame
    monthly_bars: pd.DataFrame
    # Hourly bars, alongside the weekly and monthly ones above: one more
    # resolution an indicator can choose, not a property of the request.
    #
    # This is the structural anchor. A level is worth trading because it held
    # on a timeframe with real participation, and it has to stay put while
    # you drop to a faster chart to time the entry -- so the indicator that
    # draws it reads this regardless of what the chart is showing. See
    # app.indicators.market_structure.
    hourly_bars: pd.DataFrame
    # The bars the chart is actually drawing: the minute bars on an intraday
    # chart (1m/5m/15m are bucketed from them client-side), the requested
    # timeframe's own bars above that. What a moving average or an
    # oscillator reads -- an EMA or an RSI belongs to the candles on screen,
    # so it has to be computed from them to line up with them. Levels keep
    # reading their own source resolution above, which is what makes a level
    # mean the same thing at every zoom. Left out, it is the minute bars.
    chart_bars: pd.DataFrame | None = None
    # Which chart resolution the caller asked for. Indicators do not read
    # this themselves -- the loader uses it to decide which of them run at
    # all, so an indicator's compute() never has to think about zoom.
    timeframe: str = "1Min"
    # "Now", from this request's point of view. Real wall-clock time for a
    # live chart (the default); a replay's `as_of` when this context was
    # built for a replayed session, so period-completion checks (see
    # prior_completed_period below) answer "as of the moment being
    # replayed" rather than leaking the real current week/month into a
    # past session's chart.
    as_of: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    # Outside the symbol's own bars: the 10-year yield (percent, UTC-stamped
    # app.market_data.cboe_history.Point -- minute points under an intraday
    # or hourly chart, daily closes above) and the tracked macro releases
    # over the chart's window (app.market_data.macro_calendar.MacroEvent).
    # Fetched by the caller like every other input here; empty when the
    # source had nothing, which the indicators read as "not known".
    ten_year: list = field(default_factory=list)
    macro_events: list = field(default_factory=list)

    def __post_init__(self) -> None:
        if self.chart_bars is None:
            self.chart_bars = self.minute_bars

    @cached_property
    def _minute_days(self) -> pd.Series:
        stamps = pd.to_datetime(self.minute_bars["timestamp"], utc=True)
        return stamps.dt.tz_convert(ET).dt.date

    @cached_property
    def minute_dates(self) -> list[date]:
        """The ET dates the minute bars cover, oldest first."""
        return [] if self.minute_bars.empty else sorted(self._minute_days.unique())

    def minute_bars_on(self, day: date) -> pd.DataFrame:
        """The minute bars of one ET date. For the indicators that measure a
        single session: walking all ten sessions bar by bar in Python to
        find one was most of what a chart load spent computing."""
        return self.minute_bars[self._minute_days == day]


_COLUMNS = ["timestamp", "open", "high", "low", "close", "volume", "vwap"]


def _bars_to_df(bars: list) -> pd.DataFrame:
    if not bars:
        return pd.DataFrame(columns=_COLUMNS)
    return pd.DataFrame(
        {
            "timestamp": [b.timestamp for b in bars],
            "open": [b.open for b in bars],
            "high": [b.high for b in bars],
            "low": [b.low for b in bars],
            "close": [b.close for b in bars],
            "volume": [b.volume for b in bars],
            # Alpaca's own per-bar trade-weighted price. Carried through
            # because it is a better answer to "what price did the money
            # trade at" than an H/L/C typical price, which weights a
            # one-tick wick the same as the bulk of the bar's volume.
            # None on feeds or bars that omit it -- an indicator using it
            # has to fall back rather than assume it is there.
            "vwap": [getattr(b, "vwap", None) for b in bars],
        }
    )


def build_context(
    symbol: str,
    minute_bars: list,
    weekly_bars: list,
    monthly_bars: list,
    timeframe: str = "1Min",
    hourly_bars: list | None = None,
    as_of: datetime | None = None,
    chart_bars: list | None = None,
    ten_year: list | None = None,
    macro_events: list | None = None,
) -> IndicatorContext:
    """`chart_bars` defaults to the minute bars: on an intraday chart those
    are what is drawn."""
    kwargs = {"as_of": as_of} if as_of is not None else {}
    return IndicatorContext(
        symbol=symbol,
        minute_bars=_bars_to_df(minute_bars),
        chart_bars=None if chart_bars is None else _bars_to_df(chart_bars),
        ten_year=list(ten_year or []),
        macro_events=list(macro_events or []),
        weekly_bars=_bars_to_df(weekly_bars),
        monthly_bars=_bars_to_df(monthly_bars),
        timeframe=timeframe,
        hourly_bars=_bars_to_df(hourly_bars or []),
        **kwargs,
    )


def prior_completed_period(df: pd.DataFrame, period_end, now: datetime | None = None) -> pd.Series | None:
    """The most recent bar whose own period has fully elapsed as of `now`.

    Alpaca's native weekly/monthly bars are keyed by period *start*, and the
    most recent bar in a lookback window is often still in progress (e.g.
    this week's bar exists and updates intraday even though the week isn't
    over) -- indexing bars[-2] to skip it breaks the moment the market's
    closed and the current period has genuinely already completed, since
    then the last bar *is* already done and bars[-2] would wrongly skip a
    valid one. Checking each bar's own end (period_end(bar_start)) against
    now avoids that off-by-one regardless of market/session state.

    `now` defaults to real wall-clock time, correct for a live chart. A
    caller building this from a replay's `as_of` must pass it explicitly --
    otherwise a replay of a past date would compare against real "now" and
    could report the *actual* current week/month as complete even while the
    replayed session is still mid-week, leaking a future period onto a past
    chart. See IndicatorContext.as_of and its callers here.

    period_end: bar timestamp -> that bar's period end, e.g.
    `lambda ts: ts + pd.Timedelta(days=7)` for weekly,
    `lambda ts: ts + pd.DateOffset(months=1)` for monthly.
    """
    if df.empty:
        return None
    now = pd.Timestamp(now if now is not None else datetime.now(timezone.utc))
    ends = df["timestamp"].apply(period_end)
    completed = df[ends <= now]
    if completed.empty:
        return None
    return completed.iloc[-1]
