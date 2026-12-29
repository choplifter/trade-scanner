"""The trigger loop: watches the underlying's last price and, where a
trigger asks for it, the position's own premium (the mid of closing the
package) for every armed trigger and, when a bound is crossed, closes the
spread with a marketable limit order. Started in main.py's lifespan next
to the sim fill loop and shaped like it: one batched price fetch and one
batched option-snapshot fetch per tick, then each trigger.

Only during the regular session -- options do not trade outside it, so a
premarket print through a stop is noted by the next regular-hours tick,
not acted on at 07:00 against a market that is not open.
"""

import asyncio
import logging
from datetime import UTC, datetime, timedelta

from app.alpaca.client import AlpacaClients
from app.core.config import Settings
from app.options.chain_fetch import ChainCache, fetch_leg_quotes
from app.options.models import CloseLeg, CloseSpreadRequest, closing_legs
from app.options.prices import batch_last_prices
from app.options.pricing import net_price
from app.options.service import OptionsService
from app.options.trigger_store import TriggerStore
from app.services.market_clock import current_session
from app.trading.errors import TradingError
from app.trading.guards import LIVE_CONFIRMATION, assert_can_trade

logger = logging.getLogger(__name__)

# A trigger that keeps failing to get its closing order out (broker down,
# rejected price) is parked as failed after this many ticks, not retried
# every two seconds forever.
MAX_ATTEMPTS = 3

FILLED = "filled"
# How long an order just sent may be missing from the broker's listing.
UNKNOWN_ORDER_GRACE = timedelta(minutes=2)
_ENDED = {"canceled", "cancelled", "expired", "rejected"}


def order_status(order: dict) -> str:
    """Alpaca's enum or the book's word, as a plain lower-case word."""
    return str(order.get("status") or "").rsplit(".", 1)[-1].lower()


async def settle_waiting(service, store: TriggerStore, waiting: list[dict]) -> None:
    """Triggers placed with an opening order (app.options.ticket_exits): armed
    once it fills, for what it filled; dropped when it ended without a fill.
    `waiting` is one owner's on one account, `service` theirs."""
    if not waiting:
        return
    orders = {str(o.get("id")): o for o in await service.orders("all")}
    for trigger in waiting:
        order = orders.get(str(trigger.get("order_id")))
        if order is None:
            # Pushed out of the listing, or the book was reset. A stop is not
            # dropped on a guess: what is held decides.
            held = {leg.symbol for group in await service.spreads() for leg in group.legs}
            if all(leg["symbol"] in held for leg in trigger["legs"]):
                await store.activate(trigger["id"], int(trigger["qty"]), order_id=None)
            elif datetime.now(UTC) - datetime.fromisoformat(trigger["created_at"]) > UNKNOWN_ORDER_GRACE:
                await store.drop_waiting(trigger["id"], "its order is no longer known")
            continue
        status = order_status(order)
        filled = int(float(order.get("filled_qty") or 0))
        if status == FILLED or (filled > 0 and status in _ENDED):
            await store.activate(trigger["id"], filled or int(trigger["qty"]), order_id=None)
        elif filled > 0:
            # What is held needs its stop now; the rest of the order is
            # cancelled should it fire (check_one).
            await store.activate(trigger["id"], int(trigger["qty"]), order_id=trigger["order_id"])
        elif status in _ENDED:
            await store.drop_waiting(trigger["id"], f"its order was {status}")


def is_hit(trigger: dict, last: float | None, premium: float | None = None) -> str | None:
    """"below" / "above" (the underlying) / "premium_below" / "premium_above"
    / None. Inclusive on every bound: a stop at 740 fires on a 740.00
    print. A missing price only silences the bounds that need it."""
    if last is not None:
        below = trigger.get("close_below")
        above = trigger.get("close_above")
        if below is not None and last <= float(below):
            return "below"
        if above is not None and last >= float(above):
            return "above"
    if premium is not None:
        p_below = trigger.get("premium_below")
        p_above = trigger.get("premium_above")
        if p_below is not None and premium <= float(p_below):
            return "premium_below"
        if p_above is not None and premium >= float(p_above):
            return "premium_above"
    return None


