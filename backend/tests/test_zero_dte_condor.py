"""0DTE iron condors on minute bars: both short strikes by delta, the wings,
the stop on the whole condor, settlement on either side, the range guard
and the market features recorded at entry."""

import math
from datetime import date, time

from app.options.payoff import bs_price
from app.options.zero_dte import DayBars
from app.options.zero_dte_condor import CondorParams, simulate_condor

DAY = date(2025, 3, 14)
OPEN, CLOSE = 9 * 60 + 30, 16 * 60
IV = 0.15


def _chain(
    kind: str, path: dict[int, float], strikes=range(560, 621)
) -> dict[float, dict[int, float]]:
    return {
        float(k): {
            m: max(bs_price(kind, s, k, (CLOSE - m) / (365 * 24 * 60), IV), 0.01)
            for m, s in path.items()
            if m < CLOSE
        }
        for k in strikes
    }


def _path(start: float, end: float, wiggle: float = 0.0) -> dict[int, float]:
    return {
        m: start
        + (end - start) * (m - OPEN) / (CLOSE - OPEN)
        + wiggle * math.sin(m / 7)
        for m in range(OPEN, CLOSE + 1)
    }


def _bars(path):
    return DayBars(spot=path, puts=_chain("put", path), calls=_chain("call", path))


def test_a_quiet_day_keeps_both_sides_credit():
    path = _path(590.0, 590.5, wiggle=0.2)
    t = simulate_condor(
        DAY, _bars(path), CondorParams(entry=time(10, 0), short_delta=0.10, width=2.0)
    )
    assert t is not None and t.exit == "expiry" and t.exit_value == 0
    assert t.long_put == t.short_put - 2 and t.long_call == t.short_call + 2
    assert t.short_put < 590 < t.short_call
    assert 0.06 <= abs(t.put_delta) <= 0.14 and 0.06 <= t.call_delta <= 0.14
    assert math.isclose(t.credit, t.put_credit + t.call_credit - 0.04, abs_tol=1e-3)
    assert math.isclose(t.pnl, t.credit * 100 - 0.12, abs_tol=0.01), (
        "four opening legs of fees"
    )


def test_a_rally_through_the_call_side_loses_and_settles_at_intrinsic():
    path = _path(590.0, 600.0)
    t = simulate_condor(DAY, _bars(path), CondorParams(entry=time(10, 0), width=2.0))
    assert t.exit == "expiry" and math.isclose(t.exit_value, 2.0) and t.pnl < 0


def test_the_stop_closes_all_four_legs():
    path = _path(590.0, 580.0)
    t = simulate_condor(
        DAY, _bars(path), CondorParams(entry=time(10, 0), stop_mult=2.0)
    )
    assert t.exit == "stop" and t.exit_value >= 2 * t.credit
    assert math.isclose(t.pnl, (t.credit - t.exit_value) * 100 - 0.24, abs_tol=0.01)


def test_the_range_guard_moves_a_short_strike_past_the_days_range():
    # Sold off 6 dollars into 13:00 and came back: a near put sits inside the morning's range.
    path = {
        m: 590.0 - 6.0 * math.sin(math.pi * (m - OPEN) / (13 * 60 - OPEN))
        for m in range(OPEN, CLOSE + 1)
    }
    bars = _bars(path)
    plain = simulate_condor(
        DAY, bars, CondorParams(entry=time(13, 0), short_delta=0.25)
    )
    guarded = simulate_condor(
        DAY, bars, CondorParams(entry=time(13, 0), short_delta=0.25, range_guard=True)
    )
    low = min(v for m, v in path.items() if m <= 13 * 60)
    assert plain.short_put >= low
    assert guarded.short_put < low and guarded.short_put < plain.short_put
    assert guarded.range_open > 0.9


def test_entry_features_compare_implied_with_realised_moves():
    path = _path(590.0, 590.0, wiggle=0.3)
    t = simulate_condor(DAY, _bars(path), CondorParams(entry=time(12, 0)))
    assert (
        t.entry_iv is not None
        and t.rv is not None
        and math.isclose(t.iv_rv, t.entry_iv / t.rv, rel_tol=0.01)
    )


def test_no_calls_cached_skips_the_day():
    path = _path(590.0, 590.0)
    assert (
        simulate_condor(
            DAY, DayBars(spot=path, puts=_chain("put", path)), CondorParams()
        )
        is None
    )


def test_exit_by_closes_at_the_last_prints_before_the_bell():
    path = _path(590.0, 590.0, wiggle=0.2)
    t = simulate_condor(
        DAY, _bars(path), CondorParams(entry=time(13, 0), exit_by=time(15, 45))
    )
    assert t.exit == "time" and t.exit_at == "15:45" and not t.pinned
    assert t.exit_value > 0, "what is left of the time value, plus the crossing"
    assert math.isclose(t.pnl, (t.credit - t.exit_value) * 100 - 0.24, abs_tol=0.01)
