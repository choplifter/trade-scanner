"""Options spreads: chain, preview, submit, open spreads, close, and the
underlying-price triggers. Mounted twice like the equity trading router --
/api/trading/options for the paper account and /api/trading/live/options
for the real one (see app/main.py and app.routers.trading.mark_live_account).

Same error convention as app.routers.trading: a TradingError is a 422 with
{code, message, field}; anything else is a 502.
"""

import asyncio
import logging
from datetime import date, datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field

from app.ai.options_suggest import suggest_options_ideas
from app.options.ticket_exits import arm_exits, check_exits, refuse_crossed
from app.options.optimize import OptimizeRequest, compare_horizons, optimize_structures
from app.auth.dependency import get_current_user
from app.options.models import CloseSpreadRequest, PayoffRequest, RollRequest, SpreadTicket, TriggerCreate, TriggerMove
from app.options.screen_progress import ScreenProgress
from app.options.screener import ScreenRequest, screen_underlyings
from app.options.position_risk import spread_risks
from app.options.service import OptionsService, market_order_refusal
from app.routers.trading import _account, _confirm
from app.services.market_clock import ET
from app.trading.errors import BrokerNotConnected, TradingError
from app.trading.guards import can_submit, limits_for

logger = logging.getLogger(__name__)

router = APIRouter(tags=["trading-options"])


async def _service(request: Request, user: dict = Depends(get_current_user)) -> OptionsService:
    """The options service on this user's broker account -- same
    resolution as routers/trading.py's _service."""
    settings = request.app.state.settings
    if not settings.has_credentials:
        raise HTTPException(status_code=503, detail="Alpaca credentials not configured")
    account = _account(request)
    resolver = getattr(request.app.state, "broker_resolver", None)
    broker = None
    live_available: bool | None = None
    if resolver is not None:
        creds = await resolver.credentials(user, account)
        if creds is None:
            raise HTTPException(
                status_code=503,
                detail=BrokerNotConnected(
                    f"No Alpaca {account} account connected for {user['username']} -- "
                    "enter your API keys in Settings → Broker.",
                    field="account",
                ).to_detail(),
            )
        broker = await resolver.client(user, account)
        live_available = (await resolver.availability(user))["live"]
    elif account == "live" and not settings.has_live_credentials:
        raise HTTPException(status_code=503, detail="Live account not configured")
    service = OptionsService(
        request.app.state.alpaca_clients,
        settings,
        engine=getattr(request.app.state, "scanner_engine", None),
        chain_cache=getattr(request.app.state, "options_chain_cache", None),
        account=account,
        broker=broker,
        live_available=live_available,
    )
    service.dividends = getattr(request.app.state, "dividend_calendar", None)
    service.predictions = getattr(request.app.state, "prediction_store", None)
    return service


def _limits(request: Request) -> dict:
    settings = request.app.state.settings
    limits = limits_for(settings, _account(request))
    return {
        "account": limits.account,
        "max_contracts": limits.max_option_contracts,
        "max_order_notional": limits.max_order_notional,
    }


@router.get("/account")
async def options_account(request: Request, service: OptionsService = Depends(_service)) -> dict:
    settings = request.app.state.settings
    try:
        account = await service.account()
    except HTTPException:
        raise
    except Exception:
        logger.exception("Options account fetch failed")
        raise HTTPException(status_code=502, detail="Failed to reach the trading API")
    return {
        **account,
        "can_submit": can_submit(settings, _account(request), live_available=getattr(service, "_live_available", None)),
        "feed": settings.alpaca_options_feed,
        "limits": _limits(request),
    }


@router.get("/expiries/{underlying}")
async def expiries(
    underlying: str,
    request: Request,
    far_from: int | None = None,
    far_to: int | None = None,
    board: bool = False,
    service: OptionsService = Depends(_service),
) -> dict:
    """The expiry strip; `board=true` appends every listed expiry beyond it
    (the axis), `far_from`/`far_to` (days out) the expiries in that window."""
    try:
        far = (far_from, far_to) if far_from is not None and far_to is not None else None
        return await service.expiries(underlying.upper(), far=far, board=board)
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    except HTTPException:
        raise
    except Exception:
        logger.exception("Option expiries failed for %s", underlying)
        raise HTTPException(status_code=502, detail="Failed to load option expiries")


