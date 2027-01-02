"""History-replay session control -- a steppable clock layered on top of
Simulation Mode (see app.replay's module docstrings for the design).

Per-user, same reasoning as routers/trading_sim.py: every endpoint takes
`user: dict = Depends(get_current_user)` and scopes to that user's own
session. Unlike trading_sim.py this genuinely needs Alpaca credentials for
every endpoint that touches an engine (start/state) -- there is no
"degraded but working" mode without historical bars to replay.
"""

import asyncio
import logging
from bisect import bisect_right
from datetime import UTC, date, datetime, timedelta
from typing import Literal

import pandas as pd
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field

from app.auth.dependency import get_current_user
from app.indicators.context import build_context
from app.indicators.loader import run_indicators
from app.routers.symbols import market_context
from app.market_data.bars import (
    HISTORICAL_TIMEFRAMES,
    RTH_SESSION_TIMEFRAMES,
    extended_day_only,
    get_5m_bars_through,
    get_historical_bars,
    get_rth_session_bars,
)
from app.market_data.vwap import SessionVwapState
from app.options.occ import try_parse_occ
from app.market_data.macro_calendar import releases_at
from app.market_data.release_impact import release_impact
from app.replay.engine import load_replay_engine
from app.replay.loop import STEP_MINUTES, broadcast_views, moved, run_side_effects
from app.replay.options_engine import day_of
from app.scanners.noise_area_study import chart_view
from app.services.market_clock import ET
from app.trading.sim.options_service import replay_quote_source
from app.routers.symbols import _bar_to_dict

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/replay", tags=["replay"])

# How much extra calendar history to fetch beyond the requested range, so a
# session started mid-week still has a real previous close / 20-day volume
# baseline for its very first bar. Mirrors _WARMUP_CALENDAR_PADDING_DAYS's
# purpose but sized for the fetch call itself, not the trailing-average math.
_FETCH_PADDING_DAYS = 3

# Ceiling on a symbol list derived from ScannerHistoryStore.symbols_for_date
# -- a genuinely busy day can have appeared across gainers/losers/most_active
# for well over 50 distinct symbols, and a 5-minute-bar fetch cost scales
# roughly linearly with symbol count (see bar_cache.py's module docstring).
# Truncated to the symbols with the largest entry_pct_change magnitude on
# that day (the ones an actual trader would have most wanted to see), not an
# arbitrary DB-order slice.
_MAX_DERIVED_SYMBOLS = 40


def _lookback_days(start_date: date) -> int:
    today = datetime.now(UTC).date()
    return max((today - start_date).days + _FETCH_PADDING_DAYS, _FETCH_PADDING_DAYS)


class StartRequest(BaseModel):
    # Optional: omit (or send an empty list) to replay the real historical
    # "stocks in play" for start_date instead of a hand-picked list -- see
    # _derive_symbols below. Manually naming symbols still works, for
    # replaying a specific watchlist rather than whatever the scanner
    # actually flagged that day.
    symbols: list[str] = Field(default_factory=list, max_length=50)
    start_date: date
    speed: float = Field(default=1.0, gt=0, le=50)


class SeekRequest(BaseModel):
    as_of: datetime


class StepRequest(BaseModel):
    direction: Literal["forward", "backward"] = "forward"


class StepSizeRequest(BaseModel):
    minutes: int


class SpeedRequest(BaseModel):
    speed: float = Field(gt=0, le=50)


async def _after_move(request: Request, user_id: int, session: dict | None) -> None:
    """A manual clock move (seek/step) has the same consequences for the
    user's simulated books as a pacing tick -- see run_side_effects."""
    if session is None:
        return
    state = request.app.state
    engine = await state.replay_engines.for_session(state.alpaca_clients, session)
    if engine is None:
        return
    as_of = datetime.fromisoformat(session["as_of"])
    try:
        await broadcast_views(user_id, engine, as_of, state.connection_manager, state.settings)
        await run_side_effects(
            user_id,
            engine,
            as_of,
            state.sim_store,
            state.alpaca_clients,
            state.settings,
            getattr(state, "options_wiring", None),
        )
    except Exception:
        logger.exception("Replay side effects after a clock move failed for user %s", user_id)


