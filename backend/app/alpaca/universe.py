import asyncio
import logging
import re
from dataclasses import dataclass
from types import SimpleNamespace
from datetime import date, datetime, timedelta, timezone

from alpaca.data.requests import MarketMoversRequest, StockBarsRequest
from alpaca.data.timeframe import TimeFrame
from alpaca.trading.enums import AssetClass, AssetStatus, CorporateActionType
from alpaca.trading.requests import GetAssetsRequest, GetCorporateAnnouncementsRequest
from pydantic import ValidationError

from app.alpaca.client import AlpacaClients
from app.core.config import Settings

logger = logging.getLogger(__name__)

# Major listing venues worth scanning. Alpaca reports OTC/other thin venues
# too, which we deliberately exclude -- they're illiquid and not what "stocks
# in play" scanning is about.
_ALLOWED_EXCHANGES = {"NASDAQ", "NYSE", "ARCA", "NYSEARCA", "AMEX", "BATS"}

# Plain equity tickers only (1-5 uppercase letters). Filters out warrants,
# units, and rights, which trade under suffixed symbols like "ABCW"/"ABC.WS"
# style identifiers and aren't relevant to day-trading scanners.
_PLAIN_TICKER_RE = re.compile(r"^[A-Z]{1,5}$")

# Alpaca's asset_class doesn't distinguish ETFs from individual stocks --
# both are just "us_equity" -- so ETFs are filtered out by a best-effort
# check on the asset's legal name instead. Verified against live Alpaca data
# for a sample of common leveraged/sector ETFs: "ETF" alone catches most
# (e.g. "iShares Russell 2000 ETF", "Direxion Daily ... 3X ETF"), but misses
# ProShares' Ultra/UltraPro line ("ProShares UltraPro QQQ" has no "ETF" in
# the name) and Invesco's QQQ ("Invesco QQQ Trust, Series 1") -- hence the
# extra markers. A day-trading stock scanner is about single-name catalysts
# (earnings, news); a leveraged/inverse ETF moves because its underlying
# index does, which is a different signal and just crowds out real setups.
_ETF_NAME_MARKERS = ("ETF", "PROSHARES", "TRUST, SERIES")


def _looks_like_etf(name: str | None) -> bool:
    if not name:
        return False
    upper = name.upper()
    return any(marker in upper for marker in _ETF_NAME_MARKERS)


# Alpaca's movers screener isn't filtered for security type -- warrants and
# rights show up alongside common stock (e.g. "ANSCW" as a top gainer), and
# their all-letter symbols pass _PLAIN_TICKER_RE, so they need a name check
# same as ETFs do above.
_WARRANT_NAME_MARKERS = ("WARRANT", "RIGHTS", " UNITS")


def _looks_like_warrant(name: str | None) -> bool:
    if not name:
        return False
    upper = name.upper()
    return any(marker in upper for marker in _WARRANT_NAME_MARKERS)


# Symbols per daily-bars request. ~27 sessions each keeps a batch inside one
# 10,000-bar page; at 500 a batch was two full pages, and during market
# hours (measured 2026-11-05) batch after batch hit the 30 s read timeout
# and was dropped -- 500 candidates gone from both pools each time.
_BATCH_SIZE = 200
# A batch that fails is asked for again before it is skipped: a skipped
# batch is a silent hole in the universe.
_BATCH_ATTEMPTS = 3
_RETRY_PAUSE_SECONDS = 2.0
# Batches in flight at once. One at a time, ~64 batches took 4 minutes
# before the open and 15 during a slow market-hours afternoon (2026-11-05),
# each request mostly waiting on Alpaca. A few together cut that without
# coming near the data plan's per-minute limit.
_BATCH_CONCURRENCY = 4
_MOVERS_TOP = 50


