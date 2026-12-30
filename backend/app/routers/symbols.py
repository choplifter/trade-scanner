import asyncio
import gzip
import logging
from datetime import datetime, timezone
from typing import Literal

import orjson
from fastapi import APIRouter, HTTPException, Query, Request, Response

from app.alpaca.client import AlpacaClients
from app.alpaca.universe import _looks_like_etf
from app.indicators import macro_releases, ten_year_moves
from app.indicators.context import build_context, timeframe_rank
from app.indicators.loader import run_indicators
from app.market_data.bars import (
    get_option_historical_bars,
    get_option_minute_bars,
    HISTORICAL_TIMEFRAMES,
    RTH_SESSION_TIMEFRAMES,
    extended_day_only,
    get_5m_bars_through,
    get_historical_bars,
    get_rth_session_bars,
    get_intraday_minute_bars,
    intraday_chart_lookback_start_utc,
)
from app.market_data.momentum import is_regular_session_bar
from app.market_data.release_impact import release_impact
from app.market_data.vwap import SessionVwapState
from app.scanners.noise_area_study import chart_view
from app.services.market_clock import ET
from app.strat.frames import KEEP as STRAT_KEEP, bar_dict as strat_bar_dict, bucket_minutes
from app.options.index_spot import INDEX_NAMES, index_spot, is_index
from app.options.occ import try_parse_occ
from app.symbols.info import get_symbol_info

router = APIRouter(prefix="/api/symbols", tags=["symbols"])
logger = logging.getLogger(__name__)

# How far back an `around` request (see get_symbol_bars) will widen the
# 1-minute fetch to reach a specific historical moment -- beyond this,
# minute-level detail is rarely useful and the payload gets large, so the
# chart falls back to its normal default window and a coarser timeframe
# instead (see lightweight_chart.html's ESCALATION_ORDER).
_AROUND_MAX_LOOKBACK_DAYS = 60

# Extra trading sessions fetched *before* the `around` moment's own
# session -- without this, the fetch would start right at the target bar
# with nothing earlier in the array, and the chart's own centering logic
# (lightweight_chart.html's setChartData) can only clamp to showing the
# target at the left edge, never centered, since there'd be no bars to its
# left to center against.
_AROUND_LEFT_PADDING_SESSIONS = 5


def _bar_to_dict(bar) -> dict:
    return {
        "t": bar.timestamp.isoformat(),
        "o": bar.open,
        "h": bar.high,
        "l": bar.low,
        "c": bar.close,
        "v": bar.volume,
    }


def _encode(payload: dict, compress: bool) -> bytes:
    body = orjson.dumps(payload, option=orjson.OPT_SERIALIZE_NUMPY)
    return gzip.compress(body, compresslevel=4) if compress else body


async def _bars_response(request: Request, payload: dict) -> Response:
    """The payload as JSON, compressed when the client takes it. Encoded here
    and off the event loop rather than returned as a dict: these run to
    megabytes, and FastAPI's own walk over every value took half a second
    during which nothing else was answered."""
    compress = "gzip" in request.headers.get("accept-encoding", "")
    body = await asyncio.to_thread(_encode, payload, compress)
    headers = {"Vary": "Accept-Encoding"}
    if compress:
        headers["Content-Encoding"] = "gzip"
    return Response(body, media_type="application/json", headers=headers)


async def _already_fetched(bars: list) -> list:
    """Lets a bar list the caller already holds take part in the gather below
    without a second round trip."""
    return bars


