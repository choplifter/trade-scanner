from dataclasses import dataclass
from datetime import date, datetime, time, timedelta

from app.replay.engine import ReplayEngine
from app.services.market_clock import ET

_DAY = date(2026, 1, 5)  # a real NYSE session
_BAR = timedelta(minutes=5)  # a bar counts once it is over


@dataclass
class _Bar:
    volume: float
    timestamp: datetime
    close: float = 10.0
    open: float = None  # type: ignore[assignment]
    high: float = None  # type: ignore[assignment]
    low: float = None  # type: ignore[assignment]

    def __post_init__(self):
        if self.open is None:
            self.open = self.close
        if self.high is None:
            self.high = self.close
        if self.low is None:
            self.low = self.close


def _session(closes: list[float], volume: float = 100_000.0, start: time = time(9, 30), day: date = _DAY):
    first = datetime.combine(day, start, tzinfo=ET)
    return [
        _Bar(volume=volume, close=c, open=c - 1, timestamp=first + timedelta(minutes=5 * i))
        for i, c in enumerate(closes)
    ]


def _daily(closes: list[float], volume: float = 1_000_000.0, end: date = _DAY):
    return [
        _Bar(
            volume=volume,
            close=c,
            timestamp=datetime.combine(end - timedelta(days=len(closes) - 1 - i), time(0, 0), tzinfo=ET),
        )
        for i, c in enumerate(closes)
    ]


_FLAT_CURVE = [(time(0, 0), 0.1), (time(23, 0), 1.0)]


def _daily_series(prev_close: float, days: int = 25) -> list[_Bar]:
    """`days` daily bars ending at _DAY (inclusive) -- past
    rvol_backtest._WARMUP_TRADING_DAYS (20), so _DAY's trailing-volume
    baseline is actually computed rather than skipped as unwarmed. The bar
    dated the day *before* _DAY carries `prev_close`: previous_closes()
    reads that bar's close as _DAY's gap denominator.
    """
    closes = [100.0] * (days - 2) + [prev_close, 100.0]
    return _daily(closes, end=_DAY)


def _engine(bars_by_symbol: dict[str, list], prev_close: float = 10.0) -> ReplayEngine:
    daily_by_symbol = {symbol: _daily_series(prev_close) for symbol in bars_by_symbol}
    return ReplayEngine(bars_by_symbol, daily_by_symbol, _FLAT_CURVE)


def test_gainers_and_losers_rank_the_cohort_at_a_given_timestamp():
    # AAA gaps up 20%, BBB gaps down 20% -- same magnitude, opposite sign, so
    # each should lead its own view and appear in neither of the other's.
    bars = {"AAA": _session([12.0]), "BBB": _session([8.0])}
    engine = _engine(bars)
    as_of = engine.timestamps[0] + _BAR

    views = engine.snapshot_views(as_of, min_dollar_volume=0.0)
    assert [r.symbol for r in views["gainers"]][:1] == ["AAA"]
    assert [r.symbol for r in views["losers"]][:1] == ["BBB"]
    assert "BBB" not in [r.symbol for r in views["gainers"]]
    assert "AAA" not in [r.symbol for r in views["losers"]]


def test_snapshot_views_uses_the_nearest_bar_at_or_before_as_of():
    bars = {"AAA": _session([11.0, 22.0])}
    engine = _engine(bars)
    first, second = (t + _BAR for t in engine.timestamps)

    # Between the two bars -- must read as the first bar's state, not the
    # second's (no look-ahead) and not empty (a real bar did happen).
    between = first + (second - first) / 2
    views = engine.snapshot_views(between, min_dollar_volume=0.0)
    row = next(r for r in views["most_active"] if r.symbol == "AAA")
    assert round(row.pct_change, 2) == 10.0  # 11.0 vs prev close 10.0, not 22.0's 120%


def test_snapshot_views_empty_before_the_first_timestamp():
    bars = {"AAA": _session([11.0])}
    engine = _engine(bars)
    before = engine.timestamps[0] - timedelta(days=1)
    views = engine.snapshot_views(before, min_dollar_volume=0.0)
    assert views == {"symbols": [], "gainers": [], "losers": [], "most_active": []}


def test_reference_price_and_day_high_match_the_ranked_row():
    bars = {"AAA": _session([11.0, 22.0])}
    engine = _engine(bars)
    ts = engine.timestamps[1] + _BAR
    assert engine.reference_price("AAA", ts) == 22.0
    assert engine.day_high("AAA", ts) == 22.0
    assert engine.reference_price("ZZZ", ts) is None


