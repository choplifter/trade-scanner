"""When a symbol next reports, and whether an option would be held through it.

The date on its own is trivia. What decides a structure is whether the
event falls *inside* the contract's life: a spread expiring the week before
earnings and one expiring the week after are different trades on the same
chart, and the implied vol priced into each says so. So this module answers
both -- the date, and per candidate expiry whether the report lands before
it.

Rides on the FMP key the app already has (app.market_data.market_conditions
uses the same base and the same best-effort posture). Without FMP_API_KEY
this returns None, which callers must read as "not known", never as "no
earnings coming" -- the whole codebase treats missing data as absent rather
than as a negative signal, and here the difference is the difference
between selling premium into a quiet week and selling it into a print.

Endpoint: FMP's stable Earnings Report API, /stable/earnings?symbol=X --
rows of {symbol, date, epsActual, epsEstimated, revenueActual,
revenueEstimated, lastUpdated} covering reports past and upcoming. The
upcoming ones are deliberately identified by their *date* rather than by a
null epsActual: the estimate fields are unreliable filler on some symbols,
and "the first report dated today or later" needs no such assumption.

Cached for a day. An earnings date does move, but not on the timescale of
a trading session, and this would otherwise be one FMP call per suggestion.
"""

import asyncio
import logging
import threading
import time
from dataclasses import dataclass
from datetime import date, datetime
from pathlib import Path

import httpx

from app.core.disk_cache import read_json, write_json

logger = logging.getLogger(__name__)

_FMP_BASE = "https://financialmodelingprep.com/stable"
# An earnings date is stable within a session; re-asking per suggestion
# would spend the FMP quota on an answer that does not change.
CACHE_TTL_SECONDS = 24 * 60 * 60
# A failed call is kept only this long. A day of "nothing known" after a
# timeout reads, to the options screen, as "no report before expiry".
FAILED_TTL_SECONDS = 5 * 60
# New answers are written to disk together, this long after the first: they
# arrive a few hundred at a time when a screen runs.
KEEP_DELAY_SECONDS = 5.0
# FMP fetches in flight at once. A universe screen asks for a few hundred
# symbols together; unbounded, measured 2026-11-05, 16 of 100 new symbols
# failed on a connect timeout.
MAX_CONCURRENT_FETCHES = 8
_TIMEOUT = httpx.Timeout(10.0)


@dataclass(frozen=True)
class EarningsDate:
    symbol: str
    report_date: date
    days_until: int

    def before(self, expiry: date) -> bool:
        """Whether a contract expiring on `expiry` would be held through the
        report. Same-day counts as through it: an expiry on the report date
        is exactly the case where the event decides the outcome."""
        return self.report_date <= expiry

    def to_dict(self) -> dict:
        return {
            "report_date": self.report_date.isoformat(),
            "days_until": self.days_until,
        }


def _parse_date(raw) -> date | None:
    if not raw:
        return None
    try:
        return datetime.fromisoformat(str(raw)[:10]).date()
    except ValueError:
        return None


def report_dates_from_rows(rows) -> list[date]:
    """Every report date in FMP's rows, past and upcoming, sorted. Pure."""
    return sorted({d for d in (_parse_date(row.get("date")) for row in rows or [] if isinstance(row, dict)) if d})


def next_earnings_from_dates(symbol: str, dates: list[date], today: date) -> EarningsDate | None:
    upcoming = [d for d in dates if d >= today]
    if not upcoming:
        return None
    report_date = upcoming[0]
    return EarningsDate(symbol=symbol, report_date=report_date, days_until=(report_date - today).days)


def next_earnings_from_rows(symbol: str, rows, today: date) -> EarningsDate | None:
    """The soonest report dated today or later. Pure, so the row-shape
    handling is testable without FMP."""
    return next_earnings_from_dates(symbol, report_dates_from_rows(rows), today)


async def fetch_report_dates(client: httpx.AsyncClient, api_key: str, symbol: str) -> list[date] | None:
    """All of a symbol's report dates, or None when the call failed -- the
    cache keeps the two apart."""
    try:
        resp = await client.get(f"{_FMP_BASE}/earnings", params={"symbol": symbol, "apikey": api_key})
        resp.raise_for_status()
        rows = resp.json()
    except Exception:
        logger.exception("FMP earnings fetch failed for %s", symbol)
        return None
    return report_dates_from_rows(rows)


async def fetch_next_earnings(
    client: httpx.AsyncClient, api_key: str, symbol: str, today: date
) -> EarningsDate | None:
    try:
        resp = await client.get(f"{_FMP_BASE}/earnings", params={"symbol": symbol, "apikey": api_key})
        resp.raise_for_status()
        rows = resp.json()
    except Exception:
        logger.exception("FMP earnings fetch failed for %s", symbol)
        return None
    return next_earnings_from_rows(symbol, rows, today)


@dataclass
class _Entry:
    dates: list[date]
    fetched_at: float
    on_date: date
    failed: bool = False


