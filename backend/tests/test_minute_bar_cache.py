"""The chart's minute window: cached, topped up, and fetched once when the
candles and the indicators ask for it together."""

import asyncio
import gzip
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import orjson
import pytest

from app.indicators.context import build_context
from app.indicators.loader import run_indicators
from app.market_data import bars as bars_module
from app.routers.symbols import _bars_response

START = datetime(2026, 12, 11, 9, 0, tzinfo=timezone.utc)


def _bar(minute: int, close: float = 100.0):
    return SimpleNamespace(
        timestamp=START + timedelta(minutes=minute),
        open=close, high=close + 1, low=close - 1, close=close, volume=10, vwap=close,
    )


class _Data:
    def __init__(self, tape):
        self.tape = tape
        self.starts = []

    def get_stock_bars(self, request):
        start = request.start
        if start.tzinfo is None:  # alpaca-py stores naive UTC
            start = start.replace(tzinfo=timezone.utc)
        self.starts.append(start)
        return SimpleNamespace(data={request.symbol_or_symbols: [b for b in self.tape if b.timestamp >= start]})


@pytest.fixture
def clients(monkeypatch):
    monkeypatch.setattr(bars_module, "_minute_cache", {})
    monkeypatch.setattr(bars_module, "intraday_chart_lookback_start_utc", lambda: START)
    monkeypatch.setattr(bars_module, "_MINUTE_FRESH_SECONDS", 0.0)
    return SimpleNamespace(data=_Data([_bar(i) for i in range(60)]), feed="sip")


def _load(clients, symbol="SPY"):
    return asyncio.run(bars_module.get_intraday_minute_bars(clients, symbol))


def test_a_repeat_load_fetches_only_the_newest_bars(clients):
    first = _load(clients)
    clients.data.tape.append(_bar(60, 105.0))
    second = _load(clients)
    assert clients.data.starts == [START, START + timedelta(minutes=59 - 15)]
    assert [b.timestamp for b in second] == [b.timestamp for b in clients.data.tape]
    # The list handed out before is left as it was.
    assert len(first) == 60


def test_a_revised_bar_inside_the_overlap_replaces_the_one_held(clients):
    _load(clients)
    clients.data.tape[-1] = _bar(59, 111.0)
    bars = _load(clients)
    assert len(bars) == 60
    assert bars[-1].close == 111.0


def test_a_new_session_window_is_fetched_whole(clients, monkeypatch):
    _load(clients)
    later = START + timedelta(minutes=10)
    monkeypatch.setattr(bars_module, "intraday_chart_lookback_start_utc", lambda: later)
    assert _load(clients)[0].timestamp == later
    assert clients.data.starts[-1] == later


def test_loads_at_the_same_moment_share_one_fetch(clients):
    async def both():
        return await asyncio.gather(
            bars_module.get_intraday_minute_bars(clients, "SPY"),
            bars_module.get_intraday_minute_bars(clients, "SPY"),
        )

    a, b = asyncio.run(both())
    assert a is b
    assert len(clients.data.starts) == 1


def test_a_failed_fetch_is_not_kept(clients, monkeypatch):
    def broken(request):
        raise RuntimeError("down")

    good = clients.data.get_stock_bars
    monkeypatch.setattr(clients.data, "get_stock_bars", broken)
    with pytest.raises(RuntimeError):
        _load(clients)
    monkeypatch.setattr(clients.data, "get_stock_bars", good)
    assert len(_load(clients)) == 60


def test_the_cache_is_bounded(clients):
    for i in range(bars_module._MINUTE_MAX_ENTRIES + 3):
        _load(clients, f"S{i}")
    assert len(bars_module._minute_cache) == bars_module._MINUTE_MAX_ENTRIES


def test_omitted_studies_keep_their_names_and_formulas():
    ctx = build_context("TEST", [_bar(i) for i in range(60)], [], [])
    full = {i["name"]: i for i in run_indicators(ctx)}
    lean = {i["name"]: i for i in run_indicators(ctx, omit_studies=True)}
    assert full.keys() == lean.keys()
    for name in ("MA", "Bollinger", "RSI"):
        assert lean[name]["series"].keys() == full[name]["series"].keys()
        assert all(points == [] for points in lean[name]["series"].values())
        assert lean[name]["study"] == full[name]["study"]
    assert lean["VWAP"]["series"] == full["VWAP"]["series"]


@pytest.mark.parametrize("accept, encoding", [("gzip, br", "gzip"), ("", None)])
def test_the_response_is_compressed_for_a_client_that_takes_it(accept, encoding):
    request = SimpleNamespace(headers={"accept-encoding": accept})
    response = asyncio.run(_bars_response(request, {"v": [1.5, None]}))
    assert response.headers.get("content-encoding") == encoding
    body = gzip.decompress(response.body) if encoding else response.body
    assert orjson.loads(body) == {"v": [1.5, None]}
