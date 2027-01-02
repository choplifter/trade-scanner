"""A replayed chart of an hour or longer: only what the replay clock has
reached, and the same levels as the minute charts beside it."""

import asyncio
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from app.market_data import bars as bars_module
from app.replay import engine as engine_module
from app.replay.engine import ReplayEngineCache
from app.routers import replay

AS_OF = datetime(2026, 12, 9, 14, 30, tzinfo=timezone.utc)  # 09:30 in New York


def _bar(ts, high=101.0, low=100.0):
    return SimpleNamespace(
        symbol="QQQ", timestamp=ts, open=low, high=high, low=low, close=(high + low) / 2, volume=1_000, vwap=None
    )


def test_the_hour_under_way_is_not_shown():
    hours = [_bar(AS_OF.replace(minute=0) + timedelta(hours=h)) for h in range(-3, 3)]
    done = replay._completed_by(hours, "1Hour", AS_OF)
    assert [b.timestamp.hour for b in done] == [11, 12, 13]


@pytest.mark.parametrize(
    ("timeframe", "start", "still_open", "over"),
    [
        ("1Day", datetime(2026, 12, 9, 5, tzinfo=timezone.utc), AS_OF, datetime(2026, 12, 9, 21, tzinfo=timezone.utc)),
        ("1Week", datetime(2026, 12, 7, 5, tzinfo=timezone.utc), AS_OF, datetime(2026, 12, 11, 21, tzinfo=timezone.utc)),
        ("1Month", datetime(2026, 12, 1, 5, tzinfo=timezone.utc), AS_OF, datetime(2027, 1, 1, 5, tzinfo=timezone.utc)),
    ],
)
def test_a_longer_candle_shows_once_its_period_is_over(timeframe, start, still_open, over):
    candle = [_bar(start)]
    assert replay._completed_by(candle, timeframe, still_open) == []
    assert replay._completed_by(candle, timeframe, over) == candle


def test_a_replayed_history_reaches_back_from_its_own_day():
    start, end = bars_module._history_window("1Hour", date(2026, 3, 10))
    assert end.date() == date(2026, 3, 11)
    assert end - start == timedelta(days=60)
    today = datetime.now(bars_module.ET).date()
    assert bars_module._history_window("1Hour", today)[1] is None


def test_the_hour_chart_gets_the_levels_of_the_minute_chart(monkeypatch):
    """QQQ in a replay of 9 Dec: 5m showed that day's levels, 1h today's."""
    first = AS_OF.replace(minute=0) - timedelta(hours=200)
    # Swings of 24 bars until the replayed moment, a different market after it.
    hourly = [_bar(first + timedelta(hours=i), 101.0 + abs(i % 24 - 12), 100.0 + abs(i % 24 - 12)) for i in range(200)]
    hourly += [_bar(AS_OF.replace(minute=0) + timedelta(hours=i), 171.0 + i % 9, 170.0 + i % 9) for i in range(200)]

    async def native(clients, symbol, timeframe, until=None):
        if timeframe != "1Hour":
            return []
        assert until == date(2026, 12, 9)
        return hourly

    async def session_bars(clients, symbol, timeframe, extended=False, until=None):
        assert until == date(2026, 12, 9)
        return hourly

    async def get_session(user_id):
        return {"user_id": user_id, "as_of": AS_OF.isoformat(), "lookback_days": 3}

    monkeypatch.setattr(replay, "get_historical_bars", native)
    monkeypatch.setattr(replay, "get_rth_session_bars", session_bars)

    async def price_is_there(clients, symbol, as_of):
        return None

    minute = [_bar(AS_OF - timedelta(minutes=5 * i)) for i in range(20, 0, -1)]
    engine = SimpleNamespace(has_bars=lambda s: True, bars_up_to=lambda s, t: minute, prepare_price=price_is_there)
    engines = ReplayEngineCache()
    engines.put(1, engine)
    state = SimpleNamespace(
        replay_store=SimpleNamespace(get=get_session), replay_engines=engines, alpaca_clients=None
    )
    request = SimpleNamespace(app=SimpleNamespace(state=state))

    def levels(timeframe):
        answer = asyncio.run(replay.get_replay_indicators("QQQ", request, timeframe, False, 5, {"id": 1}))
        return next(i["series"] for i in answer["indicators"] if i["name"] == "Market Structure")

    assert levels("1Min")
    assert levels("1Hour") == levels("1Min")
    assert max(levels("1Hour").values()) < 120

    answer = asyncio.run(replay.get_replay_history("QQQ", request, "1Hour", False, {"id": 1}))
    assert answer["bars"][-1]["t"].startswith("2026-12-09T13:00")


def test_a_restarted_backend_loads_a_paused_session_once(monkeypatch):
    calls = []

    async def load(clients, symbols, lookback_days):
        calls.append(symbols)
        await asyncio.sleep(0)
        return "engine"

    monkeypatch.setattr(engine_module, "load_replay_engine", load)
    cache = ReplayEngineCache()
    session = {"user_id": 1, "symbols": ["QQQ"], "lookback_days": 23}

    async def two_charts():
        return await asyncio.gather(cache.for_session(None, session), cache.for_session(None, session))

    assert asyncio.run(two_charts()) == ["engine", "engine"]
    assert calls == [["QQQ"]]


def test_a_failed_reload_is_tried_again(monkeypatch):
    async def fail(*args):
        raise RuntimeError("no data")

    async def load(*args):
        return "engine"

    cache = ReplayEngineCache()
    session = {"user_id": 1, "symbols": ["QQQ"], "lookback_days": 23}
    monkeypatch.setattr(engine_module, "load_replay_engine", fail)
    assert asyncio.run(cache.for_session(None, session)) is None
    monkeypatch.setattr(engine_module, "load_replay_engine", load)
    assert asyncio.run(cache.for_session(None, session)) == "engine"
