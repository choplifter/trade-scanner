import asyncio
import time
from dataclasses import dataclass
from datetime import date, datetime, time as dt_time, timedelta, timezone

from alpaca.data.enums import Adjustment
from alpaca.data.requests import OptionBarsRequest, StockBarsRequest
from alpaca.data.timeframe import TimeFrame, TimeFrameUnit

from app.alpaca.client import AlpacaClients
from app.market_data.stray_prints import without_strays
from app.services.market_clock import ET, PREMARKET_START, _NYSE, sessions_between

# Timeframes beyond 1-minute intraday are fetched at their native Alpaca
# resolution over a lookback long enough to fill a chart, rather than
# aggregated client-side from 1-minute bars (which would mean fetching and
# shipping tens of thousands of bars for a monthly view). Shared by the
# REST bars endpoint (routers/symbols.py) and the Dash symbol-detail page.
HISTORICAL_TIMEFRAMES: dict[str, tuple[TimeFrame, timedelta]] = {
    "1Hour": (TimeFrame(1, TimeFrameUnit.Hour), timedelta(days=60)),
    "4Hour": (TimeFrame(4, TimeFrameUnit.Hour), timedelta(days=200)),
    "1Day": (TimeFrame(1, TimeFrameUnit.Day), timedelta(days=730)),
    "1Week": (TimeFrame(1, TimeFrameUnit.Week), timedelta(days=365 * 5)),
    "1Month": (TimeFrame(1, TimeFrameUnit.Month), timedelta(days=365 * 10)),
}

# How many trading sessions the 1m/5m/15m chart looks back over. >1 so the
# chart isn't nearly empty in the early minutes of a session (or before
# premarket even opens); large enough that 5m/15m still have real scrollable
# depth once bucketed (10 sessions of 1-min bars -> ~250-800 bars at 5m/15m),
# and still bounded so payloads stay reasonable -- higher timeframes (1h/4h/
# D/W/M) cover longer history natively instead of client-side aggregation.
_INTRADAY_SESSION_LOOKBACK = 10


def today_premarket_start_utc(now: datetime | None = None) -> datetime:
    now = (now or datetime.now(ET)).astimezone(ET)
    start_et = datetime.combine(now.date(), PREMARKET_START, tzinfo=ET)
    return start_et.astimezone(timezone.utc)


def intraday_chart_lookback_start_utc(
    now: datetime | None = None, sessions: int = _INTRADAY_SESSION_LOOKBACK
) -> datetime:
    """Start of the Nth-most-recent trading session's premarket open, in UTC.

    Unlike `today_premarket_start_utc`, this always resolves to a timestamp
    in the past: walking back over the last two weeks of the NYSE calendar
    and only keeping sessions whose premarket has actually started avoids
    the case where "today" hasn't opened yet (e.g. it's 2am ET) and a naive
    "today at 4am" start would land after `now`, which the Alpaca API
    rejects with "end should not be before start".
    """
    now = (now or datetime.now(ET)).astimezone(ET)
    schedule = _NYSE.schedule(start_date=now.date() - timedelta(days=14), end_date=now.date())
    started_sessions = [
        day.date()
        for day in schedule.index
        if datetime.combine(day.date(), PREMARKET_START, tzinfo=ET) <= now
    ]
    if started_sessions:
        session_day = started_sessions[-min(sessions, len(started_sessions))]
    else:
        session_day = now.date()
    start_et = datetime.combine(session_day, PREMARKET_START, tzinfo=ET)
    return start_et.astimezone(timezone.utc)