@router.get("/contract/{symbol}")
async def contract_quote(symbol: str, request: Request, service: OptionsService = Depends(_service)) -> dict:
    """One contract's live snapshot -- bid/ask/mid, greeks, IV -- for the
    premium chart's theta projection and expected-move band."""
    from app.options.chain_fetch import fetch_leg_quotes
    from app.options.occ import try_parse_occ

    symbol = symbol.upper()
    if try_parse_occ(symbol) is None:
        raise HTTPException(status_code=422, detail=f"Not an option contract symbol: {symbol}")
    try:
        quotes = await fetch_leg_quotes(request.app.state.alpaca_clients, [symbol])
    except Exception:
        logger.exception("Contract snapshot failed for %s", symbol)
        raise HTTPException(status_code=502, detail="Failed to load the contract snapshot")
    quote = quotes.get(symbol)
    if quote is None:
        raise HTTPException(status_code=404, detail=f"No snapshot for {symbol}")
    return quote.to_dict()


@router.get("/chain/{underlying}")
async def chain(
    underlying: str,
    request: Request, service: OptionsService = Depends(_service),
    expiry: date = Query(..., description="Expiration date, YYYY-MM-DD"),
    width: float | None = Query(
        None,
        gt=0,
        le=1,
        description="Strike band as a fraction of spot either side (default 0.10). "
        "Widen it to reach the wings of a condor; every poll pays for what is asked.",
    ),
) -> dict:
    try:
        return (await service.chain(underlying.upper(), expiry, width)).to_dict()
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    except HTTPException:
        raise
    except Exception:
        logger.exception("Option chain failed for %s %s", underlying, expiry)
        raise HTTPException(status_code=502, detail="Failed to load the option chain")


@router.post("/preview")
async def preview_spread(ticket: SpreadTicket, request: Request, service: OptionsService = Depends(_service)) -> dict:
    settings = request.app.state.settings
    try:
        resolved = await service.preview(ticket)
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    except HTTPException:
        raise
    except Exception:
        logger.exception("Spread preview failed for %s", ticket.underlying)
        raise HTTPException(status_code=502, detail="Failed to price the spread")
    return {
        "spread": resolved.model_dump(mode="json"),
        # A market order outside the regular session would only come back
        # from Alpaca refused; the reason is the first preview warning.
        "can_submit": can_submit(settings, _account(request), live_available=getattr(service, "_live_available", None))
        and market_order_refusal(ticket.order_type, _account(request)) is None,
        "limits": _limits(request),
    }


@router.post("/orders")
async def submit_spread(
    ticket: SpreadTicket,
    request: Request,
    service: OptionsService = Depends(_service),
    user: dict = Depends(get_current_user),
) -> dict:
    try:
        await check_exits(service, ticket, _account(request))
        order = await service.submit(ticket, confirm=_confirm(request))
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    except HTTPException:
        raise
    except Exception:
        logger.exception("Spread submission failed for %s", ticket.underlying)
        raise HTTPException(status_code=502, detail="Failed to submit the spread")
    return await arm_exits(getattr(request.app.state, "options_trigger_store", None), user["id"], _account(request), ticket, order)


@router.get("/orders")
async def list_orders(request: Request, status: str = "open", service: OptionsService = Depends(_service)) -> dict:
    """The account's option orders -- resting ("open") by default, so the
    Open spreads tab can show a package the market has not filled yet, the
    way the simulated book's Working packages does. "closed" / "all" for
    history. Equity orders are the trading widget's business."""
    try:
        orders = await service.orders(status)
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    except HTTPException:
        raise
    except Exception:
        logger.exception("Option orders fetch failed")
        raise HTTPException(status_code=502, detail="Failed to reach the trading API")
    return {"orders": orders, "status": status}


@router.delete("/orders/{order_id}")
async def cancel_order(order_id: str, request: Request, service: OptionsService = Depends(_service)) -> dict:
    """Cancel one resting option order (an MLEG parent cancels its legs).
    Same guard as every write: live needs the typed confirmation."""
    try:
        await service.cancel(order_id, confirm=_confirm(request))
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    except HTTPException:
        raise
    except Exception:
        logger.exception("Option order cancel failed for %s", order_id)
        raise HTTPException(status_code=502, detail="Failed to cancel the order")
    return {"cancelled": order_id}


