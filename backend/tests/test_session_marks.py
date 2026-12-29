"""The prior session's close as a mark of its own.

The range bounds are covered through the indicators that draw them
(test_indicator_ranges, test_indicator_premarket); the close is newer and is
what the strategies now aim at, so its edges are pinned here directly: which
bar's close it is, and that an absent one is omitted from the marks rather
than reported as a zero a target could be dragged down to.
"""

from dataclasses import dataclass
from datetime import date, datetime, timedelta

from app.market_data import session_marks
from app.services.market_clock import trading_hours_for

# 2026-08-19 is a Wednesday with a full prior session on the 18th.
_DAY = date(2026, 8, 19)
_PRIOR = date(2026, 8, 18)
_PRIOR_OPEN, _PRIOR_CLOSE_TS = trading_hours_for(_PRIOR)


@dataclass
class _Bar:
    timestamp: datetime
    high: float
    low: float
    close: float


def _prior_bar(minutes_after_open, high, low, close):
    return _Bar(_PRIOR_OPEN + timedelta(minutes=minutes_after_open), high, low, close)


def test_the_close_is_the_last_regular_bar_by_timestamp():
    """By timestamp, not list position, so an unsorted series cannot report
    a mid-afternoon print as the close."""
    bars = [
        _prior_bar(300, 12.0, 11.0, 11.5),  # the actual last regular bar
        _prior_bar(1, 10.5, 10.0, 10.2),
    ]

    assert session_marks.prior_session_close(bars, _DAY) == 11.5


def test_an_afterhours_print_is_not_the_close():
    bars = [
        _prior_bar(300, 12.0, 11.0, 11.5),
        _Bar(_PRIOR_CLOSE_TS + timedelta(hours=2), 9.0, 8.0, 8.5),
    ]

    assert session_marks.prior_session_close(bars, _DAY) == 11.5


def test_no_prior_session_reports_none_not_zero():
    assert session_marks.prior_session_close([], _DAY) is None


def test_the_close_is_one_of_the_session_marks():
    bars = [_prior_bar(1, 12.0, 10.0, 11.5)]

    assert 11.5 in session_marks.marks_for_session(bars, _DAY)


def test_the_premarket_starts_at_four_not_at_midnight():
    bell = trading_hours_for(_DAY)[0]
    bars = [
        _Bar(bell.replace(hour=3, minute=59), 99.0, 1.0, 50.0),
        _Bar(bell.replace(hour=4, minute=0), 11.0, 10.0, 10.5),
        _Bar(bell - timedelta(minutes=1), 12.0, 10.5, 11.0),
        _Bar(bell, 98.0, 2.0, 50.0),
    ]

    assert session_marks.premarket_range(bars, _DAY) == (12.0, 10.0)
    assert session_marks.premarket_range(bars[:1], _DAY) == (None, None)


def _premarket(closes, step=5, wick=0.3):
    """One bar per `step` minutes from 08:00, each `wick` around its close."""
    start = trading_hours_for(_DAY)[0].replace(hour=8, minute=0)
    return [_Bar(start + timedelta(minutes=step * i), c + wick, c - wick, c) for i, c in enumerate(closes)]


def test_a_stray_print_does_not_set_the_premarket_low():
    """QQQ on 2026-11-19: one trade reported at 660 in a 672 market."""
    bars = _premarket([672.4, 672.2, 671.5, 671.2, 671.0])
    bars[2].low = 660.0

    high, low = session_marks.premarket_range(bars, _DAY)

    assert (round(high, 2), round(low, 2)) == (672.7, 670.7)


def test_a_stray_print_does_not_set_the_premarket_high():
    bars = _premarket([672.4, 672.2, 671.5, 671.2, 671.0])
    bars[0].high = 680.4

    assert round(session_marks.premarket_range(bars, _DAY)[0], 2) == 672.5


def test_a_real_drop_keeps_its_low():
    """Price went there and stayed: the closes follow."""
    bars = _premarket([672.4, 672.2, 661.0, 661.5, 662.0])

    assert round(session_marks.premarket_range(bars, _DAY)[1], 2) == 660.7


def test_minutes_and_five_minute_candles_give_the_same_range():
    """Also when a minute closes on the stray print."""
    minutes = _premarket([672.4, 672.2, 672.3, 672.1, 672.2, 672.0, 671.9, 665.7, 671.8, 671.7], step=1)
    fives = [
        _Bar(g[0].timestamp, max(b.high for b in g), min(b.low for b in g), g[-1].close)
        for g in (minutes[:5], minutes[5:])
    ] + _premarket([0, 0, 671.6, 671.5, 671.7])[2:]
    minutes += fives[2:]

    assert session_marks.premarket_range(minutes, _DAY) == session_marks.premarket_range(fives, _DAY)
    assert session_marks.premarket_range(minutes, _DAY)[1] > 671.0
