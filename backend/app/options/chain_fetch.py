"""Fetching option chains from Alpaca, and the short-lived cache in front.

Two sources, same as app.market_data.gamma_exposure (which this mirrors):
the trading API's contracts endpoint for identity, open interest and
tradability, and the options data API's chain endpoint for quotes and
greeks. Both always go through the primary (paper) keys -- market data
has no per-account split, only orders do.

The cache exists because the picker polls: every open Options widget
asks for its chain every five seconds, and two widgets on the same symbol
must not double the calls. Contracts change once a day at most, so they
are kept longer than quotes.
"""

import asyncio
import logging
import time
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Awaitable, Callable

from alpaca.data.requests import OptionChainRequest, OptionSnapshotRequest
from alpaca.trading.enums import ContractType
from alpaca.trading.requests import GetOptionContractsRequest

from app.alpaca.client import AlpacaClients
from app.options.chain import (
    Chain,
    ContractMeta,
    ExpiryInfo,
    LegQuote,
    build_chain_rows,
    expiries_from_contracts,
    quote_from_snapshot,
)
from app.options.index_spot import is_index
from app.options.occ import option_roots, try_parse_occ

logger = logging.getLogger(__name__)

# How far out the picker offers expiries, and how far either side of spot
# the strike band reaches. ±10% of spot is ~40 strikes a side on SPY, a
# full screen; single names with $1 strikes are bounded the same way.
CHAIN_DAYS_AHEAD = 60
STRIKE_PCT_RANGE = 0.10
# ...but a percentage alone collapses on a cheap name: 10 % of a $12 stock
# is $1.20 either side, which on $0.50 strikes is the five rows around the
# money and nothing to build a spread from. A floor in dollars, applied per
# side alongside the percentage, restores a usable chain there and changes
# nothing above $50 (10 % of which is already $5).
STRIKE_MIN_RANGE = 5.0
# The widths the reader may ask for. ±10 % is the default and what every
# poll costs; the wider ones exist for the spread builder, where a condor's
# wings sit far outside anything the picker shows -- asked for per symbol
# rather than paid for on every chain, since ±50 % on a $1-strike name is
# several hundred strikes a side fetched on every poll.
STRIKE_WIDTHS: tuple[float, ...] = (0.10, 0.25, 0.50)
# The far strip, fetched only when asked for and only for the window asked
# for (a playbook's LEAPS window, the one expiry a ticket loads): the
# expiries beyond the picker's, with a strike band that reaches the deep
# in-the-money calls a long-dated call is bought at (a 0.80 delta call a
# year out sits some 15 % below the spot) and does not waste pages above
# the spot. A liquid name lists thousands of far contracts; the window
# keeps the fetch to a few pages.
FAR_DAYS_AHEAD = 800
FAR_STRIKE_BELOW = 0.35
FAR_STRIKE_ABOVE = 0.05
# The expiry board: every listed expiry out to BOARD_DAYS_AHEAD, learned
# from the contracts in a sliver of strikes around the spot -- one or two
# strikes a side, so a name with weeklies and LEAPS comes back in a page.
# The dates are what the strip draws; a chain is fetched when one is picked.
BOARD_DAYS_AHEAD = 1000
BOARD_STRIKE_PCT = 0.015
_CONTRACTS_PAGE_LIMIT = 1000
_MAX_CONTRACT_PAGES = 20

# An index strip is far denser than a share's: SPX lists an expiry every
# session and a strike every five points, so the picker's ±10 % over 60
# days is some 27,000 contracts -- past the page cap below, and half a
# minute of fetching. Half the band (±5 % at the default, still 370 points
# either side) costs about what SPY's does.
INDEX_WIDTH_SCALE = 0.5