async def _compute_indicators(
    clients: AlpacaClients,
    symbol: str,
    minute_bars: list,
    timeframe: str,
    hourly_bars: list | None = None,
    chart_bars: list | None = None,
    state=None,
    omit_studies: bool = False,
) -> list[dict]:
    """Reference lines and overlays for the chart.

    Each is computed from its own source data rather than from the bars the
    caller asked for, so a level means the same thing at every zoom. What the
    timeframe *does* decide is which indicators run at all: one describing a
    period the chart shows as a single candle is noise, so each declares a
    ceiling and the loader drops the rest. See MAX_TIMEFRAME in
    app.indicators.loader.

    Weekly/monthly bars are two independent Alpaca calls -- run them
    concurrently rather than sequentially so this doesn't add up to two
    extra round-trips' worth of latency on top of the bars fetch on every
    single chart load (this endpoint fires on every symbol click,
    including rapid ones from the heatmap).
    """
    window_bars = chart_bars if chart_bars else minute_bars
    weekly_bars, monthly_bars, anchor_bars, (ten_year, macro_events) = await asyncio.gather(
        get_historical_bars(clients, symbol, "1Week"),
        get_historical_bars(clients, symbol, "1Month"),
        # Hourly bars are the structural anchor (see the market-structure
        # indicator), needed whatever the chart is showing -- except when the
        # chart *is* hourly and the caller already has them.
        _already_fetched(hourly_bars)
        if hourly_bars is not None
        else get_historical_bars(clients, symbol, "1Hour"),
        market_context(state, timeframe, window_bars),
    )
    ctx = build_context(
        symbol,
        minute_bars,
        weekly_bars,
        monthly_bars,
        timeframe,
        anchor_bars,
        chart_bars=chart_bars,
        ten_year=ten_year,
        macro_events=macro_events,
    )
    # Off the event loop: run_indicators is over a second of pure CPU (the
    # strategy walk, the level scan, pandas resampling), and this endpoint
    # shares its loop with the scanner engine's poll tick -- run inline it
    # both stalls every concurrent request and queues behind none of its
    # own awaits.
    return await asyncio.to_thread(run_indicators, ctx, omit_studies)


async def market_context(state, timeframe: str, window_bars: list) -> tuple[list, list]:
    """The 10-year yield and the macro releases over the chart's window --
    inputs the 10Y Moves and Macro Releases indicators read, fetched from
    app-wide caches so a chart load costs no extra round trip once they are
    warm. Empty for both when there is no state (tests) or no window."""
    if state is None or not window_bars:
        return [], []
    ten_year_history = getattr(state, "ten_year_history", None)
    macro_history = getattr(state, "macro_history", None)

    async def ten_year() -> list:
        if ten_year_history is None:
            return []
        if ten_year_moves.wants_intraday(timeframe):
            return await ten_year_history.intraday()
        return await ten_year_history.daily()

    async def releases() -> list:
        if macro_history is None or timeframe_rank(timeframe) > timeframe_rank(macro_releases.MAX_TIMEFRAME):
            return []
        start = window_bars[0].timestamp.date()
        end = datetime.now(timezone.utc).date()
        return await macro_history.between(start, end)

    try:
        return await asyncio.gather(ten_year(), releases())
    except Exception:
        # Markers are an extra; a failure here must not cost the chart its
        # candles and levels.
        logger.exception("Market context for the chart failed")
        return [], []


@router.get("/search")
async def search_symbols(q: str, request: Request) -> dict:
    q_upper = q.upper()
    # Indices first: they are not in Alpaca's asset list at all, and typing
    # "SPX" means the index, not the dozen ETFs whose tickers start with it.
    index_matches = [
        {"symbol": s, "name": name, "exchange": "INDEX"}
        for s, name in sorted(INDEX_NAMES.items())
        if s.startswith(q_upper)
    ]
    result = _search_equities(q_upper, request)
    return {"matches": (index_matches + result)[:20]}


