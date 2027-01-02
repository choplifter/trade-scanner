"""A simulated trade entered in a replay says so, and when it replayed."""

import asyncio
import sqlite3
from datetime import UTC, datetime
from types import SimpleNamespace

from app.trading.sim.broker import SimBroker
from app.trading.sim.options_store import SimOptionsStore
from app.trading.sim.store import SimStore

AS_OF = datetime(2026, 5, 5, 14, 30, tzinfo=UTC)


def _order(symbol: str, side: str):
    return SimpleNamespace(
        symbol=symbol, side=side, qty=10, order_type="market", order_class="simple", client_order_id=None,
        limit_price=None, stop_price=None, time_in_force="day", take_profit_price=None, stop_loss_price=None,
    )


def _round_trip(broker: SimBroker, symbol: str, as_of: datetime | None) -> None:
    for side, price in (("buy", 100.0), ("sell", 101.0)):
        asyncio.run(broker.submit(_order(symbol, side), reference_price=price, as_of=as_of))


def test_stock_trades_carry_the_replayed_moment_of_their_entry(tmp_path):
    store = SimStore(str(tmp_path / "sim.sqlite3"))
    asyncio.run(store.init_schema())
    asyncio.run(store.ensure_account(1, 100_000))
    broker = SimBroker(store, 1)
    _round_trip(broker, "AAPL", AS_OF)
    _round_trip(broker, "MSFT", None)
    marks = {t["symbol"]: t["replay_as_of"] for t in asyncio.run(store.list_trades(1))}
    assert marks == {"AAPL": AS_OF.isoformat(), "MSFT": None}


def test_option_trades_go_by_the_source_of_the_entry_order(tmp_path):
    path = str(tmp_path / "sim.sqlite3")
    store = SimStore(path)
    asyncio.run(store.init_schema())
    asyncio.run(SimOptionsStore(path).init_schema())
    for order_id, source in (("r", "replay"), ("x", "opra")):
        asyncio.run(SimOptionsStore(path).insert_order(1, {
            "id": order_id, "client_order_id": None, "underlying": "QQQ", "strategy": "long_put", "direction": "open",
            "qty": 1, "filled_qty": 1, "limit_price": 1.0, "legs": [], "status": "filled", "net_fill_price": 1.0,
            "source": source, "submitted_at": AS_OF.isoformat(), "filled_at": None, "canceled_at": None,
            "as_of": AS_OF.isoformat(),
        }))
        asyncio.run(store.insert_trade(1, {
            "id": order_id, "symbol": "QQQ260505P00600000", "side": "long", "opened_at": AS_OF.isoformat(),
            "closed_at": AS_OF.isoformat(), "qty": 1, "entry_avg": 1, "exit_avg": 2, "pnl": 100, "pnl_pct": None,
            "initial_stop": None, "risk_per_share": None, "r_multiple": None, "entry_order_id": order_id,
            "exit_order_ids": [], "fill_count": 2, "multiplier": 100,
        }))
    marks = {t["id"]: t["replay_as_of"] for t in asyncio.run(store.list_trades(1))}
    assert marks == {"r": AS_OF.isoformat(), "x": None}


def test_an_older_database_gains_the_column(tmp_path):
    path = str(tmp_path / "sim.sqlite3")
    store = SimStore(path)
    asyncio.run(store.init_schema())
    with sqlite3.connect(path) as conn:
        conn.execute("ALTER TABLE sim_orders DROP COLUMN as_of")
    asyncio.run(store.init_schema())
    with sqlite3.connect(path) as conn:
        assert "as_of" in {row[1] for row in conn.execute("PRAGMA table_info(sim_orders)")}
