"""A stop/target on the underlying given with an options ticket."""

import asyncio
from datetime import date

import pytest
from pydantic import ValidationError

from app.options.models import SpreadTicket
from app.options.ticket_exits import arm_exits, check_exits, held_legs
from app.options.trigger_store import ACTIVE, WAITING, TriggerStore
from app.trading.errors import OrderRejected

PUT = "QQQ261019P00710000"


def _ticket(**overrides) -> SpreadTicket:
    base = dict(underlying="QQQ", strategy="long_put", expiry=date(2026, 10, 19), qty=2, long_strike=710.0)
    return SpreadTicket(**{**base, **overrides})


class _Service:
    async def spot(self, underlying):
        return 712.0


def _order(**overrides) -> dict:
    return {"id": "o1", "symbol": PUT, "side": "buy", "qty": "2", "status": "new", "legs": None, **overrides}


def _store(tmp_path) -> TriggerStore:
    store = TriggerStore(str(tmp_path / "t.sqlite3"))
    asyncio.run(store.init_schema())
    return store


def test_exits_must_be_ordered_and_not_on_a_share_package():
    with pytest.raises(ValidationError):
        _ticket(exit_below=715.0, exit_above=705.0)
    assert not _ticket().has_exits and _ticket(exit_above=715.0).has_exits


def test_exits_that_would_fire_at_once_or_on_live_refuse_the_ticket():
    asyncio.run(check_exits(_Service(), _ticket(exit_below=700.0, exit_above=716.0), "sim"))
    asyncio.run(check_exits(_Service(), _ticket(), "live"))
    for ticket, account in [
        (_ticket(exit_below=712.0), "sim"),
        (_ticket(exit_above=711.0), "paper"),
        (_ticket(exit_above=716.0), "live"),
    ]:
        with pytest.raises(OrderRejected):
            asyncio.run(check_exits(_Service(), ticket, account))


def test_held_legs_are_signed_totals():
    order = _order(legs=[{"symbol": PUT, "side": "OrderSide.SELL", "ratio_qty": "2"}, {"symbol": PUT, "side": "buy", "ratio_qty": "1"}])
    assert [leg.qty for leg in held_legs(order)] == [-4, 2]
    assert [leg.qty for leg in held_legs(_order())] == [2]


def test_armed_at_once_when_filled_and_waiting_otherwise(tmp_path):
    store = _store(tmp_path)
    ticket = _ticket(exit_below=700.0, exit_above=716.0)
    resting = asyncio.run(arm_exits(store, 1, "sim", ticket, _order()))["trigger"]
    assert resting["status"] == WAITING and resting["order_id"] == "o1"
    filled = asyncio.run(arm_exits(store, 1, "sim", ticket, _order(status="filled")))["trigger"]
    assert filled["status"] == ACTIVE and filled["order_id"] is None
    assert (filled["close_below"], filled["close_above"], filled["qty"]) == (700.0, 716.0, 2)
    assert asyncio.run(arm_exits(store, 1, "sim", _ticket(), _order())) == {"order": _order()}


def test_a_failure_to_arm_is_told_with_the_order():
    out = asyncio.run(arm_exits(None, 1, "sim", _ticket(exit_above=716.0), _order()))
    assert out["order"]["id"] == "o1" and out["trigger"] is None and out["exits_error"]
