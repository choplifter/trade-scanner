from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest

from app.scanners.opening_range_study import replay, replay_day, summarise, with_cost
from app.services.market_clock import ET

OPEN = datetime(2026, 12, 8, 9, 30, tzinfo=ET)
CLOSE = datetime(2026, 12, 8, 16, 0, tzinfo=ET)


def day(candles, start=OPEN):
    """(open, high, low, close) per 5 minutes, then flat at the last close."""
    rows = candles + [(candles[-1][3],) * 4] * (78 - len(candles))
    return [
        SimpleNamespace(timestamp=start + timedelta(minutes=5 * i), open=o, high=h, low=lo, close=c, volume=100, vwap=(o + c) / 2)
        for i, (o, h, lo, c) in enumerate(rows)
    ]


RANGE = [(101, 102, 100, 101)] * 3  # middle 101
BREAK = (101, 102.6, 101, 102.5)
UP = day(RANGE + [BREAK])
FLAT = day(RANGE)


def run(bars, other=UP, **kwargs):
    return replay_day("SPY", bars, other, OPEN, CLOSE, **{"cost_bps": 0, **kwargs})


def test_enters_at_the_next_open_and_takes_two_r():
    (t,) = run(day(RANGE + [BREAK, (103, 103.5, 102.8, 103), (103, 107.5, 103, 107)]))
    assert (t.entry, t.stop, t.exit, t.reason) == (103, 101, 107, "target")
    assert t.entry_at == OPEN + timedelta(minutes=20)
    assert t.r == pytest.approx(2)


def test_the_other_index_has_to_break_too():
    bars = day(RANGE + [BREAK])
    assert run(bars, FLAT) == []
    assert len(run(bars, FLAT, confirm=False)) == 1


def test_a_candle_touching_both_counts_as_stopped():
    (t,) = run(day(RANGE + [BREAK, (103, 108, 100.9, 101.5)]))
    assert t.reason == "stop" and t.r == pytest.approx(-1)


def test_an_open_beyond_the_stop_fills_there():
    (t,) = run(day(RANGE + [BREAK, (103, 103, 102.5, 103), (100, 100.5, 100, 100.5)]))
    assert t.exit == 100 and t.r == pytest.approx(-1.5)


def test_what_is_open_is_closed_fifteen_minutes_before_the_bell():
    (t,) = run(day(RANGE + [BREAK, (103, 103.2, 102.9, 103)]))
    assert t.reason == "time" and t.r == pytest.approx(0)


def test_a_running_break_is_not_entered_again_and_two_trades_are_the_limit():
    target = (103, 107.5, 103, 107)
    assert len(run(day(RANGE + [BREAK, target]))) == 1
    lost = [BREAK, (103, 103, 100.9, 101)]
    other = day(RANGE + [BREAK] * 20)
    assert len(run(day(RANGE + lost * 5), other)) == 2


def test_no_entry_after_half_past_eleven():
    quiet = [(101, 101.5, 100.5, 101)] * 21  # up to the 11:25 candle
    other = day(RANGE + [BREAK] * 40)
    assert len(run(day(RANGE + quiet[:-1] + [BREAK]), other)) == 1
    assert run(day(RANGE + quiet + [BREAK]), other) == []


def test_shorts_mirror_longs_and_costs_are_charged_on_both_sides():
    bars = day(RANGE + [(101, 101, 99.4, 99.5), (99, 99.2, 98.8, 99), (99, 99, 94.5, 95)])
    (free,) = run(bars, bars)
    assert (free.side, free.exit) == (-1, 95) and free.r == pytest.approx(2)
    (paid,) = run(bars, bars, cost_bps=10)
    assert paid.r == pytest.approx(2 - (99 + 95) * 0.001 / 2)
    assert with_cost(free, 10).r == pytest.approx(paid.r)


def test_a_session_still_running_is_left_out():
    assert replay({"SPY": UP, "QQQ": UP}, 0)[1] == [OPEN.date()]
    assert replay({"SPY": UP[:40], "QQQ": UP[:40]}, 0) == ([], [])


def test_the_drawdown_is_the_deepest_fall_from_a_peak():
    trades = [SimpleNamespace(r=r, reason="stop", risk_pct=0.2) for r in (2, -1, -1, 2, -1)]
    row = summarise(trades, "x")
    assert row["drawdown_r"] == 2 and row["total_r"] == 1 and row["won"] == pytest.approx(0.4)