# Native Alpaca resolution the momentum alarm computes its momentum/VWAP/
# shape-and-color confirmation from -- see app.scanners.momentum_cache and
# app.scanners.momentum_backtest. Was 1-minute bars; a single 1-minute
# print is noisy, and 5-minute is the smallest size that still reads as a
# real, chart-recognizable candle for the shape/color check (matches this
# app's own chart default, see lightweight_chart.html's DEFAULT_KEY).
# Fetched natively at this resolution (not aggregated client-side from
# 1-minute bars) so it's also ~5x fewer bars over the wire. Exposed as a
# plain int too (not just baked into the TimeFrame object below) so
# app.scanners.momentum_backtest can convert its own wall-clock-minutes
# `horizon_minutes` parameter into a bar-count offset without a second,
# possibly-drifting "5" hardcoded elsewhere.
MOMENTUM_BAR_MINUTES = 5
MOMENTUM_BAR_TIMEFRAME = TimeFrame(MOMENTUM_BAR_MINUTES, TimeFrameUnit.Minute)


# Fetches under way, so requests that arrive together share one. A chart
# asks for its candles and its indicators at the same moment, and both need
# the same bars; without this each would go to Alpaca for them. Keyed by the
# running loop too: a task cannot be awaited from another one.
_inflight: dict[tuple, asyncio.Task] = {}


async def _shared_fetch(key: tuple, fetch) -> list:
    key = (id(asyncio.get_running_loop()), *key)
    task = _inflight.get(key)
    if task is None:
        task = asyncio.ensure_future(fetch())
        _inflight[key] = task

        def _done(finished: asyncio.Task) -> None:
            _inflight.pop(key, None)
            if not finished.cancelled():
                finished.exception()  # marks it retrieved if every waiter left

        task.add_done_callback(_done)
    # Shielded: one caller going away must not cancel the other's fetch.
    return await asyncio.shield(task)


@dataclass
class _MinuteEntry:
    start: datetime
    full_at: float  # when the whole window was last fetched
    fetched_at: float  # when its newest bars were
    bars: list  # as the feed sent them
    trimmed: list  # without stray prints: what callers get


# The chart's default minute window, per (symbol, feed). Ten sessions of a
# liquid name are over 10,000 bars in several pages, and all but the last
# few minutes are the same on every load.
_minute_cache: dict[tuple, _MinuteEntry] = {}
# Full Bar objects, ten sessions of them: a couple of dozen megabytes for a
# name that trades all night, so only the charts being switched between.
_MINUTE_MAX_ENTRIES = 12
# Within this the cached window is handed out as it is.
_MINUTE_FRESH_SECONDS = 2.0
# Re-read behind the newest bar held: that bar may have been fetched while
# its minute was still running, and late prints revise the ones before it.
_MINUTE_OVERLAP = timedelta(minutes=15)
# Corrections older than the overlap are picked up by a full re-read.
_MINUTE_FULL_REFRESH_SECONDS = 1800.0
# One stretch of extended hours fits: 04:00 to the bell is 330 minutes.
_STREAM_CONTEXT_BARS = 360


async def _fetch_minute_bars(clients: AlpacaClients, symbol: str, start: datetime) -> list:
    request = StockBarsRequest(
        symbol_or_symbols=symbol,
        timeframe=TimeFrame.Minute,
        start=start,
        feed=clients.feed,
        adjustment=Adjustment.RAW,
    )
    bar_set = await asyncio.to_thread(clients.data.get_stock_bars, request)
    return bar_set.data.get(symbol, [])


async def _cached_minute_window(clients: AlpacaClients, symbol: str) -> list:
    key = (symbol, clients.feed)
    start = intraday_chart_lookback_start_utc()
    entry = _minute_cache.get(key)
    now = time.monotonic()
    if entry is not None and entry.start == start and entry.bars and now - entry.full_at < _MINUTE_FULL_REFRESH_SECONDS:
        if now - entry.fetched_at < _MINUTE_FRESH_SECONDS:
            return entry.trimmed
        since = max(start, entry.bars[-1].timestamp - _MINUTE_OVERLAP)
        newest = await _fetch_minute_bars(clients, symbol, since)
        # A new list, never an edit of the old one: an earlier caller may
        # still be reading it.
        bars = [b for b in entry.bars if b.timestamp < since] + newest if newest else entry.bars
        # Only the days re-read can change; the trimming goes day by day.
        midnight = datetime.combine(since.astimezone(ET).date(), dt_time(0), tzinfo=ET)
        trimmed = [b for b in entry.trimmed if b.timestamp < midnight] + without_strays(
            [b for b in bars if b.timestamp >= midnight]
        )
        _minute_cache[key] = _MinuteEntry(start, entry.full_at, time.monotonic(), bars, trimmed)
        return trimmed

    bars = await _fetch_minute_bars(clients, symbol, start)
    if key not in _minute_cache and len(_minute_cache) >= _MINUTE_MAX_ENTRIES:
        del _minute_cache[min(_minute_cache, key=lambda k: _minute_cache[k].fetched_at)]
    fetched = time.monotonic()
    trimmed = await asyncio.to_thread(without_strays, bars)
    _minute_cache[key] = _MinuteEntry(start, fetched, fetched, bars, trimmed)
    return trimmed