def test_bars_up_to_never_includes_a_bar_after_as_of():
    bars = {"AAA": _session([11.0, 22.0, 33.0])}
    engine = _engine(bars)
    first, second, _third = [b.timestamp + _BAR for b in bars["AAA"]]

    assert [b.close for b in engine.bars_up_to("AAA", first)] == [11.0]
    assert [b.close for b in engine.bars_up_to("AAA", second)] == [11.0, 22.0]
    # Between two bars -- must read as the earlier one only (no look-ahead).
    between = first + (second - first) / 2
    assert [b.close for b in engine.bars_up_to("AAA", between)] == [11.0]


def test_bars_up_to_empty_before_the_first_bar_or_for_an_unknown_symbol():
    bars = {"AAA": _session([11.0])}
    engine = _engine(bars)
    before = bars["AAA"][0].timestamp - timedelta(days=1)
    assert engine.bars_up_to("AAA", before) == []
    assert engine.bars_up_to("ZZZ", bars["AAA"][0].timestamp) == []


def test_first_at_or_after_lands_on_the_next_available_bar():
    bars = {"AAA": _session([11.0, 22.0])}
    engine = _engine(bars)
    first, second = engine.timestamps
    assert engine.first_at_or_after(first) == first
    assert engine.first_at_or_after(first + timedelta(minutes=1)) == second
    assert engine.first_at_or_after(second + timedelta(days=1)) is None


def test_start_and_end_span_the_available_range():
    bars = {"AAA": _session([11.0, 22.0, 33.0])}
    engine = _engine(bars)
    assert engine.start == engine.timestamps[0]
    assert engine.end == engine.timestamps[-1] + _BAR


def test_empty_bars_yield_no_timestamps_and_empty_views():
    engine = _engine({})
    assert engine.timestamps == []
    assert engine.start is None and engine.end is None
    views = engine.snapshot_views(datetime.combine(_DAY, time(9, 30), tzinfo=ET), min_dollar_volume=0.0)
    assert views == {"symbols": [], "gainers": [], "losers": [], "most_active": []}


def test_ensure_bars_fetches_a_symbol_outside_the_session_for_the_chart_only():
    import asyncio

    engine = _engine({"AAA": _session([12.0, 12.5])})
    as_of = engine.timestamps[-1] + _BAR
    calls: list[list[str]] = []

    async def fetch(_clients, symbols, _lookback, cache_dir=None):
        calls.append(list(symbols))
        return {"SPY": _session([500.0, 501.0, 502.0])}

    assert engine.bars_up_to("SPY", as_of) == []
    asyncio.run(engine.ensure_bars(None, ["spy"], 4, fetch=fetch))
    assert calls == [["SPY"]]
    # Clipped to as_of like a session symbol's bars.
    assert [b.close for b in engine.bars_up_to("SPY", as_of)] == [500.0, 501.0]
    # Already held: no second fetch, and the ranked cohort is untouched.
    asyncio.run(engine.ensure_bars(None, ["SPY", "AAA"], 4, fetch=fetch))
    assert calls == [["SPY"]]
    assert [r.symbol for r in engine.snapshot_views(as_of, min_dollar_volume=0.0)["gainers"]] == ["AAA"]


def test_ensure_bars_remembers_a_symbol_without_bars_instead_of_refetching():
    import asyncio

    engine = _engine({"AAA": _session([12.0])})
    calls = 0

    async def fetch(_clients, symbols, _lookback, cache_dir=None):
        nonlocal calls
        calls += 1
        return {}

    asyncio.run(engine.ensure_bars(None, ["ZZZ"], 4, fetch=fetch))
    asyncio.run(engine.ensure_bars(None, ["ZZZ"], 4, fetch=fetch))
    assert calls == 1
    assert engine.has_bars("ZZZ")
    assert engine.bars_up_to("ZZZ", engine.timestamps[0]) == []


def test_the_symbol_list_has_every_symbol_in_the_given_order():
    # Neither ranked nor filtered by dollar volume; BBB's bars start later.
    bars = {"BBB": _session([8.0], start=time(9, 40)), "AAA": _session([12.0, 12.5, 13.0, 13.5])}
    engine = _engine(bars)
    first, second, third, fourth = (t + _BAR for t in engine.timestamps)
    listed = lambda at: [(r.symbol, r.last_price) for r in engine.snapshot_views(at, 1e12)["symbols"]]  # noqa: E731
    assert listed(second) == [("AAA", 12.5)]
    assert listed(third) == [("BBB", 8.0), ("AAA", 13.0)]
    # No bar of BBB's at this minute: its last one stands.
    assert listed(fourth) == [("BBB", 8.0), ("AAA", 13.5)]
    assert listed(fourth + timedelta(days=1)) == []