@dataclass(frozen=True)
class UniverseSymbol:
    symbol: str
    exchange: str
    prev_close: float
    avg_vol_20d: float
    avg_dollar_vol_20d: float
    # Whether the broker will let this be sold short at all. Roughly half the
    # scannable universe cannot be (measured: 4014 of 7229 candidates are
    # shortable), so it is worth knowing before building a short thesis on a
    # name that can only be bought.
    #
    # Alpaca also reports easy_to_borrow, deliberately not carried: measured
    # against the full active-asset list the two agree on all but a single
    # symbol (5276 shortable vs 5277 easy-to-borrow, and nothing shortable
    # that is not also borrowable), so a second field would say the same
    # thing twice. Note this is the broker's *static* flag, not a live
    # locate -- borrow can still fail at order time.
    shortable: bool = False


def _chunk(items: list[str], size: int) -> list[list[str]]:
    return [items[i : i + size] for i in range(0, len(items), size)]


def _fetch_active_equity_assets(clients: AlpacaClients) -> list:
    """Every active US equity, as the SDK's Asset objects -- or, when the
    SDK refuses the list, as plain stand-ins with the same fields.

    alpaca-py validates `exchange` against a closed enum, so one asset on a
    venue the installed SDK has never heard of fails the whole list: from
    2026-11 Alpaca reports listings on TXSE (the Texas Stock Exchange), and
    every universe build since came back empty -- no scanner pool, and an
    options screener with "nothing to screen". The raw list is read instead,
    with the exchange kept as a string; a venue outside _ALLOWED_EXCHANGES is
    dropped by the callers' own filter like OTC always was.
    """
    request = GetAssetsRequest(asset_class=AssetClass.US_EQUITY, status=AssetStatus.ACTIVE)
    try:
        return clients.trading.get_all_assets(request)
    except ValidationError as exc:
        logger.warning("Asset list failed SDK validation (%s) -- reading it raw", exc.errors()[0].get("msg"))
    raw = clients.trading.get("/assets", request.to_request_fields())
    return [
        SimpleNamespace(
            symbol=row.get("symbol") or "",
            name=row.get("name"),
            tradable=bool(row.get("tradable")),
            shortable=bool(row.get("shortable")),
            exchange=SimpleNamespace(value=row.get("exchange") or ""),
        )
        for row in raw or []
    ]


@dataclass(frozen=True)
class SymbolSuggestion:
    symbol: str
    # None only via the narrower build_universe fallback (see
    # routers.symbols.search_symbols) -- UniverseSymbol carries no name.
    name: str | None
    exchange: str


async def list_active_equity_symbols(clients: AlpacaClients) -> list[SymbolSuggestion]:
    """All plain-ticker, major-exchange active symbols -- including ETFs and
    anything outside the scanner's price/volume band -- for the watchlist's
    add-symbol autocomplete.

    build_universe's own result deliberately excludes both an ETF (see
    _looks_like_etf) and anything outside settings.universe_min/max_price:
    neither belongs in a day-trading scanner, but either is a completely
    normal thing to want on a personal watchlist (SPY, AAPL). Startup calls
    suggestions_from_assets on the asset list it already holds instead (see
    universe_snapshot.build).

    Carries name/exchange (not just the bare symbol) so the suggestion
    dropdown can show "Apple Inc. -- NASDAQ" next to "AAPL" -- disambiguating
    a ticker from memory alone is exactly what a search-as-you-type box is
    for.
    """
    return suggestions_from_assets(await asyncio.to_thread(_fetch_active_equity_assets, clients))


def suggestions_from_assets(assets: list) -> list[SymbolSuggestion]:
    return sorted(
        (
            SymbolSuggestion(symbol=a.symbol, name=a.name, exchange=a.exchange.value)
            for a in assets
            if a.tradable and a.exchange.value in _ALLOWED_EXCHANGES and _PLAIN_TICKER_RE.match(a.symbol)
        ),
        key=lambda s: s.symbol,
    )


