from datetime import datetime, time, timedelta
from types import SimpleNamespace

import pytest

from app.scanners.noise_area_study import LOOKBACK, _checks, chart_view, curve, replay, replay_day, report
from app.services.market_clock import ET

OPEN = datetime(2026, 12, 8, 9, 30, tzinfo=ET)
DAY = OPEN.date()


def session(closes_at, opened=100.0, start=OPEN, bars=78):
    """Flat 5-minute candles, stepping to a new price at the given times. The
    volume sits in the first candle, so the VWAP stays at the open."""
    out, price = [], opened
    for i in range(bars):
        at = start + timedelta(minutes=5 * i)
        begins = price
        price = closes_at.get((at + timedelta(minutes=5)).time(), price)
        out.append(SimpleNamespace(
            timestamp=at, open=begins, high=max(begins, price), low=min(begins, price), close=price,
            volume=1 if i == 0 else 0, vwap=begins,
        ))
    return out


BANDS = {time(h, m): (99.0, 101.0) for h in range(10, 16) for m in (0, 30)}


def run(closes_at, bands=BANDS, cost_bps=0):
    bars = session(closes_at)
    return replay_day(DAY, bars, _checks(bars), bands, cost_bps)


def test_only_full_and_half_hours_from_ten_decide():
    assert [min(_checks(session({}))), max(_checks(session({})))] == [time(10, 0), time(15, 30)]
    assert run({time(10, 5): 102, time(10, 25): 100}) == []


def test_a_long_is_held_to_the_bell_while_above_the_band():
    (t,) = run({time(10, 30): 102, time(15, 0): 104})
    assert (t.side, t.entry, t.exit) == (1, 102, 104)
    assert t.entry_at.time() == time(10, 30) and t.ret == pytest.approx(0.02)


def test_back_inside_the_band_closes_it_at_the_next_half_hour():
    (t,) = run({time(10, 30): 102, time(11, 10): 100.5})
    assert t.exit == 100.5 and t.ret == pytest.approx(-0.015)


def test_through_both_bands_turns_the_position_round():
    first, second = run({time(10, 30): 102, time(12, 0): 98, time(14, 0): 97})
    assert (first.side, first.exit, second.side, second.entry, second.exit) == (1, 98, -1, 98, 97)


def test_the_vwap_has_to_agree():
    bars = session({time(10, 30): 102})
    checks = {at: (i, price, 103.0) for at, (i, price, _) in _checks(bars).items()}
    assert replay_day(DAY, bars, checks, BANDS, 0) == []


def test_costs_are_charged_on_both_sides():
    (free,), (paid,) = run({time(10, 30): 102}), run({time(10, 30): 102}, cost_bps=10)
    assert free.ret - paid.ret == pytest.approx(204 * 0.001 / 100)


def test_the_bands_use_only_earlier_days_and_reach_over_the_gap():
    # Every earlier day stood 1 % off its open from 10:00 on, closing at 101.
    days = {}
    for n in range(LOOKBACK + 1):
        start = OPEN - timedelta(days=LOOKBACK + 1 - n)
        days[start.date()] = session({time(10, 0): 101}, start=start)
    # Upper band: max(100, 101) * 1.01 = 102.01.
    assert replay({**days, DAY: session({time(10, 0): 102.0})}, 0)[-1].trades == []
    (last,) = replay({**days, DAY: session({time(10, 0): 102.1})}, 0)
    assert last.trades[0].side == 1
    assert [r["label"] for r in report([last], {**days, DAY: session({})})][:2] == ["all trades", "volatility target, up to 4x"]


def test_the_curve_compounds_and_measures_the_deepest_fall():
    c = curve([0.1, -0.5, 0.1])
    assert c["total"] == pytest.approx(1.1 * 0.5 * 1.1 - 1) and c["drawdown"] == pytest.approx(0.5)


def history(today):
    """Fifteen sessions 1 % off their open from 10:00 on, then `today`."""
    bars, day = [], OPEN - timedelta(days=1)
    while len(bars) < 15 * 78:
        if day.weekday() < 5 and day.date() != datetime(2026, 11, 26).date() and day.date() != datetime(2026, 11, 27).date():
            bars = session({time(10, 0): 101}, start=day) + bars
        day -= timedelta(days=1)
    return bars + today


def test_the_chart_sees_only_what_was_known():
    bars = history(session({time(10, 30): 103, time(12, 0): 100}))
    at = lambda h, m: datetime(2026, 12, 8, h, m, tzinfo=ET)  # noqa: E731
    before = chart_view(bars, at(10, 29))[-1]
    # Every check's zone from the open on: 101 (yesterday's close) up 1 %.
    assert len(before["steps"]) == 12 and before["turns"] == []
    assert before["steps"][0] == {"t": int(at(10, 0).timestamp()), "lower": pytest.approx(99), "upper": pytest.approx(102.01)}
    # The candle ending at the check decides, before the next one exists.
    assert [(t["side"], t["price"]) for t in chart_view(bars, at(10, 30))[-1]["turns"]] == [(1, 103)]
    assert [t["side"] for t in chart_view(bars, at(12, 0))[-1]["turns"]] == [1, 0]


def test_the_chart_says_what_decided_a_signal():
    bars = history(session({time(10, 30): 103, time(12, 0): 100}))
    entry, exit_ = chart_view(bars, datetime(2026, 12, 8, 12, 0, tzinfo=ET))[-1]["turns"]
    assert entry["seen"] == 103 and entry["bound"] == pytest.approx(102.01) and not entry["by_vwap"]
    # Out of the long: measured against the long's own bound, not the short's.
    assert exit_["seen"] == 100 and exit_["bound"] >= 102.01 - 1e-9


def test_the_chart_closes_at_the_bell_only_once_it_rang():
    bars = history(session({time(15, 30): 103}))
    at = lambda h, m: datetime(2026, 12, 8, h, m, tzinfo=ET)  # noqa: E731
    assert [t["side"] for t in chart_view(bars, at(15, 55))[-1]["turns"]] == [1]
    turns = chart_view(bars, at(16, 0))[-1]["turns"]
    assert [t["side"] for t in turns] == [1, 0] and turns[-1]["t"] == int(at(16, 0).timestamp())
    assert chart_view(bars, at(9, 31))[-1]["close"] < at(9, 30).timestamp()


def test_a_half_day_decides_nothing_at_its_early_bell():
    short = session({time(10, 0): 103}, start=datetime(2026, 11, 27, 9, 30, tzinfo=ET), bars=42)
    assert max(_checks(short, time(13, 0))) == time(12, 30)