def wants_premium(trigger: dict) -> bool:
    return trigger.get("premium_below") is not None or trigger.get("premium_above") is not None


def premium_of(trigger: dict, quotes: dict) -> float | None:
    """The position's mark per share: the mid of the closing package as a
    positive number, from the given contract quotes (see fetch_leg_quotes).
    None when any leg lacks a quote -- a package price with a hole in it
    is not a price to fire a stop on."""
    try:
        legs = closing_legs([CloseLeg(symbol=leg["symbol"], qty=leg["qty"]) for leg in trigger.get("legs") or []])
    except Exception:
        return None
    if not legs:
        return None
    for leg in legs:
        quote = quotes.get(leg.symbol)
        if quote is not None:
            leg.bid, leg.ask, leg.mid = quote.bid, quote.ask, quote.mid
    signed = net_price(legs, "mid")
    return None if signed is None else abs(signed)


async def check_one(
    service: OptionsService,
    store: TriggerStore,
    settings: Settings,
    trigger: dict,
    last: float | None,
    premium: float | None = None,
    *,
    live_available: bool | None = None,
) -> None:
    if last is None and premium is None:
        return
    hit = is_hit(trigger, last, premium)
    if hit is None:
        return
    on_premium = hit.startswith("premium")
    fired_value = premium if on_premium else last
    assert fired_value is not None
    trigger_id = trigger["id"]
    account = trigger.get("account", "paper")

    # The gate, with the confirmation the user gave when arming: a live
    # trigger was confirmed then, it is not asked to type LIVE again at
    # 14:32 on a stop. A refusal (switch turned off since) is final. The
    # simulated book has no gate: nothing it closes reaches a broker.
    if account != "sim":
        try:
            assert_can_trade(settings, account, LIVE_CONFIRMATION, live_available=live_available)
        except TradingError as exc:
            await store.mark_failed(trigger_id, f"refused: {exc.message}", MAX_ATTEMPTS, final=True)
            logger.warning("Trigger %s refused: %s", trigger_id, exc.message)
            return

    attempts = int(trigger.get("attempts") or 0) + 1
    if trigger.get("order_id"):
        # Partly filled when it was armed: what is still resting must not
        # open more behind the stop.
        try:
            await service.cancel(trigger["order_id"])
        except Exception:
            logger.info("Trigger %s: its opening order was no longer resting", trigger_id)
    try:
        held = {leg.symbol: leg.qty for group in await service.spreads() for leg in group.legs}
        wanted = trigger.get("legs") or []
        legs = [CloseLeg(symbol=leg["symbol"], qty=held[leg["symbol"]]) for leg in wanted if leg["symbol"] in held]
        if len(legs) != len(wanted) or not legs:
            await store.mark_orphaned(trigger_id, "the spread is no longer held (closed elsewhere or expired)")
            logger.info("Trigger %s orphaned: legs no longer held", trigger_id)
            return
        qty = min(int(trigger["qty"]), min(abs(leg.qty) for leg in legs))
        order = await service.close_spread(
            CloseSpreadRequest(legs=legs, qty=qty), confirm=LIVE_CONFIRMATION, marketable=True
        )
        await store.mark_fired(
            trigger_id, fired_value, (order or {}).get("id"), on="premium" if on_premium else "underlying"
        )
        logger.info(
            "Trigger %s fired (%s at %.2f): closing %d x %s on %s, order %s",
            trigger_id, hit, fired_value, qty, trigger.get("underlying"), account, (order or {}).get("id"),
        )
    except Exception as exc:
        final = attempts >= MAX_ATTEMPTS
        await store.mark_failed(trigger_id, str(exc), attempts, final=final)
        logger.exception("Trigger %s attempt %d failed%s", trigger_id, attempts, " (final)" if final else "")