@router.get("/spreads")
async def spreads(request: Request, service: OptionsService = Depends(_service), user: dict = Depends(get_current_user)) -> dict:
    store = getattr(request.app.state, "options_trigger_store", None)
    try:
        groups = await service.spreads()
        triggers = await store.list_for_user(user["id"], _account(request)) if store is not None else []
    except HTTPException:
        raise
    except Exception:
        logger.exception("Open spreads fetch failed")
        raise HTTPException(status_code=502, detail="Failed to reach the trading API")
    risks, totals = await spread_risks(service.source, groups, service.dividends, getattr(service, "_clients", None))
    return {
        "spreads": [{**g.to_dict(), **risks.get(g.id, {"greeks": None, "warnings": [], "collateral": 0.0})} for g in groups],
        "triggers": triggers,
        "totals": totals,
    }


@router.post("/spreads/close/preview")
async def preview_close(body: CloseSpreadRequest, request: Request, service: OptionsService = Depends(_service)) -> dict:
    try:
        return await service.preview_close(body)
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    except HTTPException:
        raise
    except Exception:
        logger.exception("Close preview failed")
        raise HTTPException(status_code=502, detail="Failed to price the close")


@router.post("/spreads/payoff")
async def spread_payoff(body: PayoffRequest, request: Request, service: OptionsService = Depends(_service)) -> dict:
    """The risk chart of a held position (see app.options.payoff)."""
    try:
        return (await service.payoff_for_held(body)).model_dump(mode="json")
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    except HTTPException:
        raise
    except Exception:
        logger.exception("Payoff failed")
        raise HTTPException(status_code=502, detail="Failed to build the risk chart")


@router.post("/spreads/close")
async def close_spread(body: CloseSpreadRequest, request: Request, service: OptionsService = Depends(_service)) -> dict:
    try:
        order = await service.close_spread(body, confirm=_confirm(request))
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    except HTTPException:
        raise
    except Exception:
        logger.exception("Spread close failed")
        raise HTTPException(status_code=502, detail="Failed to submit the closing order")
    return {"order": order}


@router.post("/spreads/roll/preview")
async def preview_roll(body: RollRequest, request: Request, service: OptionsService = Depends(_service)) -> dict:
    """Both halves of a roll priced together and the net per package -- see
    OptionsService.preview_roll."""
    try:
        return await service.preview_roll(body)
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    except HTTPException:
        raise
    except Exception:
        logger.exception("Roll preview failed")
        raise HTTPException(status_code=502, detail="Failed to price the roll")


@router.post("/spreads/roll")
async def roll_spread(body: RollRequest, request: Request, service: OptionsService = Depends(_service)) -> dict:
    """At Alpaca two orders in sequence, the close then the open; the
    response carries both and the open's error when it was refused."""
    try:
        return await service.roll(body, confirm=_confirm(request))
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    except HTTPException:
        raise
    except Exception:
        logger.exception("Roll failed")
        raise HTTPException(status_code=502, detail="Failed to submit the roll")


# --- underlying-price triggers --------------------------------------------------


def _trigger_store(request: Request):
    store = getattr(request.app.state, "options_trigger_store", None)
    if store is None:
        raise HTTPException(status_code=503, detail="Trigger store not initialised")
    return store


@router.get("/triggers")
async def list_triggers(request: Request, user: dict = Depends(get_current_user)) -> dict:
    return {"triggers": await _trigger_store(request).list_for_user(user["id"], _account(request))}


@router.post("/triggers")
async def create_trigger(body: TriggerCreate, request: Request, service: OptionsService = Depends(_service), user: dict = Depends(get_current_user)) -> dict:
    """Arm a stop and/or target on the underlying's price and/or on the
    position's own premium (the mark of the closing package). Arming a live
    trigger is itself a real-money decision, so it asks for the typed
    confirmation; the loop that later fires it does not ask again."""
    from app.trading.guards import assert_can_trade

    settings = request.app.state.settings
    account = _account(request)
    try:
        assert_can_trade(settings, account, _confirm(request), live_available=getattr(service, "_live_available", None))
        spot = await service.spot(body.underlying.upper())
        if spot is not None:
            if body.close_below is not None and body.close_below >= spot:
                raise TradingError(
                    f"close_below {body.close_below:g} is not below the current price {spot:.2f}",
                    field="close_below",
                )
            if body.close_above is not None and body.close_above <= spot:
                raise TradingError(
                    f"close_above {body.close_above:g} is not above the current price {spot:.2f}",
                    field="close_above",
                )
        trigger = await _trigger_store(request).create(user["id"], account, body)
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    except HTTPException:
        raise
    except Exception:
        logger.exception("Trigger create failed")
        raise HTTPException(status_code=502, detail="Failed to arm the trigger")
    return {"trigger": trigger}