class EarningsCalendar:
    """Report dates by symbol, cached for a day and single-flighted per
    symbol -- the same shape as the GEX cache, for the same reason: several
    callers asking about one symbol at once should cost one request.

    One fetch serves both questions -- the next report (`next_earnings`)
    and the past ones the events module measures the stock's moves over
    (`report_dates`). A symbol with no report at all caches that answer
    too. "FMP knows of nothing" is a real result and re-asking every time
    would spend the quota on it."""

    def __init__(
        self,
        api_key: str,
        *,
        ttl: float = CACHE_TTL_SECONDS,
        now=time.monotonic,
        today=date.today,
        client: httpx.AsyncClient | None = None,
        cache_path: Path | None = None,
    ) -> None:
        self._api_key = api_key
        self._ttl = ttl
        self._now = now
        self._today = today
        self._client = client
        self._entries: dict[str, _Entry] = {}
        # The day's answers, kept for the next restart: every open chart and
        # watchlist asks again at once, on FMP's per-minute limit.
        self._cache_path = cache_path
        self._keep_pending = False
        self._restore()
        self._locks: dict[str, asyncio.Lock] = {}
        # Made on first use, per event loop: a Semaphore binds to the loop
        # that first waits on it (see app.fundamentals.cache).
        self._gate: tuple[asyncio.AbstractEventLoop, asyncio.Semaphore] | None = None

    def _restore(self) -> None:
        data = read_json(self._cache_path)
        today = self._today()
        # An entry only holds for the day it was fetched (see report_dates).
        if data is None or data.get("on_date") != today.isoformat():
            return
        try:
            self._entries = {
                symbol: _Entry(
                    dates=[date.fromisoformat(d) for d in dates], fetched_at=self._now(), on_date=today
                )
                for symbol, dates in data["symbols"].items()
            }
        except (KeyError, TypeError, ValueError, AttributeError):
            logger.warning("Ignoring the kept earnings dates: not the expected shape")

    def _keep_soon(self) -> None:
        """On a timer thread rather than a task: the analytics pages ask
        from event loops that end with the answer."""
        if self._cache_path is None or self._keep_pending:
            return
        self._keep_pending = True
        timer = threading.Timer(KEEP_DELAY_SECONDS, self._keep)
        timer.daemon = True
        timer.start()

    def _keep(self) -> None:
        self._keep_pending = False
        today = self._today()
        data = {
            "on_date": today.isoformat(),
            "symbols": {
                symbol: [d.isoformat() for d in entry.dates]
                for symbol, entry in list(self._entries.items())
                if entry.on_date == today and not entry.failed
            },
        }
        write_json(self._cache_path, data)

    def _semaphore(self) -> asyncio.Semaphore:
        loop = asyncio.get_running_loop()
        if self._gate is None or self._gate[0] is not loop:
            self._gate = (loop, asyncio.Semaphore(MAX_CONCURRENT_FETCHES))
        return self._gate[1]

    @property
    def configured(self) -> bool:
        return bool(self._api_key)

    def _lock(self, symbol: str) -> asyncio.Lock:
        lock = self._locks.get(symbol)
        if lock is None:
            lock = self._locks[symbol] = asyncio.Lock()
        return lock

    async def report_dates(self, symbol: str) -> list[date]:
        """Every report date FMP lists for the symbol, past and upcoming.
        Empty when FMP is not configured, the call failed, or FMP knows of
        none: to a caller all three are "nothing known"."""
        if not self._api_key:
            return []
        symbol = symbol.upper()
        today = self._today()
        async with self._lock(symbol):
            entry = self._entries.get(symbol)
            # days_until is relative to the day it was computed, so an entry
            # from yesterday is wrong even inside the TTL.
            if (
                entry is not None
                and entry.on_date == today
                and self._now() - entry.fetched_at < (self._ttl if not entry.failed else min(self._ttl, FAILED_TTL_SECONDS))
            ):
                return list(entry.dates)

            async with self._semaphore():
                if self._client is not None:
                    dates = await fetch_report_dates(self._client, self._api_key, symbol)
                else:
                    async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
                        dates = await fetch_report_dates(client, self._api_key, symbol)
            # A failed call is cached as "nothing known" like an empty answer,
            # so one broken key does not turn every suggestion into a retry --
            # but only for minutes: a timeout is not a calendar.
            self._entries[symbol] = _Entry(
                dates=list(dates or []), fetched_at=self._now(), on_date=today, failed=dates is None
            )
            self._keep_soon()
            return list(dates or [])

    async def next_earnings(self, symbol: str) -> EarningsDate | None:
        """The symbol's next report, or None when there is none upcoming,
        FMP is not configured, or the call failed. All three are the same
        thing to a caller: nothing known, not "nothing coming"."""
        dates = await self.report_dates(symbol)
        return next_earnings_from_dates(symbol.upper(), dates, self._today())