# Shorter than the widget's poll (CHAIN_POLL_MS in useOptionChain.ts), and
# counted from when a fetch *started*. Both were 15 s, counted from the end:
# every second poll then arrived a moment before the entry ran out and was
# handed the same chain again, so prices moved every 30 seconds.
CHAIN_TTL_SECONDS = 4.0
# The day's volume is a second request and moves slowly beside the quotes.
VOLUME_TTL_SECONDS = 30.0
CONTRACTS_TTL_SECONDS = 300.0


def _contract_meta(contract) -> ContractMeta | None:
    parsed = try_parse_occ(getattr(contract, "symbol", None))
    kind = "call" if contract.type == ContractType.CALL else "put"
    expiry = contract.expiration_date
    if isinstance(expiry, str):
        expiry = date.fromisoformat(expiry)
    strike = float(contract.strike_price)
    close_price = getattr(contract, "close_price", None)
    return ContractMeta(
        symbol=contract.symbol,
        underlying=getattr(contract, "underlying_symbol", None) or (parsed.underlying if parsed else ""),
        root=getattr(contract, "root_symbol", None) or (parsed.root if parsed else ""),
        expiry=expiry,
        kind=kind,
        strike=strike,
        open_interest=int(contract.open_interest or 0),
        tradable=bool(getattr(contract, "tradable", True)),
        close_price=float(close_price) if close_price not in (None, "") else None,
    )


def near_width(underlying: str, width: float) -> float:
    """The near strip's band for `underlying` when `width` is asked for."""
    return width * INDEX_WIDTH_SCALE if is_index(underlying) else width


def strike_band(spot: float, below: float = STRIKE_PCT_RANGE, above: float = STRIKE_PCT_RANGE) -> tuple[float, float]:
    """The (low, high) strikes to fetch around `spot`: the given fractions
    either side, each widened to at least STRIKE_MIN_RANGE. The low end is
    kept positive -- a band wider than the spot itself would ask Alpaca for
    strikes at or below zero."""
    low = spot - max(spot * below, STRIKE_MIN_RANGE)
    high = spot + max(spot * above, STRIKE_MIN_RANGE)
    return round(max(low, 0.01), 2), round(high, 2)


async def fetch_contracts(
    clients: AlpacaClients,
    underlying: str,
    expiration_gte: date,
    expiration_lte: date,
    strike_gte: float,
    strike_lte: float,
) -> dict[str, ContractMeta]:
    """Every contract in the window, keyed by symbol. Strike bounds go as
    strings: GetOptionContractsRequest rejects numbers with a pydantic
    string_type error (unlike OptionChainRequest) -- see gamma_exposure."""
    contracts: dict[str, ContractMeta] = {}
    page_token: str | None = None
    for _ in range(_MAX_CONTRACT_PAGES):
        request = GetOptionContractsRequest(
            underlying_symbols=[underlying],
            expiration_date_gte=expiration_gte.isoformat(),
            expiration_date_lte=expiration_lte.isoformat(),
            strike_price_gte=str(strike_gte),
            strike_price_lte=str(strike_lte),
            limit=_CONTRACTS_PAGE_LIMIT,
            page_token=page_token,
        )
        page = await asyncio.to_thread(clients.trading.get_option_contracts, request)
        for contract in page.option_contracts or []:
            meta = _contract_meta(contract)
            if meta is not None:
                contracts[meta.symbol] = meta
        page_token = page.next_page_token
        if not page_token:
            break
    else:
        logger.warning("Contracts for %s cut off after %d pages -- later expiries are missing", underlying, _MAX_CONTRACT_PAGES)
    return contracts


async def fetch_snapshots(
    clients: AlpacaClients, underlying: str, expiry: date, strike_gte: float, strike_lte: float
) -> dict:
    """symbol -> OptionsSnapshot for one expiry. get_option_chain paginates
    internally, so the strike band is what bounds the call. One call per
    root the underlier trades under (see occ.option_roots) -- a share has
    one, an index two."""
    snapshots: dict = {}
    for root in option_roots(underlying):
        request = OptionChainRequest(
            underlying_symbol=root,
            feed=clients.options_feed,
            expiration_date=expiry.isoformat(),
            strike_price_gte=strike_gte,
            strike_price_lte=strike_lte,
        )
        snapshots.update(await asyncio.to_thread(clients.options.get_option_chain, request) or {})
    return snapshots