@router.patch("/triggers/{trigger_id}")
async def move_trigger(trigger_id: str, body: TriggerMove, request: Request, service: OptionsService = Depends(_service), user: dict = Depends(get_current_user)) -> dict:
    """Move a trigger's bounds (dragged on a chart)."""
    try:
        # Same gate as arming: on the real account it takes the typed word.
        from app.trading.guards import assert_can_trade

        assert_can_trade(
            request.app.state.settings,
            _account(request),
            _confirm(request),
            live_available=getattr(service, "_live_available", None),
        )
        if body.close_below is not None or body.close_above is not None:
            moved = await _trigger_store(request).get(user["id"], _account(request), trigger_id)
            spot = await service.spot(moved["underlying"]) if moved else None
            if spot is not None:
                refuse_crossed(body.close_below, body.close_above, spot)
        trigger = await _trigger_store(request).move(user["id"], _account(request), trigger_id, body)
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    if trigger is None:
        raise HTTPException(status_code=404, detail="No such trigger")
    return {"trigger": trigger}


@router.delete("/triggers/{trigger_id}")
async def cancel_trigger(trigger_id: str, request: Request, user: dict = Depends(get_current_user)) -> dict:
    if not await _trigger_store(request).cancel(user["id"], trigger_id):
        raise HTTPException(status_code=404, detail="No such trigger")
    return {"cancelled": trigger_id}


@router.post("/optimize")
async def optimize(body: OptimizeRequest, request: Request, service: OptionsService = Depends(_service)) -> dict:
    """Structures for a price target on a horizon date, enumerated from the
    listed chain, priced through the ticket's own path and ranked by return
    on risk -- see app.options.optimize. No model involved, so no Anthropic
    key needed; otherwise wired like /idea: this user's account, the shared
    chain cache, TradingError -> 422.

    Read-only: every result carries a ready-made ticket the user still
    submits by hand.
    """
    try:
        return await optimize_structures(
            service, body.underlying, body, earnings_calendar=getattr(request.app.state, "earnings_calendar", None)
        )
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    except Exception:
        logger.exception("Options optimizer failed for %s", body.underlying)
        raise HTTPException(status_code=502, detail="Failed to optimize structures")


@router.post("/optimize/horizons")
async def optimize_horizons(body: OptimizeRequest, request: Request, service: OptionsService = Depends(_service)) -> dict:
    """The same optimizer run across several horizons, so a view can be
    compared by holding period rather than re-run by hand -- see
    app.options.optimize.compare_horizons. The target should travel as
    implied moves (`target_moves`); a fixed price would hand the longest
    horizon the win for having the most time to reach it.

    Several runs, each fetching chains and previewing its finalists: this
    answers in tens of seconds, not the couple a single run takes.
    """
    try:
        return await compare_horizons(
            service, body.underlying, body, earnings_calendar=getattr(request.app.state, "earnings_calendar", None)
        )
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    except Exception:
        logger.exception("Options horizon comparison failed for %s", body.underlying)
        raise HTTPException(status_code=502, detail="Failed to compare horizons")


