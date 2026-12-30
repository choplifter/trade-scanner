"""The scheduled US macro releases that move index options: FOMC, CPI,
payrolls, PCE, GDP. Where app.market_data.market_conditions asks FMP's
economic calendar about *today* to colour the market-conditions light,
this asks about the coming weeks so an expiry strip can say which
contracts are held through a release.

Same source (FMP /economic-calendar, the key the app already has), same
best-effort posture: without a key or on a failed call the answer is an
empty list, which callers must read as "not known", never as "nothing
scheduled". Filtered by name rather than by FMP's impact flag alone: the
flag marks weekly jobless claims "High" too, and a strip dotted every
Thursday says nothing.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from dataclasses import dataclass, field, replace
from datetime import date, datetime, timedelta, timezone
from datetime import time as clock_time

import httpx

from app.services.market_clock import ET

logger = logging.getLogger(__name__)

_FMP_BASE = "https://financialmodelingprep.com/stable"
_TIMEOUT = httpx.Timeout(10.0)

# How far ahead the strip looks: the chain cache holds 60 days of expiries.
WINDOW_DAYS = 70
# Release schedules are published months ahead; a few hours is plenty.
CACHE_TTL_SECONDS = 6 * 60 * 60

# Patterns over FMP's lower-cased event names, each with the label the strip
# shows. Anchored on purpose: FMP also lists "Cleveland CPI", "FOMC Minutes",
# "FOMC Economic Projections", "Nonfarm Payrolls Private" and "U-6
# Unemployment Rate", none of which is the release the day is known for.
# The unemployment rate is not tracked separately: it lands with payrolls.
MACRO_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"^fed interest rate decision"), "FOMC"),
    (re.compile(r"^(core )?cpi\b"), "CPI"),
    (re.compile(r"^non[- ]?farm payrolls(?! private)"), "NFP"),
    (re.compile(r"^(core )?pce price index"), "PCE"),
    (re.compile(r"^gdp growth rate qoq"), "GDP"),
)

# What the chart marks on top of those: every other release FMP grades "High",
# too frequent to dot an expiry strip or a daily chart with. Sub-rows of a
# listed one (core rates, private payrolls, continuing claims) are left out.
# Chicago PMI and the crude stocks are only "Medium" there, but three stars on
# Investing.com, and both land in the first hour or so of the session.
CHART_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"^ism manufacturing pmi"), "ISM Mfg"),
    (re.compile(r"^ism services pmi"), "ISM Services"),
    (re.compile(r"^jolts job openings"), "JOLTS"),
    (re.compile(r"^adp employment change(?! weekly)"), "ADP"),
    (re.compile(r"^initial jobless claims"), "Jobless Claims"),
    (re.compile(r"^producer price index mom"), "PPI"),
    (re.compile(r"^retail sales mom"), "Retail Sales"),
    (re.compile(r"^michigan consumer sentiment"), "Michigan"),
    (re.compile(r"^cb consumer confidence"), "Consumer Confidence"),
    (re.compile(r"^fomc minutes"), "FOMC Minutes"),
    (re.compile(r"^press conference"), "Fed Press Conf."),
    (re.compile(r"^s&p global manufacturing pmi"), "S&P Mfg"),
    (re.compile(r"^s&p global services pmi"), "S&P Services"),
    (re.compile(r"^chicago pmi"), "Chicago PMI"),
    (re.compile(r"^durable goods orders mom"), "Durable Goods"),
    (re.compile(r"^ny empire state manufacturing index"), "Empire State"),
    (re.compile(r"^goods trade balance"), "Trade Balance"),
    (re.compile(r"^housing starts(?! mom)"), "Housing Starts"),
    (re.compile(r"^existing home sales(?! mom)"), "Existing Homes"),
    (re.compile(r"^new home sales(?! mom)"), "New Homes"),
    (re.compile(r"^eia crude oil stocks change"), "Crude Stocks"),
)

# The row whose figures stand for a release that FMP lists as several; every
# other label is its own row.
FIGURE_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"^core inflation rate mom"), "CPI"),
    (re.compile(r"^core pce price index mom"), "PCE"),
)
FIGURE_NAMES = {"CPI": "core m/m", "PCE": "core m/m", "PPI": "m/m", "Retail Sales": "m/m", "Durable Goods": "m/m"}

# What is known about the direction for stocks. "inflation": above the forecast
# tends to push them down (a mean -0.31% in S&P futures after seven large CPI
# surprises, LSEG tick study), below it up, though the same study found little
# there. "rate": an unexpected hike down, a cut up (Bernanke/Kuttner: about 1%
# per 25 bp); as expected says nothing, the outlook and the press conference
# do. "fed": good figures lifted stocks on average (Law/Song/Yaron, 1998-2017)
# but not while a tightening Fed is feared, and here payrolls went the other
# way, so no direction is given. Any other label has no rule.
RULES = {
    "CPI": "inflation",
    "PCE": "inflation",
    "PPI": "inflation",
    "FOMC": "rate",
    "NFP": "fed",
    "ISM Mfg": "fed",
    "ISM Services": "fed",
    "Jobless Claims": "fed",
    "Consumer Confidence": "fed",
}
# The kinds whose rule is "above the forecast is down".
DIRECTED = ("inflation", "rate")


@dataclass(frozen=True)
class MacroEvent:
    date: date
    label: str
    event: str
    # The release moment in UTC, as FMP lists it (08:30 New York CPI is
    # 12:30 or 13:30 UTC). None only when FMP gave a bare date. Not part of
    # to_dict: the expiry strip is by day and its payload stays as it was;
    # the chart's release markers (app.indicators.macro_releases) read it.
    # Left out of equality: a release is its day and name.
    at: datetime | None = field(default=None, compare=False)
    # Forecast and result as text ("7.46M"), for the chart; None when FMP has
    # none (yet). `major`: one of MACRO_PATTERNS.
    expected: str | None = field(default=None, compare=False)
    actual: str | None = field(default=None, compare=False)
    major: bool = field(default=True, compare=False)
    previous: str | None = field(default=None, compare=False)
    # Result against forecast: 1 above, -1 below, 0 as expected.
    surprise: int | None = field(default=None, compare=False)
    # The same as a number, result minus forecast, in the release's own unit.
    gap: float | None = field(default=None, compare=False)

    def to_dict(self) -> dict:
        return {"date": self.date.isoformat(), "label": self.label, "event": self.event}


def macro_label(event_name: str) -> str | None:
    """The short label for an FMP event name, or None when it is not one of
    the releases tracked here."""
    name = (event_name or "").strip().lower()
    for pattern, label in MACRO_PATTERNS:
        if pattern.search(name):
            return label
    return None


def _label_in(patterns, event_name: str) -> str | None:
    name = (event_name or "").strip().lower()
    return next((label for pattern, label in patterns if pattern.search(name)), None)


def _figure(value, unit) -> str | None:
    if not isinstance(value, (int, float)):
        return None
    text = f"{value:.2f}".rstrip("0").rstrip(".")
    return f"{text}{unit if unit in ('%', 'K', 'M', 'B', 'T') else ''}"


def _surprise(estimate, actual) -> int | None:
    if not isinstance(estimate, (int, float)) or not isinstance(actual, (int, float)):
        return None
    return (actual > estimate) - (actual < estimate)


def _gap(estimate, actual) -> float | None:
    # Rounded, so that 0.3 against 0.2 is as far off as 0.4 against 0.3.
    return None if _surprise(estimate, actual) is None else round(actual - estimate, 6)


def lean(e: MacroEvent) -> int | None:
    """Where the rule of thumb sees stocks after this result: 1 up, -1 down,
    None without a rule or when it came as expected."""
    return -e.surprise if e.surprise and RULES.get(e.label) in DIRECTED else None


def chart_events_from_rows(rows, start: date, end: date) -> list[MacroEvent]:
    """macro_events_from_rows plus CHART_PATTERNS, with their figures."""
    rows = [r for r in rows or [] if isinstance(r, dict) and r.get("country") == "US"]
    figures: dict[tuple[str, str], dict] = {}
    for row in rows:
        name, day = row.get("event", ""), str(row.get("date"))[:10]
        label = _label_in(FIGURE_PATTERNS, name)
        if label is None:
            label = macro_label(name) or _label_in(CHART_PATTERNS, name)
            if label is None or label in {own for _, own in FIGURE_PATTERNS}:
                continue
        unit = row.get("unit")
        estimate, actual = row.get("estimate"), row.get("actual")
        figures.setdefault(
            (day, label),
            {
                "expected": _figure(estimate, unit),
                "actual": _figure(actual, unit),
                "previous": _figure(row.get("previous"), unit),
                "surprise": _surprise(estimate, actual),
                "gap": _gap(estimate, actual),
            },
        )
    events = macro_events_from_rows(rows, start, end) + [
        replace(e, major=False) for e in macro_events_from_rows(rows, start, end, label_of=lambda n: _label_in(CHART_PATTERNS, n))
    ]
    out = [replace(e, **figures.get((e.date.isoformat(), e.label), {})) for e in events]
    return sorted(out, key=lambda e: (e.date, e.label))


def _release_days(as_of: datetime) -> list[date]:
    """The New York day of `as_of`, and once its session is over (or on a
    weekend) the next weekday as well."""
    local = as_of.astimezone(ET)
    days = [local.date()]
    if local.weekday() >= 5 or local.time() >= clock_time(16, 0):
        ahead = local.date() + timedelta(days=1)
        while ahead.weekday() >= 5:
            ahead += timedelta(days=1)
        days.append(ahead)
    return days


def releases_ahead(events: list[MacroEvent], as_of: datetime) -> list[dict]:
    """The releases of the day of `as_of` (see _release_days), as known then:
    the schedule and the forecasts are published ahead, a result only counts
    from its release minute on. `opens` is 04:00 New York of the release's
    day, when its candles begin."""
    days = _release_days(as_of)
    return [
        {
            "t": int(e.at.timestamp()),
            "opens": int(datetime.combine(e.at.astimezone(ET).date(), clock_time(4, 0), tzinfo=ET).timestamp()),
            "label": e.label,
            "figure": FIGURE_NAMES.get(e.label),
            "expected": e.expected,
            "actual": e.actual if e.at <= as_of else None,
            "lean": lean(e) if e.at <= as_of else None,
        }
        for e in sorted((e for e in events if e.at is not None), key=lambda e: e.at)
        if e.at.astimezone(ET).date() in days
    ]


async def releases_at(history: "MacroHistory | None", as_of: datetime) -> list[dict]:
    """releases_ahead from the app's cache; empty without one."""
    if history is None:
        return []
    days = _release_days(as_of)
    # A UTC day more: FMP dates by UTC, the days here are New York's.
    return releases_ahead(await history.between(days[0], days[-1] + timedelta(days=1)), as_of)