async def fetch_day_volumes(clients: AlpacaClients, symbols: list[str]) -> dict[str, int]:
    """symbol -> contracts traded in the current session, for a whole
    expiry in one call.

    The snapshot the chain is built from carries open interest and quotes
    but no volume (alpaca-py's OptionsSnapshot drops the daily bar the
    stock snapshot keeps), and a day bar per contract would be hundreds of
    calls. get_option_bars takes the list, so the whole chain costs one
    request -- which is why volume is a chain column and not something the
    screener could afford per symbol.

    Best-effort: a failure leaves the column blank rather than the chain
    unbuilt, since a quote without a volume is still a quote.
    """
    if not symbols:
        return {}
    from alpaca.data.requests import OptionBarsRequest
    from alpaca.data.timeframe import TimeFrame

    request = OptionBarsRequest(
        symbol_or_symbols=symbols,
        timeframe=TimeFrame.Day,
        # Two days back, so a session that has not opened yet still answers
        # with yesterday's rather than with nothing; the newest bar wins.
        start=datetime.now(timezone.utc) - timedelta(days=2),
    )
    try:
        bars = await asyncio.to_thread(clients.options.get_option_bars, request)
    except Exception:
        logger.warning("Option day bars failed for %d contracts", len(symbols), exc_info=True)
        return {}
    out: dict[str, int] = {}
    for symbol, rows in (getattr(bars, "data", None) or {}).items():
        if rows:
            out[str(symbol)] = int(getattr(rows[-1], "volume", 0) or 0)
    return out


async def fetch_leg_quotes(clients: AlpacaClients, symbols: list[str]) -> dict[str, LegQuote]:
    """Fresh quotes for specific contracts -- what a preview or close prices
    from, so it never depends on the picker's cached chain. Open interest is
    unknown here (the snapshot does not carry it) and reads as 0."""
    if not symbols:
        return {}
    request = OptionSnapshotRequest(symbol_or_symbols=symbols, feed=clients.options_feed)
    snapshots = await asyncio.to_thread(clients.options.get_option_snapshot, request)
    out: dict[str, LegQuote] = {}
    for symbol in symbols:
        parsed = try_parse_occ(symbol)
        if parsed is None:
            continue
        meta = ContractMeta(
            symbol=parsed.symbol,
            underlying=parsed.underlying,
            root=parsed.root,
            expiry=parsed.expiry,
            kind=parsed.kind,
            strike=parsed.strike,
            open_interest=0,
            tradable=True,
            close_price=None,
        )
        out[parsed.symbol] = quote_from_snapshot(meta, snapshots.get(symbol))
    return out


SpotFn = Callable[[str], Awaitable[float | None]]


@dataclass
class _Entry:
    fetched_at: float
    value: object