@router.get("/events/{underlying}")
async def option_events(
    underlying: str,
    request: Request,
    atm_iv: float | None = Query(default=None, gt=0, lt=10),
    dte: int | None = Query(default=None, ge=0, le=1000),
    user: dict = Depends(get_current_user),
) -> dict:
    """What is scheduled inside this symbol's option expiries -- the next
    earnings report with the stock's moves over its past ones, the tracked
    macro releases -- and where the chain's at-the-money IV (`atm_iv`, as
    the frontend sees it) sits in its recorded history. See
    app.options.events. Needs no broker account: nothing here is priced."""
    from app.options.events import gather_events

    settings = getattr(request.app.state, "settings", None)
    clients = getattr(request.app.state, "alpaca_clients", None)
    # Market data only -- the operator's client and the shared chain cache,
    # no broker -- for the reference expiry read when the chain on screen
    # is too near to judge by.
    market = (
        OptionsService(
            clients,
            settings,
            engine=getattr(request.app.state, "scanner_engine", None),
            chain_cache=getattr(request.app.state, "options_chain_cache", None),
        )
        if clients is not None and settings is not None and settings.has_credentials
        else None
    )
    return await gather_events(
        underlying.upper(),
        earnings_calendar=getattr(request.app.state, "earnings_calendar", None),
        macro_calendar=getattr(request.app.state, "macro_calendar", None),
        iv_store=getattr(request.app.state, "iv_history_store", None),
        clients=clients,
        service=market,
        atm_iv=atm_iv,
        dte=dte,
    )


@router.get("/delta-levels/{underlying}")
async def delta_levels(
    underlying: str,
    request: Request,
    delta: float = Query(default=0.16, ge=0.05, le=0.45),
    user: dict = Depends(get_current_user),
) -> dict:
    """The put and call strike nearest `delta` on the 30-60 day expiry,
    for the chart's delta lines -- see app.options.delta_levels. Market
    data only, like /events: no broker account needed."""
    from app.options.delta_levels import delta_levels as read_levels

    settings = getattr(request.app.state, "settings", None)
    clients = getattr(request.app.state, "alpaca_clients", None)
    if clients is None or settings is None or not settings.has_credentials:
        raise HTTPException(status_code=503, detail="Alpaca credentials not configured")
    market = OptionsService(
        clients,
        settings,
        engine=getattr(request.app.state, "scanner_engine", None),
        chain_cache=getattr(request.app.state, "options_chain_cache", None),
    )
    today = datetime.now(timezone.utc).astimezone(ET).date()
    try:
        levels = await read_levels(market, underlying.upper(), today, delta)
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    except Exception:
        logger.exception("Delta levels failed for %s", underlying)
        raise HTTPException(status_code=502, detail="Failed to load the delta levels")
    if levels is None:
        raise HTTPException(status_code=404, detail=f"No {underlying.upper()} expiry 30-60 days out")
    return levels


async def _track_record_body(request: Request) -> dict:
    from app.options.track_record import forward_items, historical_report, report, resolve_due

    state = request.app.state
    store = getattr(state, "prediction_store", None)
    clients = getattr(state, "alpaca_clients", None)
    settings = getattr(state, "settings", None)
    forward: dict = {"available": False}
    if store is not None:
        try:
            await resolve_due(store, clients)
            rows = await store.all()
        except Exception:
            logger.exception("Track record: forward read failed")
            rows = []
        items = forward_items(rows)
        forward = {
            "available": True,
            "recorded": len(rows),
            "open": sum(1 for r in rows if r["status"] == "open"),
            "resolved": len(items),
            "unresolvable": sum(1 for r in rows if r["status"] == "unresolvable"),
            "next_expiry": min((r["expiry"] for r in rows if r["status"] == "open"), default=None),
            "first_recorded": min((r["recorded_on"] for r in rows), default=None),
            "by_source": {
                source: report([i for i in items if i["source"] == source]) for source in ("screen", "ticket")
            },
            **report(items),
            "recent": [
                {
                    k: r[k]
                    for k in (
                        "source", "account", "strategy", "underlying", "expiry", "price", "chance",
                        "status", "settle", "pnl", "won", "recorded_on",
                    )
                }
                for r in rows[:30]
            ],
        }
    db_path = settings.scanner_history_db_path if settings is not None else None
    try:
        historical = await historical_report(db_path, clients) if db_path else {"available": False}
    except Exception:
        logger.exception("Track record: historical reconstruction failed")
        historical = {"available": False, "reason": "the reconstruction failed; see the log"}
    return {"forward": forward, "historical": historical}


@router.get("/track-record")
async def track_record(request: Request, user: dict = Depends(get_current_user)) -> dict:
    """Whether the predictions came true -- app.options.track_record. The
    forward record (Screener rows and sent tickets, settled after expiry;
    due ones are settled on the way in) and the historical reconstruction
    from the stored IV, computed once a day. Market data only, like
    /events."""
    return await _track_record_body(request)