def cached_minutes(symbol: str, feed) -> list:
    """The newest minutes a chart load left in the cache, as the feed sent
    them, for the stream to judge its next bar by. Fetches nothing."""
    entry = _minute_cache.get((symbol, feed))
    return entry.bars[-_STREAM_CONTEXT_BARS:] if entry is not None else []


async def get_intraday_minute_bars(clients: AlpacaClients, symbol: str, start: datetime | None = None) -> list:
    """Minute bars for the last few trading sessions (premarket open through
    now) by default, used both to render chart history on widget-open and
    to seed the VWAP/EMA accumulators so those lines are continuous instead
    of starting flat. `start` overrides that default -- e.g. to reach back
    to a specific historical session instead (see routers/symbols.py's
    `around` query param, used when a Dash backtest pick's chart needs to
    show a moment further back than the default window covers).

    Stray prints outside the regular session are trimmed (see stray_prints).

    The default window is cached: a repeat load fetches only the newest
    bars. The list returned is shared -- read it, do not change it.
    """
    if start is not None:
        return await asyncio.to_thread(without_strays, await _fetch_minute_bars(clients, symbol, start))
    return await _shared_fetch(
        ("1Min", symbol, clients.feed), lambda: _cached_minute_window(clients, symbol)
    )


async def get_option_minute_bars(clients: AlpacaClients, symbol: str, start: datetime | None = None) -> list:
    """Minute bars of one option contract (OCC symbol) over the same window
    the stock chart uses -- the premium chart. Options have no premarket
    session, so the earliest bars of each day start at 09:30 ET."""
    request = OptionBarsRequest(
        symbol_or_symbols=symbol,
        timeframe=TimeFrame.Minute,
        start=start or intraday_chart_lookback_start_utc(),
    )
    bar_set = await asyncio.to_thread(clients.options.get_option_bars, request)
    return bar_set.data.get(symbol, [])


async def get_option_historical_bars(clients: AlpacaClients, symbol: str, timeframe_key: str) -> list:
    """Native-resolution bars of an option contract for one of
    HISTORICAL_TIMEFRAMES' keys. A contract lives weeks to months, so the
    lookbacks are far longer than needed; Alpaca simply returns what exists.
    No split adjustment -- contracts are adjusted by re-symbolling."""
    alpaca_timeframe, lookback = HISTORICAL_TIMEFRAMES[timeframe_key]
    request = OptionBarsRequest(
        symbol_or_symbols=symbol,
        timeframe=alpaca_timeframe,
        start=datetime.now(timezone.utc) - lookback,
    )
    bar_set = await asyncio.to_thread(clients.options.get_option_bars, request)
    return bar_set.data.get(symbol, [])