@dataclass(frozen=True)
class Universes:
    """The two pools the one bar pass produces.

    `scanner` is what it always was. `options` is a wider, separate pool for
    the options screener: a different price band and ETFs kept, because the
    names an option is written on and the names an intraday catalyst scanner
    wants barely overlap. Built here rather than on its own because the
    expensive part -- twenty daily bars for every tradable US equity -- is
    already being paid for, and a second pass would double a startup that
    already takes a minute and a half.
    """

    scanner: dict[str, UniverseSymbol]
    options: dict[str, UniverseSymbol]
    # False when a batch of symbols was given up on: the pools have holes.
    complete: bool = True


async def build_universe(clients: AlpacaClients, settings: Settings) -> dict[str, UniverseSymbol]:
    """The scanner's pool alone -- see build_universes."""
    return (await build_universes(clients, settings)).scanner


async def _bars_for_batch(clients: AlpacaClients, batch: list[str], start: datetime):
    """One batch's daily bars, retried before it is given up on."""
    for attempt in range(1, _BATCH_ATTEMPTS + 1):
        try:
            return await asyncio.to_thread(
                clients.data.get_stock_bars,
                StockBarsRequest(
                    symbol_or_symbols=batch,
                    timeframe=TimeFrame.Day,
                    start=start,
                    # No limit: alpaca-py reads it as the total across the
                    # whole batch, not per symbol, and the bars come back
                    # in symbol order -- 20 x 500 against ~27 sessions each
                    # cut off the alphabetical last quarter of every batch
                    # (no XOM, WMT or UBER in either pool). Pagination
                    # fetches the rest.
                    feed=clients.feed,
                ),
            )
        except Exception:
            if attempt == _BATCH_ATTEMPTS:
                logger.exception(
                    "Failed fetching daily bars for a universe batch (%d symbols, %s..%s), skipping it",
                    len(batch),
                    batch[0],
                    batch[-1],
                )
                return None
            logger.warning("Daily bars for a universe batch failed (attempt %d), retrying", attempt, exc_info=True)
            await asyncio.sleep(_RETRY_PAUSE_SECONDS * attempt)
    return None