async def _service_for(
    clients: AlpacaClients, settings: Settings, engine, chain_cache: ChainCache, resolver, user: dict | None, account: str
) -> OptionsService | None:
    """The options service that closes this trigger owner's spreads on
    `account`: their own broker (app.broker.resolver), the operator's from
    .env for the admin, None when they have none -- a trigger cannot fire
    against an account its owner cannot reach."""
    if resolver is None:
        if account == "live" and not settings.has_live_credentials:
            return None
        return OptionsService(clients, settings, engine=engine, chain_cache=chain_cache, account=account)
    if user is None:
        # The owner no longer exists: nothing to close on anyone's behalf.
        return None
    broker = await resolver.client(user, account)
    if broker is None:
        return None
    availability = await resolver.availability(user)
    return OptionsService(
        clients, settings, engine=engine, chain_cache=chain_cache, account=account,
        broker=broker, live_available=availability["live"],
    )


async def run_options_trigger_loop(
    clients: AlpacaClients,
    settings: Settings,
    store: TriggerStore,
    chain_cache: ChainCache,
    engine,
    *,
    resolver=None,
    user_store=None,
) -> None:
    while True:
        try:
            if settings.has_credentials:
                # The simulated book's triggers are checked by its own loops
                # (app.trading.sim.loop, app.replay.loop) against its own
                # prices -- never against Alpaca's positions here.
                triggers = [t for t in await store.all_active() if t.get("account") != "sim"]
                waiting = [t for t in await store.all_waiting() if t.get("account") != "sim"]
                if (triggers or waiting) and current_session() == "regular":
                    prices = (
                        await batch_last_prices(clients, engine, sorted({t["underlying"] for t in triggers}))
                        if triggers
                        else {}
                    )
                    # One snapshot call for every contract a premium trigger
                    # watches; a failed fetch silences the premium bounds
                    # for this tick, the underlying bounds still work.
                    quotes: dict = {}
                    symbols = sorted(
                        {leg["symbol"] for t in triggers if wants_premium(t) for leg in t.get("legs") or []}
                    )
                    if symbols:
                        try:
                            quotes = await fetch_leg_quotes(clients, symbols)
                        except Exception:
                            logger.exception("Premium trigger quote fetch failed")
                    # One service per (owner, account): each trigger closes on
                    # its owner's broker, never on someone else's.
                    users: dict[int, dict] = {}
                    if user_store is not None:
                        users = {int(u["id"]): u for u in await user_store.list_users()}
                    services: dict[tuple[int, str], OptionsService | None] = {}

                    async def service_of(trigger: dict) -> OptionsService | None:
                        key = (int(trigger.get("user_id") or 0), trigger.get("account", "paper"))
                        if key not in services:
                            services[key] = await _service_for(
                                clients, settings, engine, chain_cache, resolver, users.get(key[0]), key[1]
                            )
                        return services[key]

                    # Their fills first; what they arm is watched next tick.
                    by_owner: dict[tuple[int, str], list[dict]] = {}
                    for trigger in waiting:
                        by_owner.setdefault((int(trigger["user_id"]), trigger["account"]), []).append(trigger)
                    for theirs in by_owner.values():
                        try:
                            owner_service = await service_of(theirs[0])
                            if owner_service is not None:
                                await settle_waiting(owner_service, store, theirs)
                        except Exception:
                            logger.exception("Checking the opening orders of waiting triggers failed")
                    for trigger in triggers:
                        account = trigger.get("account", "paper")
                        service = await service_of(trigger)
                        if service is None:
                            await store.mark_failed(
                                trigger["id"], f"no {account} broker account connected", MAX_ATTEMPTS, final=True
                            )
                            continue
                        premium = premium_of(trigger, quotes) if wants_premium(trigger) and quotes else None
                        await check_one(
                            service, store, settings, trigger, prices.get(trigger["underlying"]), premium,
                            live_available=getattr(service, "_live_available", None),
                        )
        except Exception:
            logger.exception("Options trigger loop tick failed")
        await asyncio.sleep(settings.trading_options_trigger_check_interval)
