"""An index's level, read out of its own option quotes.

Alpaca lists and trades index options (SPX, XSP) but serves no index level
through its API -- the stock endpoints 400 on "SPX", and the index-values
endpoints that appeared in the 2026-06 changelog were withdrawn again. The
chain needs a spot before it can be fetched at all (the strike band is cut
around it), so the level is derived from the one thing Alpaca does serve:
the options themselves.

Put-call parity: at a strike K, call - put = forward - K (discounting
aside), so K + call - put is the market's own forward for that expiry.
Taken from the nearest expiry that is the spot to within the carry of a
few days -- nothing on an expiry day, a point or two on SPX across a
weekend -- which is far inside what a strike band or a delta needs. It is
NOT the official index print: a ticket priced from it is priced from the
option market, which is where it fills.
"""

import asyncio
import logging
import statistics
import time
from datetime import date, datetime, timedelta

from alpaca.data.requests import OptionChainRequest

from app.alpaca.client import AlpacaClients
from app.options.chain import mid_price
from app.options.occ import option_roots, try_parse_occ
from app.services.market_clock import ET

logger = logging.getLogger(__name__)

# The underliers this applies to. VIX is deliberately absent: parity on VIX
# options gives the VIX *future* for that expiry, which sits points away
# from spot VIX.
INDEX_UNDERLYINGS: frozenset[str] = frozenset({"SPX", "XSP"})

# What the watchlist's search offers for them: Alpaca's asset list holds
# shares only, so an index would otherwise never be found there.
INDEX_NAMES: dict[str, str] = {
    "SPX": "S&P 500 Index (options: SPX/SPXW, cash-settled)",
    "XSP": "Mini-SPX Index (options, cash-settled)",
}

SPOT_TTL_SECONDS = 5.0
# Once a level is known, the next read asks only for the strikes around it;
# the first one has to take the whole expiry.
_REFRESH_BAND = 0.015
# How many calendar days ahead to look for the nearest listed expiry (a
# long weekend is four).
_EXPIRY_SEARCH_DAYS = 6
# The strikes nearest the money the estimate is the median of.
_PAIRS = 5

_cache: dict[str, tuple[float, float]] = {}
_locks: dict[str, asyncio.Lock] = {}


def is_index(underlying: str) -> bool:
    return underlying.upper() in INDEX_UNDERLYINGS


def _num(value) -> float | None:
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if out == out else None


def _snapshot_mid(snap) -> float | None:
    quote = getattr(snap, "latest_quote", None)
    trade = getattr(snap, "latest_trade", None)
    return mid_price(
        _num(getattr(quote, "bid_price", None)),
        _num(getattr(quote, "ask_price", None)),
        _num(getattr(trade, "price", None)),
    )


def parity_level(snapshots: dict) -> float | None:
    """The level implied by one expiry's snapshots (symbol -> snapshot), or
    None when no strike has both sides priced.

    Pairs are kept per root: on a third Friday SPX (AM-settled) and SPXW
    (PM-settled) share the date and the strikes but not the forward, and a
    call of one against a put of the other is not a parity pair.
    """
    sides: dict[tuple[str, float], dict[str, float]] = {}
    for symbol, snap in (snapshots or {}).items():
        parsed = try_parse_occ(symbol)
        mid = _snapshot_mid(snap)
        if parsed is None or mid is None:
            continue
        sides.setdefault((parsed.root, parsed.strike), {})[parsed.kind] = mid
    pairs = [
        (abs(s["call"] - s["put"]), strike + s["call"] - s["put"])
        for (_root, strike), s in sides.items()
        if "call" in s and "put" in s
    ]
    if not pairs:
        return None
    # At the money the two premiums are equal and both are liquid; far from
    # it one side is a wide quote on a deep contract.
    pairs.sort(key=lambda p: p[0])
    return round(statistics.median(level for _gap, level in pairs[:_PAIRS]), 2)


async def _nearest_expiry_snapshots(
    clients: AlpacaClients, underlying: str, today: date, around: float | None
) -> dict:
    for offset in range(_EXPIRY_SEARCH_DAYS):
        expiry = today + timedelta(days=offset)
        if expiry.weekday() >= 5:
            continue
        snapshots: dict = {}
        # Both roots: the chain endpoint is keyed by root, and on most days
        # the nearest expiry exists under the weekly one only.
        for root in option_roots(underlying):
            request = OptionChainRequest(
                underlying_symbol=root,
                feed=clients.options_feed,
                expiration_date=expiry.isoformat(),
                strike_price_gte=round(around * (1 - _REFRESH_BAND), 2) if around else None,
                strike_price_lte=round(around * (1 + _REFRESH_BAND), 2) if around else None,
            )
            snapshots.update(await asyncio.to_thread(clients.options.get_option_chain, request) or {})
        if snapshots:
            return snapshots
    return {}


async def index_spot(clients: AlpacaClients, underlying: str, *, now=time.monotonic) -> float | None:
    """The level of `underlying` (one of INDEX_UNDERLYINGS), a few seconds
    old at most; None when its options have no two-sided market to read."""
    underlying = underlying.upper()
    lock = _locks.setdefault(underlying, asyncio.Lock())
    async with lock:
        cached = _cache.get(underlying)
        if cached is not None and now() - cached[0] < SPOT_TTL_SECONDS:
            return cached[1]
        today = datetime.now(ET).date()
        last = cached[1] if cached is not None else None
        level = None
        if last:
            level = parity_level(await _nearest_expiry_snapshots(clients, underlying, today, last))
        if level is None:
            # First read, or the band around a stale level came back empty.
            level = parity_level(await _nearest_expiry_snapshots(clients, underlying, today, None))
        if level is None or level <= 0:
            logger.warning("No option market to read a level for %s from", underlying)
            return None
        _cache[underlying] = (now(), level)
        return level