async def build_universes(clients: AlpacaClients, settings: Settings, assets: list | None = None) -> Universes:
    """Build both pools of symbols from one pass over the daily bars.

    Two passes: (1) list all tradable US equities and cheaply filter by
    exchange/ticker shape, (2) pull 20 daily bars per candidate to compute
    average volume/dollar-volume, then filter by price range and liquidity
    and cap the result so the scanner engine's snapshot-polling loop stays
    within Alpaca's rate limits. `assets` spares the first when the caller
    already has the list.
    """
    # alpaca-py is a blocking/requests-based SDK -- offload to a thread so
    # this startup call doesn't stall the event loop for other requests.
    if assets is None:
        assets = await asyncio.to_thread(_fetch_active_equity_assets, clients)

    # One candidate list for both pools: ETFs are carried through the bar
    # pass and dropped from the scanner's pool at the end, so SPY and IWM
    # reach the options screener without a second fetch.
    tradable = [
        a
        for a in assets
        if a.tradable and a.exchange.value in _ALLOWED_EXCHANGES and _PLAIN_TICKER_RE.match(a.symbol)
    ]
    is_etf = {a.symbol: _looks_like_etf(a.name) for a in tradable}
    candidates = [a.symbol for a in tradable]
    exchange_by_symbol = {a.symbol: a.exchange.value for a in assets}
    shortable_by_symbol = {a.symbol: bool(a.shortable) for a in assets}
    logger.info("Universe candidates after exchange/ticker filter: %d", len(candidates))

    start = datetime.now(timezone.utc) - timedelta(days=40)
    universe: dict[str, UniverseSymbol] = {}
    options: dict[str, UniverseSymbol] = {}

    gate = asyncio.Semaphore(_BATCH_CONCURRENCY)

    async def fetch(batch: list[str]):
        async with gate:
            return await _bars_for_batch(clients, batch, start)

    # Gathered in batch order, so the pools come out as they did one at a time.
    bar_sets = await asyncio.gather(*(fetch(batch) for batch in _chunk(candidates, _BATCH_SIZE)))
    for bar_set in bar_sets:
        if bar_set is None:
            continue

        for symbol, bars in bar_set.data.items():
            # 40 calendar days hold ~27 sessions; the averages are 20-day.
            bars = bars[-20:]
            if not bars:
                continue
            prev_close = bars[-1].close
            if prev_close <= 0:
                continue
            avg_vol_20d = sum(b.volume for b in bars) / len(bars)
            avg_dollar_vol_20d = avg_vol_20d * prev_close

            entry = UniverseSymbol(
                symbol=symbol,
                exchange=exchange_by_symbol.get(symbol, ""),
                prev_close=prev_close,
                avg_vol_20d=avg_vol_20d,
                avg_dollar_vol_20d=avg_dollar_vol_20d,
                # Missing from the asset list means "not known to be
                # shortable", and the conservative reading of that is False:
                # the marker this drives must never claim a borrow that was
                # never confirmed.
                shortable=shortable_by_symbol.get(symbol, False),
            )

            if (
                settings.universe_min_price <= prev_close <= settings.universe_max_price
                and avg_vol_20d >= settings.universe_min_avg_volume
                and not is_etf.get(symbol, False)
            ):
                universe[symbol] = entry
            if (
                settings.options_universe_min_price <= prev_close <= settings.options_universe_max_price
                and avg_dollar_vol_20d >= settings.options_universe_min_dollar_volume
                and (settings.options_universe_etfs or not is_etf.get(symbol, False))
            ):
                options[symbol] = entry

    scanner_pool = _top_by_dollar_volume(universe, settings.max_universe_size)
    options_pool = _top_by_dollar_volume(options, settings.max_options_universe_size)
    logger.info(
        "Universe built: %d scanner symbols (capped at %d), %d options symbols (capped at %d)",
        len(scanner_pool),
        settings.max_universe_size,
        len(options_pool),
        settings.max_options_universe_size,
    )
    return Universes(
        scanner=scanner_pool, options=options_pool, complete=all(bar_set is not None for bar_set in bar_sets)
    )


def _top_by_dollar_volume(pool: dict[str, UniverseSymbol], cap: int) -> dict[str, UniverseSymbol]:
    ranked = sorted(pool.values(), key=lambda u: u.avg_dollar_vol_20d, reverse=True)[:cap]
    return {u.symbol: u for u in ranked}