def _search_equities(q_upper: str, request: Request) -> list[dict]:
    # The full active-equity list (includes ETFs and anything outside the
    # scanner's price/volume band, e.g. SPY, AAPL) -- see
    # list_active_equity_symbols. Falls back to the narrower scanner
    # universe (no company name available there) only if that startup fetch
    # failed or credentials are missing.
    all_symbols: list = request.app.state.all_symbols
    if all_symbols:
        # Two passes, not one combined filter: a ticker match is what the
        # user most likely meant (typing "AAPL" shouldn't surface every
        # company whose *name* happens to contain those four letters), so
        # ticker matches always sort first, filling the 20-result cap before
        # a name match gets a chance to. The second pass's own condition
        # excludes anything the first pass already matched, so nothing
        # appears twice.
        symbol_matches = sorted(
            (s for s in all_symbols if s.symbol.startswith(q_upper)), key=lambda s: s.symbol
        )
        # Leveraged/inverse ETNs love restating a household name in their own
        # ("MicroSectors...", "T-Rex 2X Long Apple...") -- searching "micro"
        # or "apple" for the actual company would otherwise drown in them
        # before the real one is even in the top 20. _looks_like_etf is the
        # same name-based heuristic build_universe already excludes them by;
        # a ticker match (above) is exempt from it, since typing the ticker
        # of an ETF you actually want (SPY) should still find it.
        name_matches = sorted(
            (
                s
                for s in all_symbols
                if not s.symbol.startswith(q_upper)
                and s.name
                and q_upper in s.name.upper()
                and not _looks_like_etf(s.name)
            ),
            key=lambda s: s.symbol,
        )
        matches = (symbol_matches + name_matches)[:20]
        return [{"symbol": s.symbol, "name": s.name, "exchange": s.exchange} for s in matches]
    universe = request.app.state.universe
    matched_symbols = sorted(s for s in universe if s.startswith(q_upper))[:20]
    return [{"symbol": s, "name": None, "exchange": universe[s].exchange} for s in matched_symbols]


@router.get("/{symbol}/info")
async def get_symbol_info_endpoint(symbol: str, request: Request) -> dict:
    symbol = symbol.upper()
    clients = request.app.state.alpaca_clients
    if not clients.settings.has_credentials:
        raise HTTPException(status_code=503, detail="Alpaca credentials not configured")

    info = await get_symbol_info(request.app.state.fundamentals, clients, symbol)
    return info.model_dump(mode="json")


@router.get("/{symbol}/cot")
async def get_symbol_cot(symbol: str, request: Request) -> dict:
    """Commitments of Traders for the futures behind a commodity ETF, or
    `{"cot": null}` for every other symbol -- the CFTC covers futures, not
    shares, and a missing line is the ordinary answer here rather than an
    error (app.market_data.cot)."""
    cache = getattr(request.app.state, "cot", None)
    if cache is None:
        return {"symbol": symbol.upper(), "cot": None}
    return {"symbol": symbol.upper(), "cot": await cache.reading(symbol)}


#: The Strat table's frames, finest first: (key, source). "15m" is built
#: from the minute bars, the rest are HISTORICAL_TIMEFRAMES keys (cached
#: for a few minutes, so the table's poll is cheap) -- 1h and 4h the
#: regular session's, opening at the bell (get_rth_session_bars).
_STRAT_FRAMES = [("15m", None), ("1h", "1Hour"), ("4h", "4Hour"), ("D", "1Day"), ("W", "1Week"), ("M", "1Month")]


@router.get("/{symbol}/strat")
async def get_symbol_strat(symbol: str, request: Request) -> dict:
    """The last few candles of each Strat timeframe (app.strat.frames) --
    only bars, no indicators, so a timeframe table costs a handful of
    cached fetches rather than a chart load per row."""
    symbol = symbol.upper()
    clients = request.app.state.alpaca_clients
    if not clients.settings.has_credentials:
        raise HTTPException(status_code=503, detail="Alpaca credentials not configured")
    if is_index(symbol) or try_parse_occ(symbol) is not None:
        return {"symbol": symbol, "frames": []}

    minute_bars, *historical = await asyncio.gather(
        get_intraday_minute_bars(clients, symbol),
        *(
            get_rth_session_bars(clients, symbol, tf)
            if tf in RTH_SESSION_TIMEFRAMES
            else get_historical_bars(clients, symbol, tf)
            for _, tf in _STRAT_FRAMES
            if tf
        ),
        return_exceptions=True,
    )
    frames = []
    hist = iter(historical)
    for key, tf in _STRAT_FRAMES:
        result = minute_bars if tf is None else next(hist)
        if isinstance(result, BaseException):
            logger.warning("strat frame %s for %s failed: %s", key, symbol, result)
            frames.append({"key": key, "bars": [], "error": str(result)})
            continue
        if tf is None:
            # Regular session only, as the chart's intraday Strat and
            # TradingView's RTH chart (LuxAlgo) number it: the 09:30
            # candle against the previous day's 15:45, not the premarket.
            bars = bucket_minutes([b for b in result if is_regular_session_bar(b)], 15)
        else:
            bars = [strat_bar_dict(b) for b in result]
        frames.append({"key": key, "bars": bars[-STRAT_KEEP:]})
    return {"symbol": symbol, "frames": frames}


