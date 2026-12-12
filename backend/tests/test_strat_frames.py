from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from app.strat.frames import bucket_minutes


def _bar(minute: int, o: float, h: float, l: float, c: float, v: int = 10):
    ts = datetime(2026, 12, 11, 14, 30, tzinfo=timezone.utc) + timedelta(minutes=minute)
    return SimpleNamespace(timestamp=ts, open=o, high=h, low=l, close=c, volume=v)


def test_buckets_open_on_the_quarter_hour():
    bars = [_bar(m, 100 + m, 101 + m, 99 + m, 100.5 + m) for m in range(0, 20)]
    out = bucket_minutes(bars, 15)
    assert [b["t"] for b in out] == ["2026-12-11T14:30:00+00:00", "2026-12-11T14:45:00+00:00"]
    first = out[0]
    assert first["o"] == 100
    assert first["h"] == 101 + 14
    assert first["l"] == 99
    assert first["c"] == 100.5 + 14
    assert first["v"] == 150


def test_a_gap_starts_a_new_bucket_rather_than_merging():
    bars = [_bar(0, 1, 2, 0.5, 1.5), _bar(31, 3, 4, 2.5, 3.5)]
    out = bucket_minutes(bars, 15)
    assert [b["t"][11:16] for b in out] == ["14:30", "15:00"]