# In-process TTL cache for get_historical_bars, keyed by (symbol,
# timeframe). Every chart load fetches weekly+monthly+hourly bars for its
# indicator anchors on top of the bars actually displayed, and those anchors
# barely move intraday -- an hourly bar gains one candle per hour, a monthly
# one per month. Re-fetching them per click was measured as roughly a third
# of the /bars endpoint's latency (~0.5-1s of the 2-4s total).
#
# 180 seconds bounds the cost of the trade-off: on a chart *displaying* one
# of these timeframes the newest candle can render up to three minutes
# stale, which matches how those views are already fed (useHistoricalBars is
# a one-shot fetch with no live ticks). Deliberately not the scripts' disk
# cache (bar_cache): that persists multi-week fetches across runs; this
# holds a few dozen small lists for the life of the process.
_HISTORICAL_TTL_SECONDS = 180.0
# Visited charts, not the universe: a bound so an automation clicking
# through thousands of symbols cannot grow the dict without limit. Eviction
# is oldest-entry-first, which for a TTL cache is also closest-to-expiry.
_HISTORICAL_MAX_ENTRIES = 512
_historical_cache: dict[tuple[str, str], tuple[float, list]] = {}


def _historical_cache_get(symbol: str, timeframe_key: str) -> list | None:
    entry = _historical_cache.get((symbol, timeframe_key))
    if entry is None:
        return None
    fetched_at, bars = entry
    if time.monotonic() - fetched_at > _HISTORICAL_TTL_SECONDS:
        return None
    return bars


def _historical_cache_put(symbol: str, timeframe_key: str, bars: list) -> None:
    if len(_historical_cache) >= _HISTORICAL_MAX_ENTRIES:
        oldest = min(_historical_cache, key=lambda key: _historical_cache[key][0])
        del _historical_cache[oldest]
    _historical_cache[(symbol, timeframe_key)] = (time.monotonic(), bars)


def _history_window(timeframe_key: str, until: date | None) -> tuple[datetime, datetime | None]:
    """(start, end) of a history fetch. `until` is a replayed ET date: the
    same lookback, counted back from the end of that day instead of now."""
    lookback = HISTORICAL_TIMEFRAMES[timeframe_key][1]
    if until is None:
        return datetime.now(timezone.utc) - lookback, None
    end = datetime.combine(until + timedelta(days=1), dt_time(0), tzinfo=ET)
    # The feed refuses a range that reaches past now (a replay of today).
    return end - lookback, end if end <= datetime.now(timezone.utc) else None


async def get_historical_bars(
    clients: AlpacaClients, symbol: str, timeframe_key: str, until: date | None = None
) -> list:
    """Native-resolution historical bars for one of HISTORICAL_TIMEFRAMES'
    keys (1Hour/4Hour/1Day/1Week/1Month). No VWAP -- it's not a
    same-session concept once a bar spans more than one session.

    Split-adjusted, unlike the intraday fetches above. These windows run to
    two years, long enough to span corporate actions, and unadjusted prices
    across one are not a chart -- they are two charts drawn on one axis.
    IPST is the case that surfaced it: two 1-for-20 reverse splits inside a
    year (2025-11-05 and 2026-04-23) put ~19x vertical cliffs in the daily
    view, 0.284 to 5.33 overnight, with every bar before the older split
    reading 400x too low. Nothing about that is a price move.

    The intraday fetches stay RAW deliberately: they cover a few sessions,
    so a split inside the window is rare, and the live websocket pushes
    unadjusted trades -- adjusting the backfill but not the stream would put
    a step at the join between them. get_daily_bars_multi and
    get_5m_bars_multi already use SPLIT for the same reason this one now
    does.

    `until`: the history as a replay of that date needs it, the whole day
    included -- the caller clips it to the replay clock.
    """
    cache_key = timeframe_key if until is None else f"{timeframe_key}@{until}"
    cached = _historical_cache_get(symbol, cache_key)
    if cached is not None:
        return cached
    return await _shared_fetch(
        (cache_key, symbol), lambda: _fetch_historical_bars(clients, symbol, timeframe_key, cache_key, until)
    )


async def _fetch_historical_bars(
    clients: AlpacaClients, symbol: str, timeframe_key: str, cache_key: str, until: date | None
) -> list:
    alpaca_timeframe, _ = HISTORICAL_TIMEFRAMES[timeframe_key]
    start, end = _history_window(timeframe_key, until)
    request = StockBarsRequest(
        symbol_or_symbols=symbol,
        timeframe=alpaca_timeframe,
        start=start,
        end=end,
        feed=clients.feed,
        adjustment=Adjustment.SPLIT,
    )
    bar_set = await asyncio.to_thread(clients.data.get_stock_bars, request)
    bars = bar_set.data.get(symbol, [])
    # The cached list is handed to every later caller as-is -- callers read
    # bars, they do not own them.
    _historical_cache_put(symbol, cache_key, bars)
    return bars


