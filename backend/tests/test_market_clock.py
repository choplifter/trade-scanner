from datetime import date

from app.services.market_clock import day_of_week, is_opex_week


def test_day_of_week_labels():
    assert day_of_week(date(2026, 8, 8)) == "Saturday"
    assert day_of_week(date(2026, 8, 10)) == "Monday"


def test_is_opex_week_third_friday_of_month():
    # August 2026: Fridays fall on the 7th, 14th, 21st, 28th -- the 21st is
    # the third Friday, so its Mon-Fri week (17th-21st) is the OpEx week.
    assert is_opex_week(date(2026, 8, 21)) is True
    assert is_opex_week(date(2026, 8, 17)) is True  # Monday of that week
    assert is_opex_week(date(2026, 8, 14)) is False  # second Friday
    assert is_opex_week(date(2026, 8, 24)) is False  # week after


def test_is_opex_week_handles_month_boundary():
    # January 2027: 1st is a Friday -- the third Friday is the 15th.
    assert is_opex_week(date(2027, 1, 15)) is True
    assert is_opex_week(date(2027, 1, 1)) is False


# --- the header clock's countdown --------------------------------------------

from datetime import datetime

from app.services.market_clock import ET, next_session_change


def _at(y, m, d, hh, mm=0):
    return datetime(y, m, d, hh, mm, tzinfo=ET)


def test_during_the_session_the_next_change_is_the_close():
    at, session = next_session_change(_at(2026, 11, 5, 10, 15))
    assert (at, session) == (_at(2026, 11, 5, 16), "afterhours")


def test_before_the_open_the_next_change_is_the_open():
    assert next_session_change(_at(2026, 11, 5, 8, 0)) == (_at(2026, 11, 5, 9, 30), "regular")


def test_a_friday_night_looks_past_the_weekend():
    # 2026-11-06 is a Friday; Monday's premarket is next.
    assert next_session_change(_at(2026, 11, 6, 21, 0)) == (_at(2026, 11, 9, 4), "premarket")


def test_a_holiday_is_skipped_and_a_half_day_closes_early():
    # Thanksgiving 2026-11-26 is closed; the Friday after closes at 13:00.
    assert next_session_change(_at(2026, 11, 25, 21, 0)) == (_at(2026, 11, 27, 4), "premarket")
    assert next_session_change(_at(2026, 11, 27, 11, 0)) == (_at(2026, 11, 27, 13), "afterhours")