@router.get("/{symbol}/noise-area")
async def get_noise_area(symbol: str, request: Request) -> dict:
    """The noise area and its signals for the chart (noise_area_study.chart_view)."""
    symbol = symbol.upper()
    clients = request.app.state.alpaca_clients
    if not clients.settings.has_credentials:
        raise HTTPException(status_code=503, detail="Alpaca credentials not configured")
    if is_index(symbol) or try_parse_occ(symbol) is not None:
        return {"symbol": symbol, "sessions": []}
    now = datetime.now(timezone.utc)
    bars = await get_5m_bars_through(clients, symbol, now.astimezone(ET).date())
    return {"symbol": symbol, "sessions": await asyncio.to_thread(chart_view, bars, now)}


@router.get("/{symbol}/release-impact")
async def get_release_impact(symbol: str, request: Request, t: int = Query(description="Unix seconds of the release")) -> dict:
    """A scheduled release and what it did to this symbol before (market_data.release_impact)."""
    clients = request.app.state.alpaca_clients
    history = getattr(request.app.state, "macro_history", None)
    if not clients.settings.has_credentials or history is None:
        raise HTTPException(status_code=503, detail="Alpaca credentials or the calendar not configured")
    return await release_impact(clients, history, symbol.upper(), t, datetime.now(timezone.utc))