async def fetch_movers_backstop(
    clients: AlpacaClients, settings: Settings, existing: dict[str, UniverseSymbol]
) -> dict[str, UniverseSymbol]:
    """Catch today's runners that build_universe()'s trailing-volume filter
    structurally can't see.

    build_universe() only admits symbols with strong *trailing* 20-day
    average volume, so a normally-quiet stock that explodes today on a
    catalyst -- the classic day-trading setup -- never enters the polled
    universe, no matter how big it moves. Alpaca's movers screener reflects
    the live tape instead of trailing history, so calling this periodically
    (see ScannerEngine.run_loop) surfaces those names mid-day. Candidates go
    through the same price/exchange/ticker-shape/ETF filters as
    build_universe(), plus a warrant/rights name check the screener doesn't
    apply itself.
    """
    try:
        movers = await asyncio.to_thread(
            clients.screener.get_market_movers, MarketMoversRequest(top=_MOVERS_TOP)
        )
    except Exception:
        logger.exception("Movers backstop request failed")
        return {}

    candidates = {
        m.symbol: m
        for m in (*movers.gainers, *movers.losers)
        if m.symbol not in existing
        and _PLAIN_TICKER_RE.match(m.symbol)
        and settings.universe_min_price <= m.price <= settings.universe_max_price
    }
    if not candidates:
        return {}

    # symbol -> (exchange, shortable), both read off the same asset lookup.
    qualified: dict[str, tuple[str, bool]] = {}
    for symbol in candidates:
        try:
            asset = await asyncio.to_thread(clients.trading.get_asset, symbol)
        except Exception:
            continue
        if (
            asset.tradable
            and asset.exchange.value in _ALLOWED_EXCHANGES
            and not _looks_like_etf(asset.name)
            and not _looks_like_warrant(asset.name)
        ):
            qualified[symbol] = (asset.exchange.value, bool(asset.shortable))

    if not qualified:
        return {}

    start = datetime.now(timezone.utc) - timedelta(days=40)
    try:
        bar_set = await asyncio.to_thread(
            clients.data.get_stock_bars,
            StockBarsRequest(
                symbol_or_symbols=list(qualified),
                timeframe=TimeFrame.Day,
                start=start,
                limit=20 * len(qualified),
                feed=clients.feed,
            ),
        )
    except Exception:
        logger.exception("Movers backstop bar fetch failed")
        return {}

    result: dict[str, UniverseSymbol] = {}
    for symbol, (exchange, shortable) in qualified.items():
        mover = candidates[symbol]
        bars = bar_set.data.get(symbol, [])
        # New listings may have little or no daily-bar history yet -- fall
        # back to 0 rather than skipping, since the mover itself is still a
        # legitimate signal even without an rvol baseline (rvol just reads
        # as 0 downstream, see formulas.rvol).
        avg_vol_20d = sum(b.volume for b in bars) / len(bars) if bars else 0.0
        # Prefer the real daily-bar close over mover.price - mover.change:
        # the screener's own price/change fields can be stale for the thin,
        # normally-quiet names this backstop specifically exists to catch
        # (see this function's docstring), and a stale value here silently
        # becomes ScannerRow.last_price via formulas.resolve_last_price's
        # last-resort fallback to prev_close whenever the live snapshot
        # hasn't printed a trade or daily bar for the symbol yet -- observed
        # in practice as implausible 10-40x "moves" once a real trade
        # finally came through on a later poll. Only fall back to the
        # screener's own math when there's no bar history at all (a listing
        # too new for build_universe's 40-day window either).
        prev_close = bars[-1].close if bars else (mover.price - mover.change)
        result[symbol] = UniverseSymbol(
            symbol=symbol,
            exchange=exchange,
            prev_close=prev_close,
            avg_vol_20d=avg_vol_20d,
            avg_dollar_vol_20d=avg_vol_20d * mover.price,
            shortable=shortable,
        )

    logger.info("Movers backstop qualified %d new symbol(s): %s", len(result), sorted(result))
    return result