async def get_5m_bars_through(clients: AlpacaClients, symbol: str, day: date, lookback_days: int = 45) -> list:
    """5-minute bars of `day` (an ET date) and the `lookback_days` before it.
    The days before are cached like the other history; `day` itself only once
    it is over, so a running session is always read fresh."""
    midnight = datetime.combine(day, dt_time(0), tzinfo=ET)
    over = midnight + timedelta(days=1) <= datetime.now(timezone.utc)

    async def fetch(start: datetime, end: datetime | None) -> list:
        request = StockBarsRequest(
            symbol_or_symbols=symbol,
            timeframe=MOMENTUM_BAR_TIMEFRAME,
            start=start,
            end=end,
            feed=clients.feed,
            adjustment=Adjustment.SPLIT,
        )
        bar_set = await asyncio.to_thread(clients.data.get_stock_bars, request)
        return bar_set.data.get(symbol, [])

    async def cached(key: str, start: datetime, end: datetime) -> list:
        hit = _historical_cache_get(symbol, key)
        if hit is not None:
            return hit

        async def load() -> list:
            # `end` is inclusive at the feed.
            bars = [b for b in await fetch(start, end) if b.timestamp < end]
            _historical_cache_put(symbol, key, bars)
            return bars

        return await _shared_fetch((key, symbol), load)

    before, own = await asyncio.gather(
        cached(f"5Min<{day}", midnight - timedelta(days=lookback_days), midnight),
        cached(f"5Min@{day}", midnight, midnight + timedelta(days=1)) if over else fetch(midnight, None),
    )
    return before + own


async def get_intraday_minute_bars_multi(
    clients: AlpacaClients, symbols: list[str]
) -> dict[str, list]:
    """Same as `get_intraday_minute_bars` but for several symbols in one
    request -- used to compute session VWAP for a batch of scanner
    candidates without firing one HTTP call per symbol. Only looks back 1
    session: SessionVwapState resets on every calendar-date change anyway,
    so extra prior days would just be replayed and discarded, and trade-idea
    generation only cares about *today's* VWAP.
    """
    if not symbols:
        return {}
    request = StockBarsRequest(
        symbol_or_symbols=symbols,
        timeframe=TimeFrame.Minute,
        start=intraday_chart_lookback_start_utc(sessions=1),
        feed=clients.feed,
        adjustment=Adjustment.RAW,
    )
    bar_set = await asyncio.to_thread(clients.data.get_stock_bars, request)
    return dict(bar_set.data)


async def get_intraday_5m_bars_multi(clients: AlpacaClients, symbols: list[str]) -> dict[str, list]:
    """Same as get_intraday_minute_bars_multi but at MOMENTUM_BAR_TIMEFRAME
    (5-minute) resolution -- feeds the live momentum alarm (see
    app.scanners.momentum_cache), not the AI-trade-idea VWAP/momentum
    context, which stays on 1-minute bars via get_intraday_minute_bars_multi.
    """
    if not symbols:
        return {}
    request = StockBarsRequest(
        symbol_or_symbols=symbols,
        timeframe=MOMENTUM_BAR_TIMEFRAME,
        start=intraday_chart_lookback_start_utc(sessions=1),
        feed=clients.feed,
        adjustment=Adjustment.RAW,
    )
    bar_set = await asyncio.to_thread(clients.data.get_stock_bars, request)
    return dict(bar_set.data)


