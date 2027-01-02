import asyncio
import logging
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path

import anthropic
import httpx
from a2wsgi import WSGIMiddleware
from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.sessions import SessionMiddleware

from app.ai.trade_idea_tracker import TradeIdeaTracker
from app.market_data.earnings import EarningsCalendar
from app.market_data.earnings_screen import EarningsDayCalendar
from app.market_data.cboe_history import CboeHistory
from app.market_data.cot import CotCache
from app.options.iv_recorder import run_iv_recorder_loop
from app.options.screen_job import run_screen_job_loop
from app.options.screen_store import ScreenStore
from app.market_data.macro_calendar import MacroCalendar, MacroHistory
from app.playbooks.paper_loop import run_playbook_paper_loop
from app.playbooks.runner import PlaybookRunner
from app.playbooks.store import PlaybookStore
from app.routers import playbooks as playbooks_router
from app.alpaca.client import AlpacaClients
from app.alpaca import universe_snapshot
from app.auth.dependency import get_current_user
from app.services.market_clock import ET
from app.auth.store import UserStore
from app.broker.crypto import secret_box_from_settings
from app.broker.resolver import BrokerResolver, operator_data_credentials
from app.broker.store import BrokerStore, key_hint
from app.core.config import get_settings
from app.core.kv_store import KeyValueStore
from app.core.logging import setup_logging
from app.dash_app import dash_app
from app.dash_app.state import bind as bind_dash_state
from app.fundamentals.cache import FundamentalsCache
from app.market_data.news_cache import NewsCache
from app.market_data.news_feed import NewsFeedTracker
from app.market_data.news_stream import NewsStreamManager
from app.market_data.option_stream_manager import OptionStreamManager
from app.market_data.stream_manager import StreamManager
from app.replay.engine import ReplayEngineCache
from app.replay.options_engine import ReplayOptionsEngineCache
from app.replay.loop import run_replay_pacing_loop
from app.replay.store import ReplayStore
from app.routers import (
    admin,
    auth,
    broker,
    earnings,
    meta,
    news_feed,
    replay,
    scanners,
    screener,
    strategies,
    symbols,
    trade_ideas,
    trading,
    trading_options,
    trading_sim,
    trading_sim_options,
    prefs,
    watchlist,
)
from app.scanners.benchmark_tracker import ScannerBenchmarkTracker
from app.scanners.engine import ScannerEngine
from app.scanners.history_store import ScannerHistoryStore
from app.scanners.momentum_cache import MomentumCache
from app.options.chain_fetch import ChainCache
from app.market_data.gex_history_store import GexHistoryStore
from app.options.iv_history_store import IvHistoryStore
from app.options.monitor import run_options_trigger_loop
from app.options.expiry_close import run_zero_dte_close_loop
from app.options.trigger_store import TriggerStore
from app.trading.journal_store import JournalStore
from app.trading.sim.loop import run_sim_fill_loop
from app.trading.sim.options_service import OptionsWiring
from app.trading.sim.options_store import SimOptionsStore
from app.trading.sim.store import SimStore
from app.trading.trade_store import TradeStore
from app.prefs.store import UserPrefsStore
from app.watchlist.store import WatchlistStore
from app.ws import chart_ws, news_feed_ws, replay_ws, scanner_ws
from app.ws.connection_manager import ConnectionManager
from app.ws.screen_subscriptions import ScreenSubscriptions

logger = logging.getLogger(__name__)


_UNIVERSE_REFRESH_DELAY_SECONDS = 60.0


