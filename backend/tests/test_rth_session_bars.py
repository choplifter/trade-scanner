from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

from app.market_data.bars import bucket_regular_session
from app.services.market_clock import ET


def _half_hours(day: date, start_et: str, count: int, base: float = 100.0):
    h, m = map(int, start_et.split(":"))
    t0 = datetime(day.year, day.month, day.day, h, m, tzinfo=ET)
    return [
        SimpleNamespace(
            symbol="SPY",
            timestamp=(t0 + timedelta(minutes=30 * i)).astimezone(timezone.utc),
            open=base + i,
            high=base + i + 2,
            low=base + i - 1,
            close=base + i + 1,
            volume=10,
            trade_count=1,
            vwap=base + i,
        )
        for i in range(count)
    ]


DAY = date(2026, 12, 11)
SESSIONS = {DAY: (datetime(2026, 12, 11, 9, 30, tzinfo=ET), datetime(2026, 12, 11, 16, 0, tzinfo=ET))}


def _et(bar) -> str:
    return bar.timestamp.astimezone(ET).strftime("%H:%M")


def test_hours_open_at_the_bell_and_drop_the_extended_hours():
    # 04:00 premarket through 19:30 after-hours, every half hour.
    bars = _half_hours(DAY, "04:00", 32)
    out = bucket_regular_session(bars, 2, SESSIONS)
    assert [_et(b) for b in out] == ["09:30", "10:30", "11:30", "12:30", "13:30", "14:30", "15:30"]
    first = out[0]
    assert (first.open, first.high, first.low, first.close) == (111, 114, 110, 113)
    assert first.volume == 20
    # The last hour is the session's last half hour only.
    assert out[-1].volume == 10


def test_four_hours_are_09_30_and_13_30():
    bars = _half_hours(DAY, "09:30", 13)
    out = bucket_regular_session(bars, 8, SESSIONS)
    assert [_et(b) for b in out] == ["09:30", "13:30"]
    assert [b.volume for b in out] == [80, 50]


def test_an_early_close_ends_the_session_there():
    early = {DAY: (SESSIONS[DAY][0], datetime(2026, 12, 11, 13, 0, tzinfo=ET))}
    out = bucket_regular_session(_half_hours(DAY, "09:30", 13), 2, early)
    assert [_et(b) for b in out] == ["09:30", "10:30", "11:30", "12:30"]
    assert out[-1].volume == 10


def test_a_day_without_a_session_is_left_out():
    assert bucket_regular_session(_half_hours(date(2026, 12, 12), "09:30", 4), 2, SESSIONS) == []


def test_the_extended_day_runs_from_four_to_eight():
    from datetime import datetime
    from types import SimpleNamespace

    from app.market_data.bars import extended_day_only
    from app.services.market_clock import ET

    bars = [SimpleNamespace(timestamp=datetime(2026, 12, 15, hour, tzinfo=ET)) for hour in range(24)]
    assert [b.timestamp.hour for b in extended_day_only(bars)] == list(range(4, 20))


def test_extended_four_hours_start_at_four():
    from app.market_data.bars import extended_hours

    out = bucket_regular_session(_half_hours(DAY, "04:00", 32), 8, extended_hours(SESSIONS))
    assert [_et(b) for b in out] == ["04:00", "08:00", "12:00", "16:00"]
    assert [b.volume for b in out] == [80, 80, 80, 80]