@router.post("/track-record/refresh")
async def track_record_refresh(request: Request, user: dict = Depends(get_current_user)) -> dict:
    """The same, with the historical reconstruction recomputed now."""
    from app.options import track_record as tr

    tr._HIST_CACHE.clear()
    return await _track_record_body(request)


@router.get("/screen/latest")
async def latest_screen(request: Request, strategy: str = "credit_spread") -> dict:
    """The stored background run for one strategy, or `{"screen": null}`
    when none has been written yet (a fresh install, or before the first
    pass of the session). Carries `stored_at`, so a table from Friday can
    say so instead of looking live."""
    store = getattr(request.app.state, "screen_store", None)
    if store is None:
        return {"strategy": strategy, "screen": None, "stored": []}
    return {
        "strategy": strategy,
        "screen": await store.latest(strategy),
        "stored": await store.strategies(),
    }


def _barchart_dir():
    """Where Barchart's downloads land: BARCHART_IMPORT_DIR, else ~/Downloads."""
    import os
    from pathlib import Path

    return Path(os.environ.get("BARCHART_IMPORT_DIR") or (Path.home() / "Downloads"))


@router.get("/barchart-screens")
async def barchart_screens(user: dict = Depends(get_current_user)) -> dict:
    """Barchart option-screener exports waiting in the import folder, newest
    first (app.options.barchart_screener)."""
    from app.options.barchart_screener import list_exports

    directory = _barchart_dir()
    return {"directory": str(directory), "files": list_exports(directory)}