class ChainCache:
    """TTL cache over the two fetches, one asyncio.Lock per key so a burst
    of identical requests (several widgets, one symbol) fetches once."""

    def __init__(self, clients: AlpacaClients, spot_fn: SpotFn, *, now=time.monotonic) -> None:
        self._clients = clients
        self._spot_fn = spot_fn
        self._now = now
        # Keyed by (underlying, width) and (underlying, expiry, width):
        # a wide fetch is a superset of a narrow one, but caching them as
        # one entry would serve the narrow band to the next asker and the
        # wings would silently vanish again.
        self._contracts: dict[tuple[str, float], _Entry] = {}
        self._far: dict[tuple[str, str, str], _Entry] = {}
        self._board: dict[str, _Entry] = {}
        self._chains: dict[tuple[str, str, float], _Entry] = {}
        self._volumes: dict[tuple[str, str, float], _Entry] = {}
        self._locks: dict[object, asyncio.Lock] = {}

    def _lock(self, key) -> asyncio.Lock:
        lock = self._locks.get(key)
        if lock is None:
            lock = self._locks[key] = asyncio.Lock()
        return lock

    async def spot(self, underlying: str) -> float | None:
        """The underlying's last price through the lookup this cache was
        built with (see app.options.quote_source.LiveQuoteSource)."""
        return await self._spot_fn(underlying.upper())

    def invalidate(self, underlying: str) -> None:
        for key in [k for k in self._contracts if k[0] == underlying]:
            self._contracts.pop(key, None)
        for key in [k for k in self._far if k[0] == underlying]:
            self._far.pop(key, None)
        self._board.pop(underlying, None)
        for key in [k for k in self._chains if k[0] == underlying]:
            self._chains.pop(key, None)
        for key in [k for k in self._volumes if k[0] == underlying]:
            self._volumes.pop(key, None)

    async def contracts(
        self, underlying: str, width: float = STRIKE_PCT_RANGE
    ) -> tuple[float, dict[str, ContractMeta], list[ExpiryInfo]]:
        """(spot, contracts in the window, expiries) -- the picker's expiry
        strip and the strike band the chain fetch is bounded to.

        `width` is the fraction of spot either side. The default is what
        every poll pays; a builder asking for wings passes more.
        """
        underlying = underlying.upper()
        key = (underlying, width)
        async with self._lock(("contracts", key)):
            entry = self._contracts.get(key)
            if entry is not None and self._now() - entry.fetched_at < CONTRACTS_TTL_SECONDS:
                return entry.value  # type: ignore[return-value]
            spot = await self._spot_fn(underlying)
            if spot is None or spot <= 0:
                raise LookupError(f"No price for {underlying}")
            today = datetime.now(timezone.utc).date()
            contracts = await fetch_contracts(
                self._clients,
                underlying,
                today,
                today + timedelta(days=CHAIN_DAYS_AHEAD),
                *strike_band(spot, near_width(underlying, width), near_width(underlying, width)),
            )
            expiries = expiries_from_contracts(contracts.values(), today)
            value = (spot, contracts, expiries)
            self._contracts[key] = _Entry(self._now(), value)
            return value

    async def far_contracts(self, underlying: str, gte: date, lte: date) -> tuple[float, dict[str, ContractMeta], list[ExpiryInfo]]:
        """(spot, contracts, expiries) for the expiries `gte`..`lte` in the
        far strike band -- fetched on demand, per window, and kept as long
        as the near strip."""
        underlying = underlying.upper()
        key = (underlying, gte.isoformat(), lte.isoformat())
        async with self._lock(("far", key)):
            entry = self._far.get(key)
            if entry is not None and self._now() - entry.fetched_at < CONTRACTS_TTL_SECONDS:
                return entry.value  # type: ignore[return-value]
            spot = await self._spot_fn(underlying)
            if spot is None or spot <= 0:
                raise LookupError(f"No price for {underlying}")
            today = datetime.now(timezone.utc).date()
            contracts = await fetch_contracts(
                self._clients,
                underlying,
                max(gte, today),
                min(lte, today + timedelta(days=FAR_DAYS_AHEAD)),
                *strike_band(spot, FAR_STRIKE_BELOW, FAR_STRIKE_ABOVE),
            )
            expiries = expiries_from_contracts(contracts.values(), today)
            value = (spot, contracts, expiries)
            self._far[key] = _Entry(self._now(), value)
            return value

    async def board_expiries(self, underlying: str) -> tuple[float, list[ExpiryInfo]]:
        """(spot, expiries) beyond the picker's window out to
        BOARD_DAYS_AHEAD, from the strikes nearest the spot only. Cached as
        long as the near strip. The contract counts are those of the sliver,
        not of the expiry."""
        underlying = underlying.upper()
        async with self._lock(("board", underlying)):
            entry = self._board.get(underlying)
            if entry is not None and self._now() - entry.fetched_at < CONTRACTS_TTL_SECONDS:
                return entry.value  # type: ignore[return-value]
            spot = await self._spot_fn(underlying)
            if spot is None or spot <= 0:
                raise LookupError(f"No price for {underlying}")
            today = datetime.now(timezone.utc).date()
            half = max(spot * BOARD_STRIKE_PCT, 1.0)
            contracts = await fetch_contracts(
                self._clients,
                underlying,
                today + timedelta(days=CHAIN_DAYS_AHEAD + 1),
                today + timedelta(days=BOARD_DAYS_AHEAD),
                round(spot - half, 2),
                round(spot + half, 2),
            )
            expiries = expiries_from_contracts(contracts.values(), today)
            value = (spot, expiries)
            self._board[underlying] = _Entry(self._now(), value)
            return value

    async def far_expiries(self, underlying: str, lo_days: int, hi_days: int) -> tuple[float, list[ExpiryInfo]]:
        """The far strip's (spot, expiries) `lo_days`..`hi_days` out."""
        today = datetime.now(timezone.utc).date()
        spot, _contracts, expiries = await self.far_contracts(underlying, today + timedelta(days=lo_days), today + timedelta(days=hi_days))
        return spot, expiries

    async def chain(self, underlying: str, expiry: date, width: float = STRIKE_PCT_RANGE) -> Chain:
        underlying = underlying.upper()
        key = (underlying, expiry.isoformat(), width)
        async with self._lock(("chain", key)):
            entry = self._chains.get(key)
            if entry is not None and self._now() - entry.fetched_at < CHAIN_TTL_SECONDS:
                return entry.value  # type: ignore[return-value]
            started, as_of = self._now(), datetime.now(timezone.utc)
            band_spot, contracts, expiries = await self.contracts(underlying, width)
            below = above = near_width(underlying, width)
            if not any(e.expiry == expiry for e in expiries):
                # Beyond the picker's window: that one expiry of the far strip.
                band_spot, contracts, expiries = await self.far_contracts(underlying, expiry, expiry)
                below, above = FAR_STRIKE_BELOW, FAR_STRIKE_ABOVE
                if not any(e.expiry == expiry for e in expiries):
                    raise LookupError(f"{underlying} has no {expiry.isoformat()} expiry within {FAR_DAYS_AHEAD} days")
            # The band stays where the contracts were fetched, up to
            # CONTRACTS_TTL_SECONDS ago; the price shown and calculated with
            # is read now. It used to be the band's, minutes old.
            low, high = strike_band(band_spot, below, above)
            snapshots, volumes, live_spot = await asyncio.gather(
                fetch_snapshots(self._clients, underlying, expiry, low, high),
                self._day_volumes(key, [m.symbol for m in contracts.values() if m.expiry == expiry]),
                self._spot_fn(underlying),
            )
            spot = live_spot if live_spot is not None and live_spot > 0 else band_spot
            chain = Chain(
                underlying=underlying,
                expiry=expiry,
                spot=spot,
                strike_low=low,
                strike_high=high,
                feed=str(getattr(self._clients.options_feed, "value", self._clients.options_feed)),
                # Before the fetch, not after: a quote streamed while it was
                # under way is newer than this chain and must win over it.
                as_of=as_of,
                rows=build_chain_rows(contracts, snapshots, expiry, volumes),
            )
            self._chains[key] = _Entry(started, chain)
            return chain

    async def _day_volumes(self, key: tuple[str, str, float], symbols: list[str]) -> dict[str, int]:
        entry = self._volumes.get(key)
        if entry is not None and self._now() - entry.fetched_at < VOLUME_TTL_SECONDS:
            return entry.value  # type: ignore[return-value]
        volumes = await fetch_day_volumes(self._clients, symbols)
        self._volumes[key] = _Entry(self._now(), volumes)
        return volumes