def macro_events_from_rows(
    rows, start: date, end: date, country: str = "US", label_of=macro_label
) -> list[MacroEvent]:
    """Pure: the tracked releases in [start, end], one per day and label
    (FMP lists "CPI" and "Core CPI" as two rows on the same morning)."""
    seen: set[tuple[date, str]] = set()
    events: list[MacroEvent] = []
    for row in rows or []:
        if not isinstance(row, dict) or row.get("country") != country:
            continue
        label = label_of(row.get("event", ""))
        if label is None:
            continue
        raw = row.get("date")
        try:
            stamp = datetime.fromisoformat(str(raw)[:19]) if raw else None
        except ValueError:
            stamp = None
        day = stamp.date() if stamp else None
        if day is None or day < start or day > end:
            continue
        key = (day, label)
        if key in seen:
            continue
        seen.add(key)
        # A bare date parses to midnight; only a real clock time is a moment.
        at = stamp.replace(tzinfo=timezone.utc) if stamp and len(str(raw)) > 10 else None
        events.append(MacroEvent(date=day, label=label, event=str(row.get("event", "")), at=at))
    events.sort(key=lambda e: (e.date, e.label))
    return events


async def fetch_macro_events(client: httpx.AsyncClient, api_key: str, start: date, end: date) -> list[MacroEvent] | None:
    """None on a failed call, so the cache can tell "nothing scheduled" from
    "could not ask"."""
    try:
        resp = await client.get(
            f"{_FMP_BASE}/economic-calendar",
            params={"from": start.isoformat(), "to": end.isoformat(), "apikey": api_key},
        )
        resp.raise_for_status()
        rows = resp.json()
    except Exception:
        logger.exception("FMP economic calendar fetch failed for %s..%s", start, end)
        return None
    return macro_events_from_rows(rows, start, end)