def _session_or_404(session: dict | None) -> dict:
    if session is None:
        raise HTTPException(status_code=404, detail="No replay session -- call /api/replay/start first")
    return session


async def _engine(request: Request, session: dict):
    state = request.app.state
    return await state.replay_engines.for_session(state.alpaca_clients, session)


async def _state_payload(request: Request, session: dict) -> dict:
    engine = await _engine(request, session)
    settings = request.app.state.settings
    views = None
    if engine is not None:
        as_of = datetime.fromisoformat(session["as_of"])
        views = {
            name: [r.model_dump(mode="json") for r in rows]
            for name, rows in engine.snapshot_views(as_of, settings.scanner_min_dollar_volume).items()
        }
    return {
        "session": session,
        "range": {
            "start": engine.start.isoformat() if engine and engine.start else None,
            "end": engine.end.isoformat() if engine and engine.end else None,
        },
        "views": views,
    }


@router.post("/start")
async def start_replay(body: StartRequest, request: Request, user: dict = Depends(get_current_user)) -> dict:
    settings = request.app.state.settings
    if not settings.has_credentials:
        raise HTTPException(status_code=503, detail="Alpaca credentials are required to fetch historical bars")

    symbols = [s.strip().upper() for s in body.symbols if s.strip()]
    hand_picked = bool(symbols)
    if not symbols:
        # No explicit list -- replay the real "stocks in play" for this date,
        # as the live scanner actually recorded them (see
        # ScannerHistoryStore.symbols_for_date), not a hand-picked list.
        symbols = await request.app.state.scanner_history_store.symbols_for_date(
            body.start_date.isoformat(), limit=_MAX_DERIVED_SYMBOLS
        )
        if not symbols:
            raise HTTPException(
                status_code=422,
                detail=(
                    f"No recorded stocks-in-play for {body.start_date.isoformat()} -- "
                    "the scanner may not have been running that day, or it's a "
                    "non-trading day. Try another date, or enter symbols manually."
                ),
            )

    lookback_days = _lookback_days(body.start_date)
    try:
        engine = await load_replay_engine(request.app.state.alpaca_clients, symbols, lookback_days)
    except Exception:
        logger.exception("Replay bar fetch failed for user %s, symbols=%s", user["id"], symbols)
        raise HTTPException(status_code=502, detail="Failed to fetch historical bars") from None

    if not engine.timestamps:
        raise HTTPException(
            status_code=422,
            detail="No historical bars available for that symbol set / date range",
        )

    requested_start = datetime.combine(body.start_date, datetime.min.time(), tzinfo=UTC)
    as_of = engine.first_at_or_after(requested_start) or engine.start

    request.app.state.replay_engines.put(user["id"], engine)
    session = await request.app.state.replay_store.start(
        user["id"],
        symbols,
        body.start_date.isoformat(),
        (engine.end.date().isoformat() if engine.end else body.start_date.isoformat()),
        lookback_days,
        as_of.isoformat(),
        body.speed,
        hand_picked=hand_picked,
    )
    return await _state_payload(request, session)


@router.get("/state")
async def get_state(request: Request, user: dict = Depends(get_current_user)) -> dict:
    """The user's session, or `session: null` -- not a 404: most users
    are not replaying, and every page load asks, so "none" is a normal
    answer rather than an error the browser console flags."""
    session = await request.app.state.replay_store.get(user["id"])
    if session is None:
        return {"session": None, "range": {"start": None, "end": None}, "views": None}
    return await _state_payload(request, session)


@router.post("/play")
async def play_replay(request: Request, user: dict = Depends(get_current_user)) -> dict:
    _session_or_404(await request.app.state.replay_store.get(user["id"]))
    session = await request.app.state.replay_store.update(user["id"], playing=1)
    return await _state_payload(request, session)


