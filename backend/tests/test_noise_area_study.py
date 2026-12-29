from datetime import datetime, time, timedelta
from types import SimpleNamespace

import pytest

from app.scanners.noise_area_study import LOOKBACK, _checks, curve, replay, replay_day, report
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
