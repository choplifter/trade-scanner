from datetime import date, datetime, timedelta

import numpy as np
import pytest

from app.scanners.retest_study import Day, breakouts, build_day, compare
from app.services.market_clock import ET

DAY = date(2026, 12, 8)
# First 15 minutes 100-102: the level is 102, every stop 101.


def prices(after: list[tuple], length: int = 390) -> np.ndarray:
    """15 minutes of range, a 5-minute break to 102.5, then `after`
    (open, high, low, close per minute), then flat."""
    rows = [(101, 102, 100, 101)] * 15 + [(101, 101.5, 101, 101.5)] * 4 + [(101.5, 102.6, 101.5, 102.5)] + after
    rows += [(rows[-1][3],) * 4] * (length - len(rows))
    return np.array(rows, dtype=float)


def one(after, side=1):
    found = [b for b in breakouts("QQQ", DAY, Day(None, prices(after))) if b.side == side and b.level == "opening range"]
    return found[0] if found else None


def test_the_direct_entry_is_the_open_after_the_breakout_candle():
    b = one([(102.5, 103, 102.4, 103), (103, 105.6, 103, 105.5)])
    assert (b.at, b.price) == (20, 102.5)
    assert b.results["direct"][0] == pytest.approx(2)  # 1.5 at risk, target 105.5
    # Never came back: no trade for any of the others.
    assert all(r is None for name, r in b.results.items() if name != "direct")


def test_a_retest_waits_for_the_close_of_its_own_candle():
    # Touches 102 in the 1st minute and closes at 101.9, back above in the 2nd.
    b = one([(102.5, 102.5, 101.8, 101.9), (101.9, 102.3, 101.9, 102.2)] + [(102.2, 102.3, 102.1, 102.2)] * 3 + [(102.2, 110, 102.2, 110)])
    gross = {name: r and r[0] for name, r in b.results.items()}
    assert gross["retest 1m"] == gross["retest 5m"] == pytest.approx(2)
    # A 3-minute candle has to begin after the breakout: minutes 21-23.
    assert gross["retest 3m"] == pytest.approx(2)
    assert b.results["retest 1m tight"][1] > b.results["retest 1m"][1]  # less at risk, dearer in R


def test_no_retest_once_five_minutes_close_on_the_wrong_side_or_the_stop_was_hit():
    wrong = one([(102.5, 102.5, 101.8, 101.9)] * 5 + [(101.9, 103, 101.9, 103)] * 5)
    assert wrong.results["retest 1m"] is None and wrong.results["limit"] is not None
    deep = one([(102.5, 102.5, 100.9, 102.4)] + [(102.4, 103, 102.3, 103)] * 5)
    assert deep.results["retest 1m"] is None
    assert deep.results["limit"][0] == pytest.approx(-1)  # filled at 102, stopped in the same minute


def test_a_limit_needs_price_to_trade_through_it():
    assert one([(102.5, 102.5, 102, 102.3)] + [(102.3, 103, 102.3, 103)] * 5).results["limit"] is None


def test_a_level_already_passed_is_no_breakout():
    data = Day((100.5, 90.0), prices([]))  # the range closed above this premarket high
    assert [b.level for b in breakouts("QQQ", DAY, data)] == ["opening range"]


def test_the_comparison_counts_a_missed_breakout_as_nothing():
    run = one([(102.5, 103, 102.4, 103), (103, 105.6, 103, 105.5)])
    row = compare([run], "retest 1m", 0)
    assert (row["trades"], row["per_breakout"], row["missed_direct"]) == (0, 0, pytest.approx(2))
    assert row["gain"] == pytest.approx(-2)


def test_a_day_with_holes_is_left_out():
    opened = datetime(2026, 12, 8, 9, 30, tzinfo=ET)
    rows = [(opened + timedelta(minutes=m), 10.0, 11.0, 9.0, 10.5) for m in range(390) if m != 7]
    early = [(opened - timedelta(minutes=m), 10.0, 10.01, 9.99, 10.0) for m in range(60, 0, -1)]
    day = build_day(early + rows, opened, opened + timedelta(minutes=390))
    assert day.premarket == (10.01, 9.99) and list(day.prices[7]) == [10.5] * 4
    assert build_day(rows[:300], opened, opened + timedelta(minutes=390)) is None