@router.get("/{symbol}/bars")
async def get_symbol_bars(
    symbol: str,
    request: Request,
    timeframe: str = Query(default="1Min"),
    since: int | None = Query(
        default=None,
        description=(
            "Unix seconds -- for an option contract at timeframe=1Min, fetch only bars "
            "from this moment on (the premium chart's refresh poll), instead of the "
            "full lookback window."
        ),
    ),
    around: int | None = Query(
        default=None,
        description=(
            "Unix seconds -- for timeframe=1Min, widens the fetch's start "
            "far enough back to include this specific moment (capped at "
            "_AROUND_MAX_LOOKBACK_DAYS), instead of just the default "
            "recent-sessions window."
        ),
    ),
    part: Literal["all", "bars", "indicators"] = Query(
        default="all",
        description=(
            "`bars` answers with the candles and VWAP alone, `indicators` with the "
            "indicators alone (bars empty; on 1Min without the points of the ones the "
            "chart computes itself). The chart asks for both at once, so the candles do "
            "not wait for the indicators."
        ),
    ),
    extended: bool = Query(
        default=False,
        description="1Hour and 4Hour only: candles from 04:00 to 20:00 ET instead of the regular session's.",
    ),
):
    symbol = symbol.upper()
    clients = request.app.state.alpaca_clients
    if not clients.settings.has_credentials:
        raise HTTPException(status_code=503, detail="Alpaca credentials not configured")

    if is_index(symbol):
        # Alpaca serves no index bars (see app.options.index_spot): an empty
        # chart rather than a 500 from the stock-bars endpoint.
        return {"symbol": symbol, "bars": [], "vwap": [], "vwap_premarket": [], "indicators": []}

    if try_parse_occ(symbol) is not None:
        # An option contract: its premium, bar for bar. No VWAP (not a
        # same-session concept the chart draws for a contract), no
        # indicators (every level here belongs to the underlying's price
        # axis, not the premium's) and no live stream -- the chart polls
        # this endpoint with `since` for the newest bars instead.
        if timeframe == "1Min":
            start = datetime.fromtimestamp(since, tz=timezone.utc) if since else None
            bars = await get_option_minute_bars(clients, symbol, start=start)
        elif timeframe in HISTORICAL_TIMEFRAMES:
            bars = await get_option_historical_bars(clients, symbol, timeframe)
        else:
            raise HTTPException(status_code=400, detail=f"Unsupported timeframe: {timeframe}")
        return {
            "symbol": symbol,
            "bars": [_bar_to_dict(b) for b in bars],
            "vwap": [None] * len(bars),
            "vwap_premarket": [None] * len(bars),
            "indicators": [],
        }

    if timeframe != "1Min":
        if timeframe not in HISTORICAL_TIMEFRAMES:
            raise HTTPException(status_code=400, detail=f"Unsupported timeframe: {timeframe}")
        # bars here are hourly/daily/etc, not minute bars -- indicators need
        # today's minute bars regardless, so fetch those separately. The two
        # are independent Alpaca calls -- run concurrently, same reasoning
        # as _compute_indicators' own weekly/monthly gather below.
        # 1h/4h are the regular session's, opening at the bell, as on
        # TradingView's RTH chart (RTH_SESSION_TIMEFRAMES). The indicators'
        # hourly anchor stays Alpaca's clock-hour bars either way, so a
        # level does not move with the chart's timeframe.
        # With `extended` the 1h chart takes those clock-hour bars itself.
        extended_hourly = extended and timeframe == "1Hour"
        rth = timeframe in RTH_SESSION_TIMEFRAMES and not extended_hourly
        bars, minute_bars = await asyncio.gather(
            get_rth_session_bars(clients, symbol, timeframe, extended)
            if rth
            else get_historical_bars(clients, symbol, timeframe),
            _already_fetched([]) if part == "bars" else get_intraday_minute_bars(clients, symbol),
        )
        hourly = bars
        if extended_hourly:
            bars = extended_day_only(bars)
        indicators = (
            []
            if part == "bars"
            else await _compute_indicators(
                clients,
                symbol,
                minute_bars,
                timeframe,
                hourly if timeframe == "1Hour" and not rth else None,
                chart_bars=bars,
                state=request.app.state,
            )
        )
        shown = [] if part == "indicators" else bars
        return await _bars_response(
            request,
            {
                "symbol": symbol,
                "bars": [_bar_to_dict(b) for b in shown],
                "vwap": [None] * len(shown),
                "vwap_premarket": [None] * len(shown),
                "indicators": indicators,
            },
        )

    start = None
    if around is not None:
        around_dt = datetime.fromtimestamp(around, tz=timezone.utc)
        if (datetime.now(timezone.utc) - around_dt).days <= _AROUND_MAX_LOOKBACK_DAYS:
            # Premarket open of the Nth session before (and including)
            # around_dt's own session -- see _AROUND_LEFT_PADDING_SESSIONS
            # for why this needs left padding, not just the target's own
            # session start. `end` isn't passed, so this still fetches all
            # the way through to right now, same as the default window
            # just starting earlier, not a narrow slice.
            start = intraday_chart_lookback_start_utc(now=around_dt, sessions=_AROUND_LEFT_PADDING_SESSIONS)

    bars = await get_intraday_minute_bars(clients, symbol, start=start)
    if not bars:
        return {"symbol": symbol, "bars": [], "vwap": [], "vwap_premarket": [], "indicators": []}

    if part == "indicators":
        indicators = await _compute_indicators(
            clients, symbol, bars, timeframe, state=request.app.state, omit_studies=True
        )
        return await _bars_response(
            request, {"symbol": symbol, "bars": [], "vwap": [], "vwap_premarket": [], "indicators": indicators}
        )

    # Replay bars through a fresh accumulator to build the VWAP series for
    # the chart backfill...
    vwap_state = SessionVwapState(symbol=symbol)
    vwap_series = []
    vwap_premarket_series = []
    for bar in bars:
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

    # ...then copy the resulting accumulator into StreamManager's live state
    # for this symbol, so the first live tick after backfill continues the
    # same running total instead of resetting VWAP to zero.
    stream_manager = request.app.state.stream_manager
    live_state = stream_manager.get_or_create_vwap_state(symbol)
    live_state.cum_pv = vwap_state.cum_pv
    live_state.cum_vol = vwap_state.cum_vol
    live_state.cum_pv_premarket = vwap_state.cum_pv_premarket
    live_state.cum_vol_premarket = vwap_state.cum_vol_premarket
    live_state.session_date = vwap_state.session_date

    indicators = (
        []
        if part == "bars"
        else await _compute_indicators(clients, symbol, bars, timeframe, state=request.app.state)
    )

    return await _bars_response(
        request,
        {
            "symbol": symbol,
            "bars": [_bar_to_dict(b) for b in bars],
            "vwap": vwap_series,
            "vwap_premarket": vwap_premarket_series,
            "indicators": indicators,
        },
    )
