import asyncio
from datetime import UTC, date, datetime, timedelta

import pytest

from app.options.models import CloseLeg, TriggerCreate, TriggerMove
from app.options.trigger_store import ACTIVE, CANCELLED, FAILED, FIRED, ORPHANED, WAITING, TriggerStore
from app.trading.errors import TradingError


def _body(**overrides) -> TriggerCreate:
    base = dict(
        underlying="spy",
        expiry=date(2026, 9, 18),
        legs=[CloseLeg(symbol="SPY260918P00740000", qty=1), CloseLeg(symbol="SPY260918P00745000", qty=-1)],
        qty=1,
        close_below=740.0,
    )
    base.update(overrides)
    return TriggerCreate(**base)


def _store(tmp_path) -> TriggerStore:
    store = TriggerStore(str(tmp_path / "t.sqlite3"))
    asyncio.run(store.init_schema())
    return store


def test_create_list_and_cancel_are_per_user_and_account(tmp_path):
    store = _store(tmp_path)
    mine = asyncio.run(store.create(1, "paper", _body()))
    asyncio.run(store.create(2, "paper", _body()))
    asyncio.run(store.create(1, "live", _body()))

    assert mine["status"] == ACTIVE and mine["underlying"] == "SPY" and mine["account"] == "paper"
    assert mine["legs"] == [{"symbol": "SPY260918P00740000", "qty": 1}, {"symbol": "SPY260918P00745000", "qty": -1}]
    assert [t["id"] for t in asyncio.run(store.list_for_user(1, "paper"))] == [mine["id"]]
    assert len(asyncio.run(store.list_for_user(1, "live"))) == 1
    assert len(asyncio.run(store.all_active())) == 3

    assert asyncio.run(store.cancel(2, mine["id"])) is False  # not theirs
    assert asyncio.run(store.cancel(1, mine["id"])) is True
    assert asyncio.run(store.cancel(1, mine["id"])) is False  # already cancelled
    assert len(asyncio.run(store.all_active())) == 2
    assert asyncio.run(store.list_for_user(1, "paper"))[0]["status"] == CANCELLED


def test_finished_triggers_drop_out_of_the_user_list_after_a_day(tmp_path):
    store = _store(tmp_path)
    old = datetime.now(UTC) - timedelta(hours=30)
    t = asyncio.run(store.create(1, "paper", _body(), now=old))
    asyncio.run(store.mark_fired(t["id"], 739.5, "ord-1", now=old))
    assert asyncio.run(store.list_for_user(1, "paper")) == []
    assert asyncio.run(store.list_for_user(1, "paper", include_finished_hours=48))[0]["fired_order_id"] == "ord-1"


def test_mark_transitions(tmp_path):
    store = _store(tmp_path)
    a = asyncio.run(store.create(1, "paper", _body()))
    b = asyncio.run(store.create(1, "paper", _body()))
    c = asyncio.run(store.create(1, "paper", _body()))

    asyncio.run(store.mark_fired(a["id"], 739.9, "ord-a"))
    asyncio.run(store.mark_failed(b["id"], "broker down", 1, final=False))
    asyncio.run(store.mark_orphaned(c["id"], "gone"))
    rows = {t["id"]: t for t in asyncio.run(store.list_for_user(1, "paper"))}
    assert rows[a["id"]]["status"] == FIRED and rows[a["id"]]["fired_price"] == 739.9
    assert rows[b["id"]]["status"] == ACTIVE and rows[b["id"]]["attempts"] == 1 and rows[b["id"]]["last_error"] == "broker down"
    assert rows[c["id"]]["status"] == ORPHANED
    assert [t["id"] for t in asyncio.run(store.all_active())] == [b["id"]]

    asyncio.run(store.mark_failed(b["id"], "still down", 3, final=True))
    assert asyncio.run(store.all_active()) == []
    assert {t["status"] for t in asyncio.run(store.list_for_user(1, "paper"))} == {FIRED, FAILED, ORPHANED}