@router.post("/pause")
async def pause_replay(request: Request, user: dict = Depends(get_current_user)) -> dict:
    _session_or_404(await request.app.state.replay_store.get(user["id"]))
    session = await request.app.state.replay_store.update(user["id"], playing=0)
    return await _state_payload(request, session)


@router.post("/seek")
async def seek_replay(body: SeekRequest, request: Request, user: dict = Depends(get_current_user)) -> dict:
    _session_or_404(await request.app.state.replay_store.get(user["id"]))
    as_of = body.as_of if body.as_of.tzinfo else body.as_of.replace(tzinfo=UTC)
    session = await request.app.state.replay_store.update(user["id"], as_of=as_of.isoformat())
    await _after_move(request, user["id"], session)
    return await _state_payload(request, session)


def _stepped_as_of(
    as_of: datetime,
    direction: Literal["forward", "backward"],
    start: datetime | None,
    end: datetime | None,
    minutes: int = 5,
) -> datetime:
    """One step forward or backward from `as_of`, clamped to
    [start, end] -- the fetched range's own bounds, past which there is
    nothing to show. `start`/`end` of None (engine not resident, e.g. right
    after a server restart -- see get_replay_bars) skips clamping on that
    side; a subsequent request rebuilds the engine and read paths reconcile
    normally, same graceful fallback used elsewhere in this router.
    """
    stepped = moved(as_of, minutes, 1 if direction == "forward" else -1)
    if start is not None and stepped < start:
        return start
    if end is not None and stepped > end:
        return end
    return stepped


@router.post("/step")
async def step_replay(body: StepRequest, request: Request, user: dict = Depends(get_current_user)) -> dict:
    """Move the replay clock by exactly one step -- the manual counterpart to
    one pacing-loop tick (see app.replay.loop.moved), for
    studying a session bar-by-bar instead of watching it auto-play.

    Always pauses (playing=0) in the same update as the new as_of: a step is
    a deliberate manual placement, and should not be immediately overwritten
    by the pacing loop on its next tick if the session happened to be
    playing when the user stepped.
    """
    session = _session_or_404(await request.app.state.replay_store.get(user["id"]))
    engine = await _engine(request, session)
    as_of = datetime.fromisoformat(session["as_of"])
    new_as_of = _stepped_as_of(
        as_of,
        body.direction,
        engine.start if engine else None,
        engine.end if engine else None,
        session["step_minutes"],
    )
    session = await request.app.state.replay_store.update(user["id"], as_of=new_as_of.isoformat(), playing=0)
    await _after_move(request, user["id"], session)
    return await _state_payload(request, session)


@router.patch("/speed")
async def set_speed(body: SpeedRequest, request: Request, user: dict = Depends(get_current_user)) -> dict:
    _session_or_404(await request.app.state.replay_store.get(user["id"]))
    session = await request.app.state.replay_store.update(user["id"], speed=body.speed)
    return await _state_payload(request, session)


@router.patch("/step-size")
async def set_step_size(body: StepSizeRequest, request: Request, user: dict = Depends(get_current_user)) -> dict:
    """How far a step or a tick moves the clock; the clock stays where it is."""
    if body.minutes not in STEP_MINUTES:
        raise HTTPException(status_code=422, detail=f"The step is one of {', '.join(map(str, STEP_MINUTES))} minutes")
    _session_or_404(await request.app.state.replay_store.get(user["id"]))
    session = await request.app.state.replay_store.update(user["id"], step_minutes=body.minutes)
    return await _state_payload(request, session)