def test_a_moved_clock_reaches_the_open_tables():
    import asyncio
    from types import SimpleNamespace

    from app.replay.loop import broadcast_views, topic_for

    engine = _engine({"AAA": _session([12.0, 12.5])})
    sent = []

    class Manager:
        def has_subscribers(self, topic):
            return topic == topic_for(7, "symbols")

        async def broadcast(self, topic, payload):
            sent.append((topic, payload["rows"][0]["last_price"]))

    settings = SimpleNamespace(scanner_min_dollar_volume=0.0)
    asyncio.run(broadcast_views(7, engine, engine.timestamps[1] + _BAR, Manager(), settings))
    assert sent == [(topic_for(7, "symbols"), 12.5)]


def test_the_session_remembers_who_chose_the_symbols(tmp_path):
    import asyncio
    import sqlite3

    from app.replay.store import ReplayStore

    path = str(tmp_path / "replay.sqlite3")
    # A table from before the column, with a session in it.
    with sqlite3.connect(path) as conn:
        conn.execute(
            "CREATE TABLE replay_sessions (user_id INTEGER PRIMARY KEY, symbols TEXT NOT NULL, start_date TEXT NOT NULL, "
            "end_date TEXT NOT NULL, lookback_days INTEGER NOT NULL, as_of TEXT NOT NULL, playing INTEGER NOT NULL DEFAULT 0, "
            "speed REAL NOT NULL DEFAULT 1.0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
        )
        conn.execute("INSERT INTO replay_sessions VALUES (1, '[]', 'd', 'd', 3, 'd', 0, 1.0, 'd', 'd')")
    conn.close()

    async def run():
        store = ReplayStore(path)
        await store.init_schema()
        await store.init_schema()
        old = await store.get(1)
        picked = await store.start(1, ["QQQ"], "d", "d", 3, "d", hand_picked=True)
        derived = await store.start(1, ["AAA"], "d", "d", 3, "d")
        assert (old["step_minutes"], picked["step_minutes"]) == (5, 5)
        assert (await store.update(1, step_minutes=1))["step_minutes"] == 1
        # The choice outlives the session.
        assert (await store.start(1, ["QQQ"], "d", "d", 3, "d"))["step_minutes"] == 1
        return old["hand_picked"], picked["hand_picked"], derived["hand_picked"]

    assert asyncio.run(run()) == (False, True, False)


def _minutes(closes: list[float], start: time = time(9, 30), day: date = _DAY):
    first = datetime.combine(day, start, tzinfo=ET)
    return [_Bar(volume=10.0, close=c, timestamp=first + timedelta(minutes=i)) for i, c in enumerate(closes)]


def _with_minutes(engine: ReplayEngine, symbol: str, minutes: list, as_of: datetime) -> list:
    import asyncio

    calls = []

    async def fetch(_clients, symbol, start, end):
        calls.append((symbol, start, end))
        return minutes

    asyncio.run(engine.ensure_minutes(None, symbol, as_of, fetch=fetch))
    asyncio.run(engine.ensure_minutes(None, symbol, as_of, fetch=fetch))
    assert len(calls) == 1
    return calls


def test_the_running_minute_and_the_running_candle_are_not_known():
    engine = _engine({"AAA": _session([11.0, 22.0])})
    opened = engine.timestamps[0]
    at = lambda m: opened + timedelta(minutes=m)  # noqa: E731
    # At the stamp of a candle none of it has traded yet.
    assert engine.bars_up_to("AAA", at(0)) == []
    calls = _with_minutes(engine, "AAA", _minutes([10.1, 10.9, 10.4, 10.5, 11.0, 21.0, 20.0]), at(2))
    # The replayed day and the two sessions before it, over the New Year.
    assert [d.astimezone(ET).date() for d in calls[0][1:]] == [date(2025, 12, 31), date(2026, 1, 6)]

    assert [b.close for b in engine.minutes_up_to("AAA", at(2))] == [10.1, 10.9]
    [forming] = engine.bars_up_to("AAA", at(3))
    assert (forming.timestamp, forming.open, forming.high, forming.low, forming.close) == (opened, 10.1, 10.9, 10.1, 10.4)
    assert forming.volume == 30.0
    assert engine.reference_price("AAA", at(3)) == 10.4
    # Over: the fetched candle itself, and the next one begins with its first minute.
    assert [b.close for b in engine.bars_up_to("AAA", at(5))] == [11.0]
    assert [b.close for b in engine.bars_up_to("AAA", at(6))] == [11.0, 21.0]