class MacroCalendar:
    """The coming weeks' tracked releases, cached and single-flighted --
    one request serves every symbol's strip."""

    def __init__(
        self,
        api_key: str,
        *,
        ttl: float = CACHE_TTL_SECONDS,
        window_days: int = WINDOW_DAYS,
        now=time.monotonic,
        today=date.today,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        self._api_key = api_key
        self._ttl = ttl
        self._window_days = window_days
        self._now = now
        self._today = today
        self._client = client
        self._events: list[MacroEvent] | None = None
        self._fetched_at = 0.0
        self._on_date: date | None = None
        self._lock = asyncio.Lock()

    @property
    def configured(self) -> bool:
        return bool(self._api_key)

    async def upcoming(self) -> list[MacroEvent]:
        """Tracked releases from today through the window. Empty when FMP
        is not configured or the call failed -- "not known", not "none"."""
        if not self._api_key:
            return []
        today = self._today()
        async with self._lock:
            fresh = self._events is not None and self._on_date == today and self._now() - self._fetched_at < self._ttl
            if fresh:
                return list(self._events or [])
            end = today + timedelta(days=self._window_days)
            if self._client is not None:
                events = await fetch_macro_events(self._client, self._api_key, today, end)
            else:
                async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
                    events = await fetch_macro_events(client, self._api_key, today, end)
            if events is None:
                # A failed call is not cached: the next asker retries.
                return list(self._events or [])
            self._events = events
            self._fetched_at = self._now()
            self._on_date = today
            return list(events)


# The chart looks back rather than ahead: the minute feed spans a week or
# so, a daily chart two years. Asked in quarters, because FMP caps the span
# of one calendar request and a chunk is also the unit that caches: a past
# quarter's releases never change, so it is fetched once per process.
HISTORY_CHUNK_DAYS = 90
# The quarter still in progress can gain a release time FMP fills in late.
CURRENT_CHUNK_TTL_SECONDS = 60 * 60
# Except while a release is just out and its result not in the answer yet:
# asked again each minute, for half an hour.
RESULT_TTL_SECONDS = 60
RESULT_WAIT = timedelta(minutes=30)
# A quarter that failed for any other reason (FMP's per-minute limit, a
# network drop) waits this long before it is asked again. Without it every
# daily chart load re-asked every failed quarter, and the key those calls
# spend is the one fundamentals, news and earnings run on too.
FAILED_CHUNK_RETRY_SECONDS = 15 * 60


class MacroHistory:
    """Tracked releases over any past window, for the chart's release
    markers. Same source, filter and best-effort posture as MacroCalendar;
    a chunk whose call failed is simply missing from the answer (and asked
    again next time), never cached as empty."""

    def __init__(
        self,
        api_key: str,
        client: httpx.AsyncClient,
        *,
        now=time.monotonic,
        today=date.today,
        clock=lambda: datetime.now(timezone.utc),
    ) -> None:
        self._api_key = api_key
        self._client = client
        self._now = now
        self._today = today
        self._clock = clock
        self._chunks: dict[date, tuple[float, list[MacroEvent]]] = {}
        # Quarters FMP will not serve on this plan (HTTP 402 -- the free
        # tiers reach back about ten months), never asked again; and quarters
        # that failed otherwise, with when.
        self._unavailable: set[date] = set()
        self._failed_at: dict[date, float] = {}
        self._lock = asyncio.Lock()

    def _chunk_starts(self, start: date, end: date) -> list[date]:
        # Chunks are aligned to a fixed epoch so every window reuses them.
        epoch = date(2000, 1, 1)
        first = epoch + timedelta(days=((start - epoch).days // HISTORY_CHUNK_DAYS) * HISTORY_CHUNK_DAYS)
        starts = []
        while first <= end:
            starts.append(first)
            first += timedelta(days=HISTORY_CHUNK_DAYS)
        return starts

    def _ttl(self, events: list[MacroEvent]) -> float:
        now = self._clock()
        waiting = any(e.at and e.expected and not e.actual and e.at <= now < e.at + RESULT_WAIT for e in events)
        return RESULT_TTL_SECONDS if waiting else CURRENT_CHUNK_TTL_SECONDS

    async def between(self, start: date, end: date) -> list[MacroEvent]:
        if not self._api_key or start > end:
            return []
        today = self._today()
        events: list[MacroEvent] = []
        async with self._lock:
            for chunk in self._chunk_starts(start, end):
                chunk_end = chunk + timedelta(days=HISTORY_CHUNK_DAYS - 1)
                cached = self._chunks.get(chunk)
                settled = chunk_end < today
                if cached is not None and (settled or self._now() - cached[0] < self._ttl(cached[1])):
                    events.extend(cached[1])
                    continue
                if chunk in self._unavailable:
                    continue
                failed_at = self._failed_at.get(chunk)
                if failed_at is not None and self._now() - failed_at < FAILED_CHUNK_RETRY_SECONDS:
                    if cached is not None:
                        events.extend(cached[1])
                    continue
                fetched = await self._fetch(chunk, chunk_end)
                if fetched is None:
                    if cached is not None:
                        events.extend(cached[1])
                    continue
                self._failed_at.pop(chunk, None)
                self._chunks[chunk] = (self._now(), fetched)
                events.extend(fetched)
        return [e for e in events if start <= e.date <= end]

    async def _fetch(self, start: date, end: date) -> list[MacroEvent] | None:
        """fetch_macro_events, but telling "not on this plan" apart from a
        failure worth retrying -- the one answer that will never change."""
        try:
            resp = await self._client.get(
                f"{_FMP_BASE}/economic-calendar",
                params={"from": start.isoformat(), "to": end.isoformat(), "apikey": self._api_key},
            )
        except Exception:
            logger.warning("FMP economic calendar fetch failed for %s..%s", start, end, exc_info=True)
            self._failed_at[start] = self._now()
            return None
        if resp.status_code == 402:
            logger.info("FMP economic calendar %s..%s is outside this plan's history; not asking again", start, end)
            self._unavailable.add(start)
            return None
        try:
            resp.raise_for_status()
            rows = resp.json()
        except Exception:
            logger.warning("FMP economic calendar fetch failed for %s..%s (HTTP %s)", start, end, resp.status_code)
            self._failed_at[start] = self._now()
            return None
        return chart_events_from_rows(rows, start, end)
