"""The bar size of a replayed chart and the step of its clock, over HTTP:
a query parameter arrives as text."""

import asyncio
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.auth.dependency import get_current_user
from app.replay import engine as engine_module
from app.replay.engine import ReplayEngine, ReplayEngineCache
from app.replay.store import ReplayStore
from app.routers import replay

OPEN = datetime(2026, 1, 5, 14, 30, tzinfo=timezone.utc)


def _bars(closes: list[float], minutes: int) -> list:
    return [
        SimpleNamespace(
            timestamp=OPEN + timedelta(minutes=minutes * i), open=c, high=c, low=c, close=c, volume=10, vwap=c
        )
        for i, c in enumerate(closes)
    ]


def _client(tmp_path, monkeypatch) -> TestClient:
    async def minutes(*_args):
        return _bars([10.0, 11.0, 12.0, 13.0, 14.0, 15.0, 16.0], 1)

    monkeypatch.setattr(engine_module, "get_cached_stock_minute_bars", minutes)
    app = FastAPI()
    app.include_router(replay.router)
    app.dependency_overrides[get_current_user] = lambda: {"id": 1}
    store = ReplayStore(str(tmp_path / "replay.sqlite3"))

    async def begin():
        await store.init_schema()
        day = date(2026, 1, 5).isoformat()
        await store.start(1, ["QQQ"], day, day, 3, (OPEN + timedelta(minutes=5)).isoformat())

    asyncio.run(begin())
    engines = ReplayEngineCache()
    engines.put(1, ReplayEngine({"QQQ": _bars([14.0, 19.0], 5)}, {}, []))
    app.state.replay_store = store
    app.state.replay_engines = engines
    app.state.alpaca_clients = None
    app.state.settings = SimpleNamespace(scanner_min_dollar_volume=0.0)
    return TestClient(app)


def test_a_chart_asks_for_its_bar_size(tmp_path, monkeypatch):
    client = _client(tmp_path, monkeypatch)
    closes = lambda q: [b["c"] for b in client.get(f"/api/replay/bars/QQQ{q}").json()["bars"]]  # noqa: E731
    assert closes("?minutes=1") == [10.0, 11.0, 12.0, 13.0, 14.0]
    assert closes("") == closes("?minutes=5") == [14.0]
    assert client.get("/api/replay/bars/QQQ?minutes=2").status_code == 422


def test_the_step_size_is_the_sessions(tmp_path, monkeypatch):
    client = _client(tmp_path, monkeypatch)
    assert client.patch("/api/replay/step-size", json={"minutes": 2}).status_code == 422
    assert client.patch("/api/replay/step-size", json={"minutes": 1}).json()["session"]["step_minutes"] == 1
    monkeypatch.setattr(replay, "_after_move", lambda *_args: asyncio.sleep(0))
    session = client.post("/api/replay/step", json={"direction": "backward"}).json()["session"]
    assert datetime.fromisoformat(session["as_of"]) == OPEN + timedelta(minutes=4)
