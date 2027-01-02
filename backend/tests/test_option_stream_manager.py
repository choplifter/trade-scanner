"""OptionStreamManager batches a contract's prints into one trade message
per window and forwards the newest quote, on the chart topic."""

import asyncio
from dataclasses import dataclass, field
from datetime import datetime, timezone

from app.market_data import option_stream_manager as osm
from app.market_data.option_stream_manager import OptionStreamManager


@dataclass
class _Broadcasts:
    sent: list = field(default_factory=list)

    async def broadcast(self, topic, message):
        self.sent.append((topic, message))


@dataclass
class _Trade:
    symbol: str
    price: float
    size: int
    timestamp: datetime


@dataclass
class _Quote:
    symbol: str
    bid_price: float
    ask_price: float
    bid_size: int
    ask_size: int
    timestamp: datetime


def _manager(monkeypatch) -> tuple[OptionStreamManager, _Broadcasts]:
    monkeypatch.setattr(osm, "TRADE_FLUSH_INTERVAL_SECONDS", 0.01)
    monkeypatch.setattr(osm, "QUOTE_FLUSH_INTERVAL_SECONDS", 0.01)
    sink = _Broadcasts()
    return OptionStreamManager(clients=None, manager=sink, max_symbols=5), sink  # type: ignore[arg-type]


def test_trades_fold_into_one_message_per_window(monkeypatch):
    manager, sink = _manager(monkeypatch)

    async def run():
        t = datetime(2026, 9, 3, 15, 45, 12, tzinfo=timezone.utc)
        await manager._on_trade(_Trade("SPY260904C00765000", 3.10, 1, t))
        await manager._on_trade(_Trade("SPY260904C00765000", 3.25, 2, t.replace(second=30)))
        await manager._on_trade(_Trade("SPY260904C00765000", 3.05, 1, t.replace(second=40)))
        await asyncio.sleep(0.05)

    asyncio.run(run())
    (topic, msg), = sink.sent
    assert topic == "chart:SPY260904C00765000"
    assert msg["type"] == "trade" and msg["t"] == "2026-09-03T15:45:00+00:00"
    assert (msg["o"], msg["h"], msg["l"], msg["c"], msg["v"]) == (3.10, 3.25, 3.05, 3.05, 4.0)


def test_only_the_newest_quote_of_a_window_goes_out(monkeypatch):
    manager, sink = _manager(monkeypatch)

    async def run():
        t = datetime(2026, 9, 3, 15, 45, 12, tzinfo=timezone.utc)
        await manager._on_quote(_Quote("SPY260904C00765000", 3.0, 3.2, 10, 12, t))
        await manager._on_quote(_Quote("SPY260904C00765000", 3.05, 3.15, 8, 9, t.replace(second=13)))
        await asyncio.sleep(0.05)

    asyncio.run(run())
    (topic, msg), = sink.sent
    assert topic == "chart:SPY260904C00765000" and msg["type"] == "quote"
    assert (msg["bid"], msg["ask"], msg["bid_size"], msg["ask_size"]) == (3.05, 3.15, 8.0, 9.0)


def test_unsubscribe_of_an_unknown_symbol_is_a_no_op(monkeypatch):
    manager, _sink = _manager(monkeypatch)
    asyncio.run(manager.unsubscribe("SPY260904C00765000"))


class _Stream:
    def __init__(self):
        self.live: set[str] = set()
        self.calls: list[tuple] = []

    def subscribe_quotes(self, _handler, *symbols):
        self.calls.append(("sub", *symbols))
        self.live |= set(symbols)

    def unsubscribe_quotes(self, *symbols):
        self.calls.append(("unsub", *symbols))
        self.live -= set(symbols)

    def subscribe_trades(self, _handler, *_symbols):
        pass

    def unsubscribe_trades(self, *_symbols):
        pass


class _Clients:
    def __init__(self):
        self.option_stream = _Stream()

    def start_option_stream(self):
        pass


class _Socket:
    def __init__(self):
        self.sent = []

    async def send_json(self, message):
        self.sent.append(message)


A, B, C = "SPY260904C00760000", "SPY260904C00765000", "SPY260904C00770000"
T = datetime(2026, 9, 3, 15, 45, 12, tzinfo=timezone.utc)


def _chain_manager(monkeypatch, cap=400):
    monkeypatch.setattr(osm, "QUOTE_FLUSH_INTERVAL_SECONDS", 0.01)
    clients = _Clients()
    sink = _Broadcasts()
    return OptionStreamManager(clients, sink, max_symbols=5, max_chain_quotes=cap), clients.option_stream, sink  # type: ignore[arg-type]


def test_a_chain_gets_its_own_quotes_in_one_message(monkeypatch):
    manager, stream, sink = _chain_manager(monkeypatch)
    one, two = _Socket(), _Socket()

    async def run():
        await manager.watch_quotes(one, [A, B])
        await manager.watch_quotes(two, [B, C])
        assert stream.calls == [("sub", A, B), ("sub", C)]  # B only once
        await manager._on_quote(_Quote(A, 1.0, 1.1, 1, 1, T))
        await manager._on_quote(_Quote(B, 2.0, 2.1, 1, 1, T))
        await manager._on_quote(_Quote(B, 2.2, 2.3, 1, 1, T))
        await asyncio.sleep(0.05)

    asyncio.run(run())
    at = T.isoformat()
    assert one.sent == [{"type": "chain_quotes", "quotes": {A: [1.0, 1.1, at], B: [2.2, 2.3, at]}}]
    assert two.sent == [{"type": "chain_quotes", "quotes": {B: [2.2, 2.3, at]}}]
    assert sink.sent == []  # no chart is open on them


def test_scrolling_the_chain_swaps_the_contracts(monkeypatch):
    manager, stream, _sink = _chain_manager(monkeypatch)
    socket = _Socket()

    async def run():
        await manager.watch_quotes(socket, [A, B])
        await manager.watch_quotes(socket, [B, C])
        assert stream.live == {B, C}
        await manager.watch_quotes(socket, [])

    asyncio.run(run())
    assert stream.live == set()
    assert not manager._watchers and not manager._watched and not manager._quote_refs


def test_closing_the_chain_leaves_an_open_premium_chart_its_quotes(monkeypatch):
    manager, stream, sink = _chain_manager(monkeypatch)
    socket = _Socket()

    async def run():
        await manager.subscribe(A)
        await manager.watch_quotes(socket, [A])
        await manager.watch_quotes(socket, [])
        assert stream.live == {A}
        await manager._on_quote(_Quote(A, 1.0, 1.1, 1, 1, T))
        await asyncio.sleep(0.05)
        await manager.unsubscribe(A)

    asyncio.run(run())
    assert [topic for topic, _m in sink.sent] == [f"chart:{A}"]
    assert stream.live == set()


def test_past_the_cap_a_shared_contract_is_still_served(monkeypatch):
    manager, stream, _sink = _chain_manager(monkeypatch, cap=2)

    async def run():
        assert await manager.watch_quotes(_Socket(), [A, B]) == [A, B]
        assert await manager.watch_quotes(_Socket(), [C, B]) == [B]

    asyncio.run(run())
    assert stream.live == {A, B}