@router.get("/bars/{symbol}")
async def get_replay_bars(
    symbol: str,
    request: Request,
    minutes: int = Query(default=5),
    user: dict = Depends(get_current_user),
) -> dict:
    """5-minute bars for `symbol` from the start of this session's fetched
    range through the current as_of -- what the replay chart draws (see
    ReplayEngine.bars_up_to) -- or, with `minutes=1`, the 1-minute bars of
    the last few days (minutes_up_to), for candles shorter than five. Clipped server-side rather than sending the
    whole fetched range and trusting the client to slice it, so a replay
    chart can never show a bar the clock hasn't reached yet, even
    transiently -- the entire point of "replay" is not seeing the future.

    A symbol outside the session's universe is fetched on first request
    (ReplayEngine.ensure_bars), so any symbol the user selects replays --
    the chart no longer depends on it having been named at /start.

    Empty rather than a 404/502 when the session's engine could not be
    loaded (see ReplayEngineCache.for_session) or the symbol has no bars in
    the range -- same "nothing to show yet, not an error" convention
    _state_payload's own `views: null` uses.
    """
    session = _session_or_404(await request.app.state.replay_store.get(user["id"]))
    engine = await _engine(request, session)
    if engine is None:
        return {"symbol": symbol.upper(), "bars": []}
    as_of = datetime.fromisoformat(session["as_of"])
    parsed = try_parse_occ(symbol.upper())
    if parsed is not None:
        # An option contract: its 1-minute premium bars for the replayed
        # day, clipped the same way (see app.replay.options_engine).
        option_engines = getattr(request.app.state, "replay_option_engines", None)
        if option_engines is None:
            return {"symbol": parsed.symbol, "bars": []}
        replay_quote_source(request.app.state.alpaca_clients, option_engines, user["id"], engine, as_of)
        option_engine = option_engines.get(user["id"])
        try:
            await option_engine.ensure_symbols([parsed.symbol], day_of(as_of))
        except Exception:
            logger.exception("Replay option bars failed for %s", parsed.symbol)
            return {"symbol": parsed.symbol, "bars": []}
        return {"symbol": parsed.symbol, "bars": [_bar_to_dict(b) for b in option_engine.bars_up_to(parsed.symbol, as_of)]}
    bars = await _replay_bars(request, engine, session, symbol.upper(), as_of, minutes)
    return {"symbol": symbol.upper(), "bars": [_bar_to_dict(b) for b in bars]}


async def _replay_bars(request: Request, engine, session: dict, symbol: str, as_of: datetime, minutes: int) -> list:
    """One reading for /bars and /indicators: the chart pairs their points
    by position."""
    if minutes not in (1, 5):
        raise HTTPException(status_code=422, detail="A replay has bars of 1 or 5 minutes")
    await _ensure_replay_bars(request, engine, session, symbol)
    clients = request.app.state.alpaca_clients
    if minutes == 1:
        try:
            await engine.ensure_minutes(clients, symbol, as_of)
        except Exception:
            logger.exception("Replay minute bars failed for %s", symbol)
            raise HTTPException(status_code=502, detail="Failed to fetch 1-minute bars") from None
        return engine.minutes_up_to(symbol, as_of)
    await engine.prepare_price(clients, symbol, as_of)
    return engine.bars_up_to(symbol, as_of)


async def _ensure_replay_bars(request: Request, engine, session: dict, symbol: str) -> None:
    """Pull a symbol the session did not include into the engine's bar set.
    A failed fetch is logged and leaves the symbol empty for this request
    -- the chart shows nothing rather than a 502, and the next tick tries
    again."""
    if engine.has_bars(symbol):
        return
    try:
        await engine.ensure_bars(request.app.state.alpaca_clients, [symbol], int(session["lookback_days"]))
    except Exception:
        logger.exception("Replay bars fetch failed for %s outside the session", symbol)


async def _no_bars() -> list:
    return []


def _clip_to_as_of(bars: list, as_of: datetime) -> list:
    """`bars` (chronological, like every Alpaca bar list here) truncated to
    what was already knowable at `as_of` -- the same bisect_right approach
    ReplayEngine.bars_up_to uses for its own 5-minute bars, applied here to
    the weekly/monthly bars fetched fresh below. Without this, a
    weekly/monthly bar dated after the replayed moment (they're
    fetched live, unbounded by the replay clock) would leak into an
    indicator as something already known."""
    times = [b.timestamp for b in bars]
    return bars[: bisect_right(times, as_of)]


# From a candle's timestamp to its end. A day's is midnight ET and it is
# done at the close; a week's is its Monday.
_CANDLE_SPAN = {
    "1Hour": timedelta(hours=1),
    "4Hour": timedelta(hours=4),
    "1Day": timedelta(hours=16),
    "1Week": timedelta(days=4, hours=16),
    "1Month": pd.DateOffset(months=1),
}


