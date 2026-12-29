"""A stop and target on the underlying's price, given with the opening order.

Alpaca attaches no exits to an option order, so the dashboard arms them
itself: an exit trigger (app.options.trigger_store) created with the order,
watched once the order has filled (app.options.monitor.settle_waiting).
Simulation and paper; on the live account a trigger is armed by hand, with
its own typed confirmation.
"""

import logging

from app.options.models import CloseLeg, SpreadTicket, TriggerCreate
from app.options.monitor import FILLED, order_status
from app.options.trigger_store import TriggerStore
from app.trading.errors import OrderRejected

logger = logging.getLogger(__name__)


def refuse_crossed(below: float | None, above: float | None, spot: float) -> None:
    """A bound the price is already through would close on the next check."""
    if below is not None and below >= spot:
        raise OrderRejected(f"{below:g} is not below the current price {spot:.2f}", field="exit_below")
    if above is not None and above <= spot:
        raise OrderRejected(f"{above:g} is not above the current price {spot:.2f}", field="exit_above")


async def check_exits(service, ticket: SpreadTicket, account: str) -> None:
    """Before the order goes out: exits that would fire at once, or that this
    account does not take, refuse the ticket."""
    if not ticket.has_exits:
        return
    if account == "live":
        raise OrderRejected(
            "Live: arm the stop and target under Open spreads once the position is held, with confirmation.",
            field="exit_below",
        )
    spot = await service.spot(ticket.underlying.upper())
    if not spot:
        raise OrderRejected(f"No price for {ticket.underlying} to place a stop or target against", field="exit_below")
    refuse_crossed(ticket.exit_below, ticket.exit_above, spot)


def held_legs(order: dict) -> list[CloseLeg]:
    """What the filled order will hold: signed quantities per contract."""
    qty = int(float(order.get("qty") or 0))
    legs = order.get("legs") or [{"symbol": order.get("symbol"), "side": order.get("side"), "ratio_qty": 1}]
    return [
        CloseLeg(
            symbol=leg["symbol"],
            qty=(-1 if str(leg.get("side")).lower().endswith("sell") else 1) * qty * int(float(leg.get("ratio_qty") or 1)),
        )
        for leg in legs
    ]


async def arm_exits(store: TriggerStore, user_id: int, account: str, ticket: SpreadTicket, order: dict) -> dict:
    """The order's response with the trigger beside it. The order is out by
    now, so a failure here is told, not raised."""
    if not ticket.has_exits:
        return {"order": order}
    try:
        body = TriggerCreate(
            underlying=ticket.underlying,
            expiry=ticket.expiry,
            legs=held_legs(order),
            qty=int(float(order["qty"])),
            close_below=ticket.exit_below,
            close_above=ticket.exit_above,
        )
        filled = order_status(order) == FILLED
        trigger = await store.create(user_id, account, body, order_id=None if filled else str(order["id"]))
        return {"order": order, "trigger": trigger}
    except Exception:
        logger.exception("Arming the exits of order %s failed", order.get("id"))
        return {"order": order, "trigger": None, "exits_error": "The stop and target could not be armed; set them under Open spreads."}