@asynccontextmanager
async def lifespan(app: FastAPI):
    setup_logging()
    settings = get_settings()
    if not settings.session_secret_key:
        raise RuntimeError(
            "SESSION_SECRET_KEY is not set. Generate one with "
            "`python -c \"import secrets; print(secrets.token_hex(32))\"` and set it in backend/.env."
        )
    app.state.settings = settings
    # What a restart can reuse instead of fetching again (app.core.disk_cache).
    restart_cache = Path(settings.scanner_history_db_path).resolve().parent / ".cache" / "restart"

    user_store = UserStore(settings.scanner_history_db_path)
    await user_store.init_schema()
    app.state.user_store = user_store

    # Per-user Alpaca key pairs (app.broker): secrets encrypted under the
    # session secret (or BROKER_ENCRYPTION_KEY); the resolver decides which
    # TradingClient a request gets -- the user's own, or .env for the admin.
    broker_store = BrokerStore(settings.scanner_history_db_path, secret_box_from_settings(settings))
    await broker_store.init_schema()
    app.state.broker_store = broker_store

    # Market data runs on the operator's key pair: the first admin's paper
    # keys from Settings → Broker when there are any, else backend/.env.
    # Chosen once here -- the data clients and streams below are built
    # from it and live for the process, so a key change in the dialog
    # takes effect for market data at the next restart (the broker tab
    # says so). Trading uses new keys at once (app.broker.resolver).
    data_creds = await operator_data_credentials(user_store, broker_store)
    if data_creds is not None:
        settings = settings.model_copy(
            update={"alpaca_api_key_id": data_creds.key_id, "alpaca_api_secret_key": data_creds.secret}
        )
        app.state.market_data_keys = {"source": "admin", "key_hint": data_creds.key_hint}
        logger.info("Market data keys: the admin's stored paper pair (…%s)", data_creds.key_hint)
    else:
        app.state.market_data_keys = {
            "source": "env",
            "key_hint": key_hint(settings.alpaca_api_key_id) if settings.has_credentials else None,
        }
    app.state.settings = settings
    app.state.broker_resolver = BrokerResolver(settings, broker_store)

    clients = AlpacaClients(settings)
    app.state.alpaca_clients = clients

    manager = ConnectionManager()
    app.state.connection_manager = manager
    app.state.stream_manager = StreamManager(clients, manager, settings.max_stream_symbols)
    app.state.option_stream_manager = OptionStreamManager(
        clients, manager, settings.max_stream_symbols, max_chain_quotes=settings.max_chain_quotes
    )
    # Live user-defined screens. Separate from ConnectionManager because a
    # screen's result is per-connection, not shareable across a topic --
    # see app.ws.screen_subscriptions.
    screen_subscriptions = ScreenSubscriptions()
    app.state.screen_subscriptions = screen_subscriptions

    app.state.anthropic_client = (
        anthropic.AsyncAnthropic(api_key=settings.anthropic_api_key)
        if settings.has_anthropic_credentials
        else None
    )
    app.state.trade_idea_tracker = TradeIdeaTracker()
    app.state.scanner_benchmark_tracker = ScannerBenchmarkTracker()
    # Next-report dates for the options suggestion, on the FMP key the app
    # already has. Without one it answers "not known" throughout, which is
    # never read as "no earnings coming" -- see app.market_data.earnings.
    app.state.earnings_calendar = EarningsCalendar(
        settings.fmp_api_key, cache_path=restart_cache / "earnings_dates.json"
    )
    # The coming weeks' FOMC/CPI/NFP/PCE/GDP dates for the expiry strip and
    # the Optimizer -- same key, same posture (app.market_data.macro_calendar).
    app.state.macro_calendar = MacroCalendar(settings.fmp_api_key)
    # Upcoming ex-dividend dates for the early-assignment warnings
    # (app.options.position_risk): Alpaca's corporate announcements, one
    # market-wide query a day, on the operator's keys like the split check.
    from app.options.position_risk import DividendCalendar

    app.state.dividend_calendar = DividendCalendar(clients)
    # Who reports on a given day, for the Earnings screen -- the calendar
    # by date rather than by symbol (app.market_data.earnings_screen).
    app.state.earnings_day_calendar = EarningsDayCalendar(settings.fmp_api_key)

    scanner_history_store = ScannerHistoryStore(settings.scanner_history_db_path)
    await scanner_history_store.init_schema()
    app.state.scanner_history_store = scanner_history_store

    # One ATM implied-vol reading per symbol per session, so an IV rank can
    # eventually exist. Written as a side-effect of serving a suggestion, so
    # history accumulates for the symbols actually being looked at -- and a
    # real rank is simply unavailable until roughly a month of them exists.
    # See app.options.iv_history_store.
    iv_history_store = IvHistoryStore(settings.scanner_history_db_path)
    await iv_history_store.init_schema()
    app.state.iv_history_store = iv_history_store

    # The same idea for dealer gamma: one net reading per symbol and
    # session, so a number that means nothing alone gets a range to sit in.
    gex_history_store = GexHistoryStore(settings.scanner_history_db_path)
    await gex_history_store.init_schema()
    app.state.gex_history_store = gex_history_store

    # Closed round trips with realized P&L. Same file as the scanner
    # history -- one thing to back up -- and the record that survives a
    # paper-account reset. See app.trading.trade_store.
    trade_store = TradeStore(settings.scanner_history_db_path)
    await trade_store.init_schema()
    app.state.trade_store = trade_store

    # Simulation Mode's local order book -- same file, its own tables (see
    # app.trading.sim.store). Independent of trading_enabled/alpaca_paper:
    # it never touches clients.trading, so it's ready regardless of those.
    sim_store = SimStore(settings.scanner_history_db_path)
    await sim_store.init_schema()
    app.state.sim_store = sim_store
    # The simulated options book: packages and contracts, same file (see
    # app.trading.sim.options_store). Prices come from Alpaca's data API
    # live, or from the replayed moment in a history replay.
    sim_options_store = SimOptionsStore(settings.scanner_history_db_path)
    await sim_options_store.init_schema()
    app.state.sim_options_store = sim_options_store

    # History replay: an optional clock layered on top of Simulation Mode
    # (see app.replay's module docstrings). Session metadata is durable
    # (same db file, its own table); the fetched bars behind a resident
    # ReplayEngine are not -- see app.replay.engine's module docstring.
    replay_store = ReplayStore(settings.scanner_history_db_path)
    await replay_store.init_schema()
    app.state.replay_store = replay_store
    app.state.replay_engines = ReplayEngineCache()
    app.state.replay_option_engines = ReplayOptionsEngineCache()

    # Per-user watchlist -- was localStorage-only before real users existed.
    watchlist_store = WatchlistStore(settings.scanner_history_db_path)
    await watchlist_store.init_schema()
    app.state.watchlist_store = watchlist_store

    # Per-user interface preferences (the settings object, the dashboard
    # layout) -- localStorage-only for the same historical reason.
    user_prefs_store = UserPrefsStore(settings.scanner_history_db_path)
    await user_prefs_store.init_schema()
    app.state.user_prefs_store = user_prefs_store

    # Per-user notes on closed trades -- same file, own table. See
    # app.trading.journal_store; trade_id alone (real or Simulation Mode) is
    # the join key, so this store is independent of trade_store/sim_store.
    journal_store = JournalStore(settings.scanner_history_db_path)
    await journal_store.init_schema()
    app.state.journal_store = journal_store

    fundamentals_client = httpx.AsyncClient(timeout=10.0)
    # The chart's 10-year and macro-release markers (app.indicators.
    # ten_year_moves / macro_releases): cached, on the same client.
    app.state.ten_year_history = CboeHistory(fundamentals_client, "_TNX")
    app.state.macro_history = MacroHistory(settings.fmp_api_key, fundamentals_client)
    # Positioning behind the commodity ETFs (app.market_data.cot): keyless,
    # weekly, and on the same client for the same reason as the two above.
    app.state.cot = CotCache(fundamentals_client)
    fundamentals = FundamentalsCache(settings, fundamentals_client, cache_path=restart_cache / "fundamentals.json")
    app.state.fundamentals = fundamentals

    # Shares the fundamentals client: both talk to FMP with the same key and
    # the same timeout, and its lifetime already spans the app's.
    news_cache = NewsCache(settings, clients, fundamentals_client)
    app.state.news_cache = news_cache

    momentum_cache = MomentumCache(settings, clients)
    app.state.momentum_cache = momentum_cache

    news_feed_tracker = NewsFeedTracker(ring_buffer_size=settings.news_feed_ring_buffer_size)
    app.state.news_feed_tracker = news_feed_tracker

    universe: dict = {}
    options_universe: dict = {}
    all_symbols: list = []
    universe_path = restart_cache / "universe.json"
    snapshot = None
    if settings.has_credentials:
        snapshot = await asyncio.to_thread(universe_snapshot.load, universe_path, settings)
        if snapshot is not None:
            logger.info(
                "Universe from the snapshot of %s: %d scanner, %d options symbols",
                snapshot.built_on, len(snapshot.universes.scanner), len(snapshot.universes.options),
            )
        else:
            try:
                snapshot = await universe_snapshot.build(clients, settings)
                if snapshot.universes.scanner:
                    await asyncio.to_thread(universe_snapshot.save, universe_path, settings, snapshot)
            except Exception:
                logger.exception("Failed to build universe at startup -- scanners will stay empty")
        if snapshot is not None:
            # Copies: the movers backstop adds to the pool in use, and the
            # refresh below has to tell those from the built ones.
            universe = dict(snapshot.universes.scanner)
            options_universe = dict(snapshot.universes.options)
            all_symbols = snapshot.all_symbols
    else:
        logger.warning(
            "No Alpaca credentials configured. Copy backend/.env.example to backend/.env "
            "and fill in ALPACA_API_KEY_ID/ALPACA_API_SECRET_KEY to get live data."
        )
    app.state.universe = universe
    # The options screener's own pool: a wider price band and ETFs kept.
    # See app.alpaca.universe.Universes for why it is not the scanner's.
    app.state.options_universe = options_universe
    app.state.all_symbols = all_symbols

    engine = ScannerEngine(
        clients,
        settings,
        universe,
        manager,
        fundamentals,
        app.state.scanner_benchmark_tracker,
        scanner_history_store,
        news_cache,
        momentum_cache,
        fundamentals_client,
        news_feed_tracker,
    )
    engine.screen_subscriptions = screen_subscriptions
    app.state.scanner_engine = engine
    # Server-wide switches (app.core.kv_store): the scanner pause survives
    # a restart, so a deliberately quiet deployment stays quiet.
    kv_store = KeyValueStore(settings.scanner_history_db_path)
    await kv_store.init_schema()
    app.state.kv_store = kv_store
    engine.paused = await kv_store.get_bool("scanner_paused", False)
    if engine.paused:
        logger.info("Scanner is paused by the operator (POST /api/scanners/pause to resume)")
    bind_dash_state(app)

    # Options: one chain cache for every widget (market data, so it is
    # account-agnostic) and the persisted underlying-price triggers the
    # loop below watches. Spot prices come from the same lookup the
    # equity ticket uses (engine row first, then Alpaca).
    from app.options.service import OptionsService

    app.state.options_chain_cache = ChainCache(
        clients, OptionsService(clients, settings, engine=engine).spot
    )
    options_trigger_store = TriggerStore(settings.scanner_history_db_path)
    await options_trigger_store.init_schema()
    app.state.options_trigger_store = options_trigger_store
    # Playbook campaigns (app.playbooks): the store, and the runner the sim
    # and replay loops call after settlement to keep every campaign's
    # proposal current.
    playbook_store = PlaybookStore(settings.scanner_history_db_path)
    await playbook_store.init_schema()
    app.state.playbook_store = playbook_store
    app.state.playbook_runner = PlaybookRunner(
        playbook_store, earnings_calendar=app.state.earnings_calendar, macro_calendar=app.state.macro_calendar
    )
    # What the sim fill loop and the replay pacing loop need to run the
    # simulated options book for a user (see app.trading.sim.options_service).
    options_wiring = OptionsWiring(
        options_store=sim_options_store,
        trigger_store=options_trigger_store,
        option_engines=app.state.replay_option_engines,
        chain_cache=app.state.options_chain_cache,
        scanner_engine=engine,
        playbook_store=playbook_store,
        playbook_runner=app.state.playbook_runner,
    )
    app.state.options_wiring = options_wiring

    async def run_scanner() -> None:
        # Ahead of the first poll, but not of the app itself: a chart or an
        # order has no need to wait for the scanner's backfills.
        try:
            # So a same-day restart (or a first-ever start after the open)
            # still gets a real "premarket gainers" snapshot instead of it
            # silently mirroring "gainers" until tomorrow's market open.
            await engine.backfill_premarket_snapshot()
        except Exception:
            logger.exception("Premarket backfill failed -- premarket_gainers will mirror gainers")
        try:
            await engine.backfill_latest_session_rows()
        except Exception:
            logger.exception("Latest-session rows backfill failed -- scanners may show empty when closed")
        await engine.run_loop()

    async def refresh_universe() -> None:
        if snapshot is None or not snapshot.needs_refresh(datetime.now(ET).date()):
            return
        # The open tabs all reload right after a restart; let them go first.
        await asyncio.sleep(_UNIVERSE_REFRESH_DELAY_SECONDS)
        fresh = await universe_snapshot.refresh(
            universe_path, clients, settings, snapshot, universe, options_universe
        )
        if fresh is not None:
            app.state.all_symbols = fresh.all_symbols
            # The closed-market rows were made from the previous pool.
            await engine.backfill_latest_session_rows()

    # The market-wide news websocket (see app.market_data.news_stream);
    # the engine's once-a-minute poll remains the backstop.
    news_stream = NewsStreamManager(settings, news_feed_tracker, manager)
    app.state.news_stream = news_stream
    if settings.has_credentials and settings.news_stream_enabled:
        news_stream.start()

    scanner_task = asyncio.create_task(run_scanner())
    universe_task = asyncio.create_task(refresh_universe())
    sim_fill_task = asyncio.create_task(
        run_sim_fill_loop(clients, settings, sim_store, replay_store=replay_store, wiring=options_wiring)
    )
    options_trigger_task = asyncio.create_task(
        run_options_trigger_loop(
            clients, settings, options_trigger_store, app.state.options_chain_cache, engine,
            resolver=app.state.broker_resolver, user_store=user_store,
        )
    )
    # Same-day option positions closed shortly before the bell, so none is
    # assigned or exercised (app.options.expiry_close).
    zero_dte_close_task = asyncio.create_task(
        run_zero_dte_close_loop(
            clients, settings, app.state.options_chain_cache, engine,
            resolver=app.state.broker_resolver, user_store=user_store, prefs_store=user_prefs_store,
        )
    )
    playbook_paper_task = asyncio.create_task(
        run_playbook_paper_loop(
            clients, settings, playbook_store, app.state.playbook_runner, app.state.options_chain_cache, engine,
            resolver=app.state.broker_resolver, user_store=user_store,
        )
    )
    screen_store = ScreenStore(settings.scanner_history_db_path)
    await screen_store.init_schema()
    app.state.screen_store = screen_store
    # Every valued Screener row and every sent ticket, with what was
    # predicted for it, settled after expiry (app.options.track_record).
    from app.options.track_record import PredictionStore

    prediction_store = PredictionStore(settings.scanner_history_db_path)
    await prediction_store.init_schema()
    app.state.prediction_store = prediction_store

    # One ATM IV per liquid symbol per session, so an IV rank can exist for
    # more than the handful of names someone happened to open a chain on
    # (app.options.iv_recorder). Reads app.state at run time: the universe
    # is still filling when this task starts.
    iv_recorder_task = asyncio.create_task(
        run_iv_recorder_loop(
            lambda: OptionsService(clients, settings, engine=engine, chain_cache=app.state.options_chain_cache)
            if settings.has_credentials
            else None,
            app.state.iv_history_store,
            app.state,
        )
    )
    # The options screen, run on a schedule so the tab opens on a table
    # rather than on a dozen seconds of chain fetches (app.options.screen_job).
    screen_job_task = asyncio.create_task(
        run_screen_job_loop(
            lambda: OptionsService(clients, settings, engine=engine, chain_cache=app.state.options_chain_cache)
            if settings.has_credentials
            else None,
            clients,
            screen_store,
            app.state,
        )
    )
    replay_task = asyncio.create_task(
        run_replay_pacing_loop(
            replay_store, sim_store, app.state.replay_engines, manager, clients, settings, options_wiring
        )
    )

    try:
        yield
    finally:
        scanner_task.cancel()
        universe_task.cancel()
        sim_fill_task.cancel()
        options_trigger_task.cancel()
        zero_dte_close_task.cancel()
        playbook_paper_task.cancel()
        iv_recorder_task.cancel()
        screen_job_task.cancel()
        replay_task.cancel()
        await news_stream.stop()
        await clients.stop_stream()
        await clients.stop_option_stream()
        await fundamentals.aclose()