def _completed_by(bars: list, timeframe: str, as_of: datetime) -> list:
    """The candles that had ended at `as_of`. Not _clip_to_as_of: a 10:00
    hour candle fetched today knows the price of 10:59, so at 10:05 its
    timestamp is past and its close is the future."""
    span = _CANDLE_SPAN[timeframe]
    return [b for b in bars if pd.Timestamp(b.timestamp) + span <= as_of]


async def _replay_history(clients, symbol: str, timeframe: str, extended: bool, as_of: datetime) -> list:
    """The completed candles of an hour-or-longer chart at the replay clock,
    cut as /symbols/{symbol}/bars cuts the live ones."""
    until = as_of.astimezone(ET).date()
    if timeframe in RTH_SESSION_TIMEFRAMES and not (extended and timeframe == "1Hour"):
        bars = await get_rth_session_bars(clients, symbol, timeframe, extended, until)
    else:
        bars = await get_historical_bars(clients, symbol, timeframe, until)
        if timeframe == "1Hour":
            bars = extended_day_only(bars)
    return _completed_by(bars, timeframe, as_of)


@router.get("/history/{symbol}")
async def get_replay_history(
    symbol: str,
    request: Request,
    timeframe: str = Query(),
    extended: bool = Query(default=False),
    user: dict = Depends(get_current_user),
) -> dict:
    """The candles of a 1Hour..1Month chart that were complete at the replay
    clock. The one still forming is left out: on the hour frames the chart
    builds it from the replayed 5-minute bars (utils/liveCandles there)."""
    session = _session_or_404(await request.app.state.replay_store.get(user["id"]))
    if timeframe not in HISTORICAL_TIMEFRAMES:
        raise HTTPException(status_code=400, detail=f"Unsupported timeframe: {timeframe}")
    as_of = datetime.fromisoformat(session["as_of"])
    symbol = symbol.upper()
    bars = await _replay_history(request.app.state.alpaca_clients, symbol, timeframe, extended, as_of)
    return {"symbol": symbol, "bars": [_bar_to_dict(b) for b in bars]}


@router.get("/noise-area/{symbol}")
async def get_replay_noise_area(symbol: str, request: Request, user: dict = Depends(get_current_user)) -> dict:
    """/symbols/{symbol}/noise-area as of the replay clock."""
    session = _session_or_404(await request.app.state.replay_store.get(user["id"]))
    symbol = symbol.upper()
    if try_parse_occ(symbol) is not None:
        return {"symbol": symbol, "sessions": []}
    as_of = datetime.fromisoformat(session["as_of"])
    bars = await get_5m_bars_through(request.app.state.alpaca_clients, symbol, as_of.astimezone(ET).date())
    return {"symbol": symbol, "sessions": await asyncio.to_thread(chart_view, bars, as_of)}


@router.get("/releases")
async def get_replay_releases(request: Request, user: dict = Depends(get_current_user)) -> dict:
    """/meta/releases as of the replay clock: no result before its minute."""
    session = _session_or_404(await request.app.state.replay_store.get(user["id"]))
    as_of = datetime.fromisoformat(session["as_of"])
    return {"releases": await releases_at(getattr(request.app.state, "macro_history", None), as_of)}


@router.get("/release-impact/{symbol}")
async def get_replay_release_impact(
    symbol: str, request: Request, t: int = Query(), user: dict = Depends(get_current_user)
) -> dict:
    """/symbols/{symbol}/release-impact as of the replay clock."""
    session = _session_or_404(await request.app.state.replay_store.get(user["id"]))
    history = getattr(request.app.state, "macro_history", None)
    if history is None:
        raise HTTPException(status_code=503, detail="The calendar is not configured")
    as_of = datetime.fromisoformat(session["as_of"])
    return await release_impact(request.app.state.alpaca_clients, history, symbol.upper(), t, as_of)