async def fetch_split_ratios(clients: AlpacaClients, lookback_days: int = 7) -> dict[str, tuple[float, date]]:
    """Symbol -> (multiplier, ex_date) to rescale a stale prev_close so
    it's comparable to today's price, for every stock split in the last
    `lookback_days` days.

    Alpaca's snapshot endpoint (StockSnapshotRequest, what the live poll
    loop uses for previous_daily_bar.close) has no split-adjustment option
    -- unlike the historical bars endpoint's `adjustment` param, there's no
    way to ask it for an already-adjusted prev_close. Observed in practice:
    a stock that reverse-splits shows a nonsensical multi-thousand-percent
    "gap" (e.g. TNON's 2026-08-10 1-for-35 reverse split: prev_close
    $0.1316 vs. a real price near $6 -- a +4600% "move" that's actually
    close to flat once rescaled: $0.1316 * 35 = ~$4.61) for as long as
    prev_close still comes from a session before the split.

    The caller (ScannerEngine._compute_rows) is the one that decides
    *whether* a given ratio actually applies to a given prev_close, by
    comparing the returned ex_date against that snapshot's own
    previous_daily_bar date -- not this function, and deliberately not
    keyed to "today": the market can be closed for hours (evenings,
    weekends) while the calendar date has already rolled over, during
    which previous_daily_bar still lags the split by more than a single
    calendar day. A week-wide lookback comfortably covers that gap
    (weekends, holidays, and this cache's own refresh cadence) without the
    caller needing to special-case any of it -- it just needs to know each
    split's ex_date, in a window definitely wider than any believable
    gap between two consecutive sessions.

    old_rate/new_rate is the correct multiplier for both directions: a
    2-for-1 forward split (old_rate=1, new_rate=2) halves prev_close
    (1/2 = 0.5); a 1-for-35 reverse split (old_rate=35, new_rate=1)
    multiplies it by 35.

    One market-wide query (not per-symbol) -- splits are rare enough
    across the whole market (order of ~10/day) that this is cheap
    regardless of universe size, unlike a per-symbol lookup would be.
    """
    today = datetime.now(timezone.utc).date()
    try:
        request = GetCorporateAnnouncementsRequest(
            ca_types=[CorporateActionType.SPLIT],
            since=today - timedelta(days=lookback_days),
            until=today,
        )
        announcements = await asyncio.to_thread(clients.trading.get_corporate_announcements, request)
    except Exception:
        logger.exception("Corporate announcements (split) fetch failed")
        return {}

    ratios: dict[str, tuple[float, date]] = {}
    for a in announcements:
        if not a.target_symbol or not a.ex_date or not a.old_rate or not a.new_rate:
            continue
        ratios[a.target_symbol] = (a.old_rate / a.new_rate, a.ex_date)

    if ratios:
        logger.info("Split adjustments (last %d days): %s", lookback_days, ratios)
    return ratios


@dataclass(frozen=True)
class MergerAction:
    """One target symbol's active merger corporate action, structured
    (Alpaca-confirmed) rather than inferred from a headline's wording --
    see app.ai.trade_ideas' merger_activity payload field for why that
    distinction matters to the trade-ideas prompt.
    """

    acquirer_symbol: str | None
    # "merger_update" | "merger_completion" | "cash" | "stock" | "" (unset)
    sub_type: str
    # Per-share cash terms; None for a stock-for-stock deal.
    cash_consideration: float | None
    announced_date: date | None
    effective_date: date | None


async def fetch_merger_actions(clients: AlpacaClients, lookback_days: int = 90) -> dict[str, MergerAction]:
    """Symbol -> its most recent merger corporate action announced in the
    last `lookback_days` days -- independent from fetch_split_ratios above
    rather than a generalization of it: a merger situation can stay live
    for months between announcement and completion, a much wider window
    than the 7-day one that function needs to bound a prev_close rescale,
    and coupling the two would force a single shared lookback for two
    unrelated concerns.

    One market-wide query, same reasoning as fetch_split_ratios: mergers
    are rare enough across the whole market that this is cheap regardless
    of universe size. When a symbol has more than one announcement in the
    window (e.g. an update following the original announcement), the most
    recently declared one wins -- iteration order is whatever Alpaca
    returns, so this doesn't assume it's chronological.
    """
    today = datetime.now(timezone.utc).date()
    try:
        request = GetCorporateAnnouncementsRequest(
            ca_types=[CorporateActionType.MERGER],
            since=today - timedelta(days=lookback_days),
            until=today,
        )
        announcements = await asyncio.to_thread(clients.trading.get_corporate_announcements, request)
    except Exception:
        logger.exception("Corporate announcements (merger) fetch failed")
        return {}

    actions: dict[str, MergerAction] = {}
    for a in announcements:
        if not a.target_symbol:
            continue
        existing = actions.get(a.target_symbol)
        if existing and existing.announced_date and a.declaration_date and a.declaration_date < existing.announced_date:
            continue
        actions[a.target_symbol] = MergerAction(
            acquirer_symbol=a.initiating_symbol,
            sub_type=a.ca_sub_type.value if a.ca_sub_type else "",
            cash_consideration=a.cash,
            announced_date=a.declaration_date,
            effective_date=a.ex_date,
        )

    if actions:
        logger.info("Merger actions (last %d days): %s", lookback_days, sorted(actions))
    return actions