app = FastAPI(title="Trading Dashboard API", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=get_settings().cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
# Signed-cookie sessions -- no server-side session store needed. Backs
# get_current_user (app.auth.dependency) below, which gates every router
# except auth.router itself.
app.add_middleware(SessionMiddleware, secret_key=get_settings().session_secret_key)

# Unauthenticated: login has to be reachable before there's a session.
app.include_router(auth.router)

# Everything else requires a logged-in session -- a small trusted group, but
# nobody unauthenticated should see even read-only data (the real account's
# positions included). trading_sim/watchlist need the user's own id inside
# their handlers (not just a gate), so they take Depends(get_current_user)
# per-endpoint instead of here -- see those routers.
_auth_gate = [Depends(get_current_user)]
app.include_router(meta.router, dependencies=_auth_gate)
app.include_router(scanners.router, dependencies=_auth_gate)
app.include_router(screener.router, dependencies=_auth_gate)
app.include_router(strategies.router, dependencies=_auth_gate)
app.include_router(symbols.router, dependencies=_auth_gate)
app.include_router(trade_ideas.router, dependencies=_auth_gate)
# The trading router twice: the paper account, and the real one under /live
# with request.state.trading_account set so every handler knows. What may be
# *written* to the live account is decided in app.trading.guards, not here.
app.include_router(trading.router, prefix="/api/trading", dependencies=_auth_gate)
app.include_router(
    trading.router,
    prefix="/api/trading/live",
    dependencies=[*_auth_gate, Depends(trading.mark_live_account)],
)
app.include_router(trading_options.router, prefix="/api/trading/options", dependencies=_auth_gate)
app.include_router(
    trading_options.router,
    prefix="/api/trading/live/options",
    dependencies=[*_auth_gate, Depends(trading.mark_live_account)],
)
app.include_router(broker.router)
app.include_router(admin.router)
app.include_router(trading_sim.router)
app.include_router(trading_sim_options.router)
app.include_router(playbooks_router.router, dependencies=_auth_gate)
app.include_router(earnings.router, dependencies=_auth_gate)
app.include_router(replay.router)
app.include_router(news_feed.router)
app.include_router(watchlist.router)
app.include_router(prefs.router)
app.include_router(scanner_ws.router)
app.include_router(chart_ws.router)
app.include_router(replay_ws.router)
app.include_router(news_feed_ws.router)

app.mount("/analytics", WSGIMiddleware(dash_app.server))