@router.get("/indicators/{symbol}")
async def get_replay_indicators(
    symbol: str,
    request: Request,
    timeframe: str = Query(default="1Min"),
    extended: bool = Query(default=False),
    minutes: int = Query(default=5),
    user: dict = Depends(get_current_user),
) -> dict:
    """VWAP + the same reference-line/overlay indicators the live chart
    draws (see app.indicators.loader.run_indicators), computed against this
    replay session's bars instead of a live poll.

    Kept separate from /bars/{symbol}: that endpoint is a cheap in-memory
    slice refetched every clock tick during playback, while this one needs
    real Alpaca calls for weekly/monthly/hourly bars that don't need
    refreshing nearly that often.

    Every indicator file runs completely unmodified -- see build_context's
    `as_of` and app.indicators.context.prior_completed_period for why the
    weekly/monthly bars fetched here are clipped to the replayed moment
    before reaching them, rather than trusting real wall-clock "now".
    """
    session = _session_or_404(await request.app.state.replay_store.get(user["id"]))
    if timeframe != "1Min" and timeframe not in HISTORICAL_TIMEFRAMES:
        raise HTTPException(status_code=400, detail=f"Unsupported timeframe: {timeframe}")
    engine = await _engine(request, session)
    if engine is None:
        return {"symbol": symbol.upper(), "vwap": [], "vwap_premarket": [], "indicators": []}

    symbol = symbol.upper()
    as_of = datetime.fromisoformat(session["as_of"])
    minute_bars = await _replay_bars(request, engine, session, symbol, as_of, minutes)

    clients = request.app.state.alpaca_clients
    weekly_bars, monthly_bars, hourly_bars, chart_bars = await asyncio.gather(
        get_historical_bars(clients, symbol, "1Week"),
        get_historical_bars(clients, symbol, "1Month"),
        # Counted back from the replayed day, as a chart of that day had it.
        get_historical_bars(clients, symbol, "1Hour", as_of.astimezone(ET).date()),
        _no_bars() if timeframe == "1Min" else _replay_history(clients, symbol, timeframe, extended, as_of),
    )
    weekly_bars = _clip_to_as_of(weekly_bars, as_of)
    monthly_bars = _clip_to_as_of(monthly_bars, as_of)
    hourly_bars = _completed_by(hourly_bars, "1Hour", as_of)

    # Both indicators reading these drop whatever lies after as_of, so a
    # replayed session never shows a yield move or release it had not seen.
    ten_year, macro_events = await market_context(request.app.state, timeframe, chart_bars or minute_bars)
    ctx = build_context(
        symbol,
        minute_bars,
        weekly_bars,
        monthly_bars,
        timeframe,
        hourly_bars,
        as_of=as_of,
        chart_bars=None if timeframe == "1Min" else chart_bars,
        ten_year=ten_year,
        macro_events=macro_events,
    )
    indicators = await asyncio.to_thread(run_indicators, ctx)

    # Same accumulator/loop symbols.py's live /bars endpoint runs -- no
    # stream-manager sync afterwards, since that continuation only matters
    # for a live websocket picking up where a backfill left off.
    vwap_state = SessionVwapState(symbol=symbol)
    vwap_series = []
    vwap_premarket_series = []
    for bar in minute_bars:
        vwap = vwap_state.update(
            timestamp=bar.timestamp,
            high=bar.high,
            low=bar.low,
            close=bar.close,
            volume=bar.volume,
            bar_vwap=getattr(bar, "vwap", None),
        )
        vwap_series.append(vwap)
        vwap_premarket_series.append(vwap_state.premarket_anchored_vwap)

    return {
        "symbol": symbol,
        "vwap": vwap_series,
        "vwap_premarket": vwap_premarket_series,
        "indicators": indicators,
    }


@router.delete("/stop")
async def stop_replay(request: Request, user: dict = Depends(get_current_user)) -> dict:
    await request.app.state.replay_store.stop(user["id"])
    request.app.state.replay_engines.discard(user["id"])
    option_engines = getattr(request.app.state, "replay_option_engines", None)
    if option_engines is not None:
        option_engines.discard(user["id"])
    return {"stopped": True}