async def get_daily_bars_multi(
    clients: AlpacaClients, symbols: list[str], lookback_days: int = 14
) -> dict[str, list]:
    """Daily bars for several symbols in one request -- used to compute
    multi-day continuation context (e.g. "3rd straight up day") for trade
    idea candidates, and as the closed-market scanner fallback's source of
    prev_close/last_close (see app.scanners.latest_session). `lookback_days`
    is calendar days, not trading days, so the default of 14 comfortably
    covers the ~9-10 trading days needed for a 5-day-window continuation
    signal even across a long weekend.

    adjustment=SPLIT (not the RAW every other bars call here uses): unlike
    the live snapshot endpoint (StockSnapshotRequest, no adjustment option
    at all -- see ScannerEngine._refresh_split_ratios for how that path is
    corrected instead), the historical bars endpoint can just be asked for
    already-adjusted closes directly. Without this, a stock that reverse-
    split shows a nonsensical multi-thousand-percent single-day "move"
    here whenever the split falls inside the lookback window -- both for
    the scanner fallback's gap% and for trade-idea continuation signals
    (a split would otherwise look like an enormous, fake "up" or "down"
    day). Deliberately SPLIT, not ALL: a dividend's ex-date price dip is a
    real traded price, not a share-count artifact, so it shouldn't be
    smoothed away here the way a split's share-count discontinuity should.
    """
    if not symbols:
        return {}
    request = StockBarsRequest(
        symbol_or_symbols=symbols,
        timeframe=TimeFrame.Day,
        start=datetime.now(timezone.utc) - timedelta(days=lookback_days),
        feed=clients.feed,
        adjustment=Adjustment.SPLIT,
    )
    bar_set = await asyncio.to_thread(clients.data.get_stock_bars, request)
    return dict(bar_set.data)


async def get_5m_bars_multi(
    clients: AlpacaClients, symbols: list[str], lookback_days: int = 30
) -> dict[str, list]:
    """MOMENTUM_BAR_TIMEFRAME (5-minute) bars for several symbols over an
    explicit multi-week/month calendar-day lookback -- unlike
    get_intraday_5m_bars_multi (hard-coded to 1 session, for seeding
    today's live momentum alarm), this is for historical backtesting (see
    app.scanners.momentum_backtest) over weeks of history. Alpaca
    paginates internally for a range this large; a multi-week,
    multi-hundred-symbol call can take real wall-clock time (potentially
    minutes, not seconds) -- see app.scanners.bar_cache for why callers
    doing this more than once should go through its disk cache instead of
    calling this directly every time.

    adjustment=SPLIT, same reasoning as get_daily_bars_multi: a split
    inside the lookback window would otherwise show as a nonsensical
    single-bar price discontinuity.
    """
    if not symbols:
        return {}
    request = StockBarsRequest(
        symbol_or_symbols=symbols,
        timeframe=MOMENTUM_BAR_TIMEFRAME,
        start=datetime.now(timezone.utc) - timedelta(days=lookback_days),
        feed=clients.feed,
        adjustment=Adjustment.SPLIT,
    )
    bar_set = await asyncio.to_thread(clients.data.get_stock_bars, request)
    return dict(bar_set.data)


# The hour frames as TradingView's RTH chart builds them (and LuxAlgo's
# Strat reads them): regular session only, the first candle opening at the
# bell. Alpaca's own 1Hour/4Hour bars start on the clock hour and include
# the extended hours -- a 09:00 hour that is half premarket -- so these are
# bucketed here from 30-minute bars, which do align on 09:30. Hours per
# candle in 30-minute bars: 1h = 2 (09:30, 10:30 ... 15:30, the last one
# half an hour), 4h = 8 (09:30 and 13:30). An early close cuts the
# session's last candle short.
RTH_SESSION_TIMEFRAMES: dict[str, int] = {"1Hour": 2, "4Hour": 8}
_HALF_HOUR = TimeFrame(30, TimeFrameUnit.Minute)


@dataclass(frozen=True)
class SessionBar:
    """One regular-session candle -- the attributes the bar consumers read
    off alpaca's Bar."""

    symbol: str
    timestamp: datetime
    open: float
    high: float
    low: float
    close: float
    volume: float
    trade_count: float | None
    vwap: float | None