def test_premium_bounds_are_stored_and_old_databases_get_the_columns(tmp_path):
    import sqlite3

    db = tmp_path / "old.sqlite3"
    # A database from before premium triggers existed: no premium columns.
    with sqlite3.connect(db) as conn:
        conn.executescript(
            """
            CREATE TABLE option_underlying_triggers (
                id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, account TEXT NOT NULL DEFAULT 'paper',
                underlying TEXT NOT NULL, expiry TEXT NOT NULL, legs TEXT NOT NULL, qty INTEGER NOT NULL,
                close_below REAL, close_above REAL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
                last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, fired_at TEXT,
                fired_price REAL, fired_order_id TEXT
            );
            """
        )
    store = TriggerStore(str(db))
    asyncio.run(store.init_schema())
    created = asyncio.run(store.create(1, "paper", _body(close_below=None, premium_below=1.2, premium_above=4.0)))
    assert created["premium_below"] == 1.2 and created["premium_above"] == 4.0 and created["close_below"] is None
    asyncio.run(store.mark_fired(created["id"], 1.15, "ord-9", on="premium"))
    (fired,) = asyncio.run(store.list_for_user(1, "paper"))
    assert fired["status"] == FIRED and fired["fired_price"] == 1.15 and fired["fired_on"] == "premium"


def test_trigger_needs_some_bound_and_ordered_premium_bounds():
    import pytest

    with pytest.raises(ValueError):
        _body(close_below=None)
    with pytest.raises(ValueError):
        _body(close_below=None, premium_below=3.0, premium_above=2.0)
    assert _body(close_below=None, premium_above=2.0).has_premium_bounds


def test_move_reprices_one_bound_in_place(tmp_path):
    store = _store(tmp_path)
    t = asyncio.run(store.create(1, "sim", _body(premium_below=6.56, premium_above=9.0)))

    moved = asyncio.run(store.move(1, "sim", t["id"], TriggerMove(premium_below=6.9)))
    assert (moved["premium_below"], moved["premium_above"], moved["close_below"]) == (6.9, 9.0, 740.0)
    assert moved["status"] == ACTIVE and moved["id"] == t["id"]

    # Not another user's, not from another account.
    assert asyncio.run(store.move(2, "sim", t["id"], TriggerMove(premium_below=7.0))) is None
    assert asyncio.run(store.move(1, "live", t["id"], TriggerMove(premium_below=7.0))) is None
    with pytest.raises(TradingError):
        asyncio.run(store.move(1, "sim", t["id"], TriggerMove(premium_below=9.0)))
    assert asyncio.run(store.all_active())[0]["premium_below"] == 6.9


def test_move_needs_an_active_trigger_that_has_the_bound(tmp_path):
    store = _store(tmp_path)
    t = asyncio.run(store.create(1, "sim", _body(premium_below=6.56)))
    with pytest.raises(TradingError):
        asyncio.run(store.move(1, "sim", t["id"], TriggerMove(premium_above=9.0)))
    asyncio.run(store.mark_fired(t["id"], 6.5, "ord-1", on="premium"))
    assert asyncio.run(store.move(1, "sim", t["id"], TriggerMove(premium_below=6.0))) is None


def test_a_trigger_given_an_order_waits_until_it_is_activated(tmp_path):
    store = _store(tmp_path)
    t = asyncio.run(store.create(1, "sim", _body(close_above=760.0), order_id="o1"))
    assert t["status"] == WAITING and t["order_id"] == "o1"
    assert asyncio.run(store.all_active()) == []
    assert [w["id"] for w in asyncio.run(store.all_waiting("sim"))] == [t["id"]]
    # Movable while it waits, both bounds kept in order.
    moved = asyncio.run(store.move(1, "sim", t["id"], TriggerMove(close_below=742.0)))
    assert (moved["close_below"], moved["close_above"], moved["status"]) == (742.0, 760.0, WAITING)
    with pytest.raises(TradingError):
        asyncio.run(store.move(1, "sim", t["id"], TriggerMove(close_below=761.0)))
    asyncio.run(store.activate(t["id"], 1, order_id=None))
    assert [a["id"] for a in asyncio.run(store.all_active("sim"))] == [t["id"]]
    # A late verdict on the order does not touch an armed trigger.
    asyncio.run(store.drop_waiting(t["id"], "late"))
    assert asyncio.run(store.get(1, "sim", t["id"]))["status"] == ACTIVE

    gone = asyncio.run(store.create(1, "sim", _body(), order_id="o2"))
    assert asyncio.run(store.cancel(1, gone["id"])) is True
    assert asyncio.run(store.all_waiting()) == []