class BarchartImportBody(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    # Rows checked against our own chains; the rest are returned as read.
    limit: int = Field(default=40, ge=1, le=1000)
    # Distinct (symbol, expiry) chains fetched for them at most.
    max_chains: int = Field(default=40, ge=1, le=100)
    # Rows returned at most -- an export can run to thousands.
    max_rows: int = Field(default=300, ge=1, le=5000)


@router.post("/barchart-screens/import")
async def import_barchart_screen(body: BarchartImportBody, request: Request, service: OptionsService = Depends(_service)) -> dict:
    """Read one export and set its first rows beside our numbers: the loss
    probability under the chain's smile and under the plain lognormal
    Barchart assumes, our expected value, earnings inside the life, our IV
    rank. Only a file named like a screener export, in the import folder."""
    from datetime import datetime

    from app.options.barchart_screener import enrich, export_date, is_screener_export, parse
    from app.services.market_clock import ET

    if "/" in body.name or "\\" in body.name or not is_screener_export(body.name):
        raise HTTPException(status_code=422, detail="Not a Barchart screener export name")
    path = _barchart_dir() / body.name
    if not path.is_file():
        raise HTTPException(status_code=404, detail=f"{body.name} is not in the import folder")
    text = path.read_text(encoding="utf-8-sig", errors="replace")
    rows, problems = parse(text)
    as_of = export_date(text)
    if not rows:
        raise HTTPException(status_code=422, detail="; ".join(problems) or "No rows in the file")
    today = datetime.now(ET).date()
    checked = await enrich(
        rows, service, today=today, limit=body.limit, max_chains=body.max_chains,
        clients=getattr(request.app.state, "alpaca_clients", None),
        iv_store=getattr(request.app.state, "iv_history_store", None),
        earnings_calendar=getattr(request.app.state, "earnings_calendar", None),
    )
    rest = [r.to_dict() for r in rows[len(checked): body.max_rows]]
    return {
        "file": body.name,
        "as_of": as_of.isoformat() if as_of else None,
        "today": today.isoformat(),
        "stale": as_of is not None and as_of < today,
        "rows_total": len(rows),
        "checked": len(checked),
        "rows": checked + rest,
        "problems": problems[:20],
    }


_SCREEN_PROGRESS = ScreenProgress()


@router.get("/screen/progress/{progress_id}")
async def screen_progress(progress_id: str) -> dict:
    """How far the screen started with this `progress_id` has got -- polled
    by the tab while the POST below runs."""
    found = _SCREEN_PROGRESS.get(progress_id) if ScreenProgress.valid(progress_id) else None
    if found is None:
        raise HTTPException(status_code=404, detail="No screen running under that id")
    return found


@router.post("/screen/cancel/{progress_id}")
async def screen_cancel(progress_id: str) -> dict:
    """Interrupt the screen started with this `progress_id`: its task is
    cancelled, chain fetches and all, and its POST answers 409."""
    if not (ScreenProgress.valid(progress_id) and _SCREEN_PROGRESS.interrupt(progress_id)):
        raise HTTPException(status_code=404, detail="No screen running under that id")
    return {"interrupted": progress_id}


@router.post("/screen")
async def screen(
    body: ScreenRequest,
    request: Request,
    service: OptionsService = Depends(_service),
    progress_id: str | None = Query(default=None, max_length=64),
) -> dict:
    """Which of these underlyings suit the strategy -- one chain fetch per
    symbol, so the caller sends a list it has already narrowed (the
    watchlist, the scanner's movers), not a universe. Read-only: nothing is
    priced into a ticket and nothing is ordered.

    With `progress_id` (a UUID the page picks), how far it has got can be
    read from GET /screen/progress/{progress_id} while it runs."""
    tracked = ScreenProgress.valid(progress_id)
    if tracked:
        _SCREEN_PROGRESS.start(progress_id)
    try:
        # A task of its own, so POST /screen/cancel/{id} can cancel it.
        task = asyncio.create_task(screen_underlyings(
            service,
            request.app.state.alpaca_clients,
            body,
            earnings_calendar=getattr(request.app.state, "earnings_calendar", None),
            iv_store=getattr(request.app.state, "iv_history_store", None),
            # Stage one reads the options pool -- the scanner's own is
            # tuned for cheap intraday movers and holds almost nothing an
            # option is written on (see app.alpaca.universe.Universes).
            universe=getattr(request.app.state, "options_universe", None)
            or getattr(request.app.state, "universe", None),
            progress=(lambda phase, done, total: _SCREEN_PROGRESS.update(progress_id, phase, done, total))
            if tracked
            else None,
        ))
        if tracked:
            _SCREEN_PROGRESS.attach(progress_id, task)
        try:
            result = await task
        except asyncio.CancelledError:
            # Interrupted by the reader: answered, not re-raised. Any other
            # cancellation (the client went away, shutdown) carries on up.
            if tracked and task.cancelled() and _SCREEN_PROGRESS.interrupted(progress_id):
                raise HTTPException(status_code=409, detail="Scan interrupted") from None
            raise
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    except HTTPException:
        raise
    except Exception:
        logger.exception("Options screen failed for %d symbols", len(body.symbols or []))
        raise HTTPException(status_code=502, detail="Failed to screen these underlyings")
    finally:
        if tracked:
            _SCREEN_PROGRESS.finish(progress_id)
    # Each valued row, kept to be settled after its expiry.
    from app.options.screen_job import record_screen

    await record_screen(getattr(request.app.state, "prediction_store", None), body.strategy, result.get("rows") or [])
    return result


class IdeaRequest(BaseModel):
    underlying: str = Field(min_length=1, max_length=12)


@router.post("/idea")
async def suggest_idea(
    body: IdeaRequest, request: Request, service: OptionsService = Depends(_service)
) -> dict:
    """Options structures for one underlying, proposed by Claude and priced
    here -- see app.ai.options_suggest for the four steps and why the
    pricing is not the model's.

    Lives on this router rather than its own so it inherits the account
    resolution `_service` already does (this user's broker keys, paper or
    live, the shared chain cache) and the same TradingError -> 422
    convention; a separate router would have to duplicate all of it.

    Read-only: nothing is ordered. The response carries a ready-made ticket
    per idea for the frontend to load, and the user still submits it by
    hand.
    """
    anthropic_client = getattr(request.app.state, "anthropic_client", None)
    if anthropic_client is None:
        raise HTTPException(status_code=503, detail="ANTHROPIC_API_KEY not configured")

    engine = getattr(request.app.state, "scanner_engine", None)
    try:
        return await suggest_options_ideas(
            anthropic_client,
            service,
            request.app.state.alpaca_clients,
            body.underlying,
            gex_cache=getattr(engine, "gex_cache", None),
            iv_store=getattr(request.app.state, "iv_history_store", None),
            earnings_calendar=getattr(request.app.state, "earnings_calendar", None),
        )
    except TradingError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from exc
    except Exception:
        logger.exception("Options idea generation failed for %s", body.underlying)
        raise HTTPException(status_code=502, detail="Failed to generate an options idea")