def bucket_regular_session(
    bars: list, per_candle: int, sessions: dict[date, tuple[datetime, datetime]]
) -> list[SessionBar]:
    """30-minute bars -> candles of `per_candle` of them, counted from each
    session's open; bars outside the regular session are dropped. Pure, for
    the tests: `sessions` is sessions_between's {day: (open, close)} in ET."""
    out: list[SessionBar] = []
    span = timedelta(minutes=30 * per_candle)
    key = None
    group: list = []

    def flush() -> None:
        if not group:
            return
        volume = sum(b.volume for b in group)
        vwaps = [b.vwap for b in group]
        vwap = (
            sum(v * b.volume for v, b in zip(vwaps, group)) / volume
            if volume and all(v is not None for v in vwaps)
            else None
        )
        counts = [b.trade_count for b in group]
        out.append(
            SessionBar(
                symbol=group[0].symbol,
                timestamp=key.astimezone(timezone.utc),
                open=group[0].open,
                high=max(b.high for b in group),
                low=min(b.low for b in group),
                close=group[-1].close,
                volume=volume,
                trade_count=sum(counts) if all(c is not None for c in counts) else None,
                vwap=vwap,
            )
        )

    for bar in bars:
        ts = bar.timestamp.astimezone(ET)
        hours = sessions.get(ts.date())
        if hours is None or not (hours[0] <= ts < hours[1]):
            continue
        start = hours[0] + ((ts - hours[0]) // span) * span
        if start != key:
            flush()
            key, group = start, []
        group.append(bar)
    flush()
    return out


def extended_day_only(bars: list) -> list:
    """Bars from 04:00 to 20:00 ET, the day TradingView's extended-hours
    chart shows; the overnight session's are dropped."""
    return [b for b in bars if 4 <= b.timestamp.astimezone(ET).hour < 20]


def extended_hours(sessions: dict[date, tuple[datetime, datetime]]) -> dict[date, tuple[datetime, datetime]]:
    """The same days, each from 04:00 to 20:00 ET."""
    return {
        day: (hours[0].replace(hour=4, minute=0), hours[0].replace(hour=20, minute=0))
        for day, hours in sessions.items()
    }


async def get_rth_session_bars(
    clients: AlpacaClients, symbol: str, timeframe_key: str, extended: bool = False, until: date | None = None
) -> list:
    """1Hour/4Hour candles of the regular session, opening at the bell (see
    RTH_SESSION_TIMEFRAMES), over the same lookback and cache as
    get_historical_bars. `extended` counts them from 04:00 to 20:00 ET
    instead: 4h candles at 04:00, 08:00, 12:00 and 16:00. `until` as there."""
    cache_key = f"{timeframe_key}:{'extended' if extended else 'rth'}" + (f"@{until}" if until else "")
    cached = _historical_cache_get(symbol, cache_key)
    if cached is not None:
        return cached
    return await _shared_fetch(
        (cache_key, symbol), lambda: _fetch_rth_session_bars(clients, symbol, timeframe_key, cache_key, extended, until)
    )


async def _fetch_rth_session_bars(
    clients: AlpacaClients, symbol: str, timeframe_key: str, cache_key: str, extended: bool, until: date | None
) -> list:
    start, end = _history_window(timeframe_key, until)
    request = StockBarsRequest(
        symbol_or_symbols=symbol,
        timeframe=_HALF_HOUR,
        start=start,
        end=end,
        feed=clients.feed,
        adjustment=Adjustment.SPLIT,
    )
    bar_set = await asyncio.to_thread(clients.data.get_stock_bars, request)
    raw = bar_set.data.get(symbol, [])
    sessions = await asyncio.to_thread(
        sessions_between, start.astimezone(ET).date(), until or datetime.now(ET).date()
    )
    if extended:
        sessions = extended_hours(sessions)
    bars = bucket_regular_session(raw, RTH_SESSION_TIMEFRAMES[timeframe_key], sessions)
    _historical_cache_put(symbol, cache_key, bars)
    return bars