def test_the_list_moves_with_the_minutes_the_chart_has():
    engine = _engine({"AAA": _session([11.0, 22.0]), "BBB": _session([8.0, 9.0])})
    as_of = engine.timestamps[1] + timedelta(minutes=2)
    _with_minutes(engine, "AAA", _minutes([11.0, 11.0, 11.0, 11.0, 11.0, 13.0, 12.0]), as_of)
    rows = {r.symbol: r for r in engine.snapshot_views(as_of, 0.0)["symbols"]}
    assert (rows["AAA"].last_price, round(rows["AAA"].pct_change, 1), rows["AAA"].day_high) == (12.0, 20.0, 13.0)
    assert rows["BBB"].last_price == 8.0
    assert engine.day_high("AAA", as_of) == 13.0


def test_minutes_of_another_day_are_not_used():
    engine = _engine({"AAA": _session([11.0])})
    as_of = engine.timestamps[0] + timedelta(minutes=2)
    _with_minutes(engine, "AAA", _minutes([10.1, 10.2]), as_of)
    assert engine.minutes_up_to("AAA", as_of + timedelta(days=1)) == []
    assert engine.reference_price("AAA", as_of + timedelta(days=1)) is None


def test_a_price_inside_a_candle_survives_a_failed_minute_fetch(monkeypatch):
    import asyncio

    from app.replay import engine as module

    fetches = 0

    async def broken(*_args):
        nonlocal fetches
        fetches += 1
        raise RuntimeError("no feed")

    monkeypatch.setattr(module, "get_cached_stock_minute_bars", broken)
    engine = _engine({"AAA": _session([11.0, 22.0])})
    end = engine.timestamps[0] + _BAR
    asyncio.run(engine.prepare_price(None, "AAA", end))
    assert fetches == 0  # on a mark the candle has the price
    asyncio.run(engine.prepare_price(None, "AAA", end + timedelta(minutes=2)))
    assert fetches == 1
    assert engine.reference_price("AAA", end + timedelta(minutes=2)) == 11.0


def test_the_running_candle_is_stamped_in_the_feeds_timezone():
    """The strategy indicators read the stamps as one pandas column, which
    fails on two timezone objects even if both mean UTC."""
    import pandas as pd
    from datetime import timezone

    feed_utc = timezone(timedelta(0), "feed")
    five, minutes = _session([11.0, 22.0]), _minutes([10.1, 10.9, 10.4, 10.5, 11.0, 21.0])
    for bar in five + minutes:
        bar.timestamp = bar.timestamp.astimezone(feed_utc)
    engine = _engine({"AAA": five})
    as_of = (engine.timestamps[1] + timedelta(minutes=1)).astimezone(timezone.utc)
    _with_minutes(engine, "AAA", minutes, as_of)
    bars = engine.bars_up_to("AAA", as_of)
    assert len(bars) == 2
    pd.to_datetime(pd.Series([b.timestamp for b in bars]))


def test_a_session_starts_at_the_bell_with_the_premarket_behind_it():
    premarket = _session([10.5, 10.6], start=time(9, 20))
    engine = _engine({"AAA": premarket + _session([12.0, 12.5])})
    bell = datetime.combine(_DAY, time(9, 30), tzinfo=ET)
    assert engine.start == engine.first_at_or_after(datetime.combine(_DAY, time(0), tzinfo=ET)) == bell
    assert [b.close for b in engine.bars_up_to("AAA", bell)] == [10.5, 10.6]
    assert engine.reference_price("AAA", bell) == 10.6
    assert engine.snapshot_views(bell, 0.0)["gainers"] == []


def test_the_bell_does_not_show_yesterdays_ranking():
    engine = _engine({"AAA": _session([12.0])})
    tomorrow = datetime.combine(_DAY + timedelta(days=1), time(9, 30), tzinfo=ET)
    assert engine.snapshot_views(tomorrow, 0.0)["gainers"] == []
    assert engine.day_high("AAA", tomorrow) is None
