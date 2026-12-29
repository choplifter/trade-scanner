"""Per-user history replay: a steppable, live-feeling version of the
one-shot batch reports app.scanners.backtest/intraday_backtest already
build.

The novel piece is the wiring, not the data: app.scanners.intraday_backtest's
build_rows_by_timestamp already walks 5-minute bars chronologically per
symbol, carrying running volume/high/low/trailing-window state forward
exactly like a live poll cycle would, producing a per-timestamp
cross-sectional row set (rows_by_ts). It just never gets fed through the
three *fixed* live ranking functions -- only through a user screen
(screener.run_screen). This module closes that gap: at any requested
as_of timestamp, it looks up the nearest bar at or before it and runs that
cohort through engine._rank_gainers/_rank_losers/_rank_most_active (the
same live functions app.scanners.backtest already reuses at daily
resolution, not a reimplementation), so a replay session sees exactly the
three views the live scanner would have shown at that moment.

Reduced fidelity by construction, same as every other backtest tool here:
no historical news (has_headline is always False, so the catalyst
boost/discount never applies -- see formulas.rank_score), no momentum
alarm or strategy signals (need the live momentum cache / strategy
runner, not touched here), no float/market cap/short interest/company
info (today's fundamentals applied to a past date would be look-ahead
bias), no spread % (no historical NBBO quotes fetched anywhere). Callers
building a ScannerRow from a replayed row leave all of those at their
schema defaults (None/False/[]) rather than fabricating a value.

Bars are held in memory only, never persisted -- the live app has never
persisted bar data anywhere (see app.market_data.bars' own module
docstring), and a ReplayEngine follows that same discipline. Only the
lightweight session metadata (which date range/symbols/pacing state a
user is on) is durable, in app.replay.store.ReplayStore; the bars
themselves are re-fetched (through the same disk cache
app.scanners.bar_cache already gives every other backtest tool, so a
repeat run over the same symbols/lookback costs nothing) whenever a
user's engine isn't already resident in the in-process ReplayEngineCache
below -- e.g. after a server restart.
"""

import asyncio
import logging
from bisect import bisect_left, bisect_right
from datetime import datetime, time, timedelta

from app.alpaca.client import AlpacaClients
from app.market_data.bars import get_daily_bars_multi
from app.market_data.stray_prints import without_strays
from app.market_data.volume_profile import DEFAULT_REFERENCE_SYMBOL, build_fraction_curve
from app.scanners.backtest import _WARMUP_CALENDAR_PADDING_DAYS, _HistoricalNews
from app.scanners.bar_cache import DEFAULT_CACHE_DIR, get_cached_5m_bars_multi
from app.services.market_clock import ET
from app.scanners.engine import _rank_gainers, _rank_losers, _rank_most_active
from app.scanners.intraday_backtest import build_rows_by_timestamp, previous_closes
from app.scanners.rvol_backtest import trailing_avg_daily_volume
from app.scanners.schemas import ScannerRow

logger = logging.getLogger(__name__)

_BAR_LENGTH = timedelta(minutes=5)
# No historical headline source exists (see module docstring) -- every
# lookup returns None, same stand-in app.scanners.backtest already uses to
# feed the live ranking functions when there's nothing to feed them.
_NO_NEWS = _HistoricalNews({})


def _row_to_scanner_row(row) -> ScannerRow:
    """_IntradayRow -> the real ScannerRow schema, not a hand-rolled dict --
    so the frontend's existing types/components need zero changes to render
    a replayed row the same way they render a live one. Every field this
    can't reconstruct (see module docstring) is left at its schema default.
    """
    return ScannerRow(
        symbol=row.symbol,
        last_price=row.last_price,
        prev_close=row.last_price - row.last_price * row.pct_change / 100.0 if row.pct_change != -100 else 0.0,
        pct_change=row.pct_change,
        gap_pct=row.gap_pct,
        volume_today=row.volume_today,
        avg_vol_20d=row.avg_vol_20d,
        rvol=row.rvol,
        dollar_volume_today=row.dollar_volume_today,
        day_high=row.day_high,
        day_low=row.day_low,
        is_hod=row.is_hod,
        is_lod=row.is_lod,
        is_fade_risk=row.is_fade_risk,
        volume_1h=row.volume_1h,
        volume_surge=row.volume_surge,
        rvol_1h=row.rvol_1h,
        updated_at=datetime.now(),
    )


class ReplayEngine:
    """One user's already-fetched historical bars, answerable at any as_of
    timestamp. See module docstring for what this can and can't reconstruct.
    """

    def __init__(self, bars_by_symbol: dict[str, list], daily_bars_by_symbol: dict[str, list], curve: list):
        # Kept for bars_up_to (the replay chart's data source) -- everything
        # else here only ever needs the derived rows_by_ts, but the chart
        # wants the raw OHLCV series, which build_rows_by_timestamp doesn't
        # preserve (it only carries forward the running state a ranking
        # needs, not each bar's own open/high/low).
        self._bars_by_symbol = bars_by_symbol
        # Symbols the session did not include but a chart asked for -- see
        # ensure_bars. One lock: a burst of widgets on one new symbol costs
        # one fetch.
        self._extra_lock = asyncio.Lock()
        # symbol -> (index of the replayed day's first bar, the bars before
        # it without stray prints): a clock tick trims only its own day.
        self._settled: dict[str, tuple[int, list]] = {}
        avg_vol_by_date = trailing_avg_daily_volume(daily_bars_by_symbol)
        prev_close_by_date = previous_closes(daily_bars_by_symbol)
        rows_by_ts, _exit_price, _session_bars = build_rows_by_timestamp(
            bars_by_symbol, avg_vol_by_date, prev_close_by_date, curve, _BAR_LENGTH
        )
        self._rows_by_ts = rows_by_ts
        self.timestamps: list[datetime] = sorted(rows_by_ts)
        # Per symbol, for symbol_rows: a quiet symbol has no row at every bar.
        self._rows_by_symbol: dict[str, tuple[list[datetime], list]] = {s: ([], []) for s in bars_by_symbol}
        for ts in self.timestamps:
            for row in rows_by_ts[ts]:
                times, rows = self._rows_by_symbol[row.symbol]
                times.append(ts)
                rows.append(row)
        if not self.timestamps:
            logger.warning(
                "ReplayEngine built with zero usable timestamps -- likely too few symbols had both "
                "a 20-trading-day volume baseline and a previous close inside the fetched range"
            )

    @property
    def start(self) -> datetime | None:
        return self.timestamps[0] if self.timestamps else None

    @property
    def end(self) -> datetime | None:
        return self.timestamps[-1] if self.timestamps else None

    def _at_or_before(self, as_of: datetime) -> datetime | None:
        i = bisect_right(self.timestamps, as_of) - 1
        return self.timestamps[i] if i >= 0 else None

    def first_at_or_after(self, as_of: datetime) -> datetime | None:
        """Where a newly started session's clock should land -- the first
        bar on or after the caller's requested start, since a raw calendar
        date rarely lines up with a session's first 5-minute bar (premarket
        gaps, weekends, holidays)."""
        i = bisect_left(self.timestamps, as_of)
        return self.timestamps[i] if i < len(self.timestamps) else None

    def _cohort(self, as_of: datetime) -> list:
        ts = self._at_or_before(as_of)
        return self._rows_by_ts[ts] if ts is not None else []

    def symbol_rows(self, as_of: datetime) -> list[ScannerRow]:
        """Every session symbol in the order given at /start, unranked and
        unfiltered, as of its last bar of the replayed day. One that has not
        traded yet that day is left out."""
        day = as_of.astimezone(ET).date()
        out = []
        for times, rows in self._rows_by_symbol.values():
            i = bisect_right(times, as_of) - 1
            if i >= 0 and times[i].astimezone(ET).date() == day:
                out.append(_row_to_scanner_row(rows[i]))
        return out

    def snapshot_views(self, as_of: datetime, min_dollar_volume: float) -> dict[str, list[ScannerRow]]:
        """symbol_rows as "symbols", and the three fixed live views, as they would have read at `as_of` --
        or the nearest bar at or before it, since as_of rarely lands exactly
        on a 5-minute boundary. Empty lists before the first available
        timestamp or once bars run out, not an error: a replay clock can
        legitimately sit before/after the fetched range while paused.
        """
        cohort = self._cohort(as_of)
        if not cohort:
            return {"symbols": [], "gainers": [], "losers": [], "most_active": []}
        return {
            "symbols": self.symbol_rows(as_of),
            "gainers": [_row_to_scanner_row(r) for r in _rank_gainers(cohort, _NO_NEWS, min_dollar_volume)],
            "losers": [_row_to_scanner_row(r) for r in _rank_losers(cohort, _NO_NEWS, min_dollar_volume)],
            "most_active": [
                _row_to_scanner_row(r) for r in _rank_most_active(cohort, _NO_NEWS, min_dollar_volume)
            ],
        }

    def reference_price(self, symbol: str, as_of: datetime) -> float | None:
        """What SimOrderService.reference_price returns for a live symbol --
        the price a replayed order should size/fill against."""
        for row in self._cohort(as_of):
            if row.symbol == symbol:
                return row.last_price
        return None

    def day_high(self, symbol: str, as_of: datetime) -> float | None:
        for row in self._cohort(as_of):
            if row.symbol == symbol:
                return row.day_high
        return None

    def has_bars(self, symbol: str) -> bool:
        return symbol.upper() in self._bars_by_symbol

    async def ensure_bars(
        self,
        clients: AlpacaClients,
        symbols: list[str],
        lookback_days: int,
        cache_dir=DEFAULT_CACHE_DIR,
        fetch=None,
    ) -> None:
        """Fetch 5-minute bars for symbols the session did not include, so a
        chart can replay any symbol the user selects (SPY from the
        watchlist, say) without it having been named at /start. Chart-only:
        the ranked views keep the session's own universe -- a symbol pulled
        in after the fact never had a chance to rank, and adding it would
        rewrite the cohort the scanner rows were computed from. Same
        disk-cached fetch load_replay_engine uses, same lookback, so the
        bars line up with the session's. A symbol that returns nothing is
        remembered as empty rather than refetched on every clock tick.
        `fetch` exists for tests."""
        wanted = [s.upper() for s in symbols]
        if all(s in self._bars_by_symbol for s in wanted):
            return
        async with self._extra_lock:
            missing = [s for s in wanted if s not in self._bars_by_symbol]
            if not missing:
                return
            fetched = await (fetch or get_cached_5m_bars_multi)(clients, missing, lookback_days, cache_dir=cache_dir)
            for s in missing:
                self._bars_by_symbol[s] = list(fetched.get(s) or [])

    def bars_up_to(self, symbol: str, as_of: datetime) -> list:
        """This symbol's 5-minute bars from the start of the fetched range
        through `as_of` (inclusive) -- what the replay chart draws, so it
        never shows a bar the replayed clock hasn't reached yet. Stray
        prints outside the regular session are trimmed (see stray_prints),
        after the cut: a wick is judged by the closes known at `as_of`.
        Returns the fetched bars (Alpaca's own Bar objects, or trimmed ones
        with the same fields, not _IntradayRow):
        routers/replay.py serializes them with the exact _bar_to_dict
        routers/symbols.py's live bars endpoint already uses, so the
        frontend's chart needs zero changes to render a replayed candle
        the same way it renders a live one.
        """
        bars = self._bars_by_symbol.get(symbol) or []
        # Alpaca returns each symbol's own bars already in chronological
        # order, so bisecting directly against their timestamps -- rather
        # than a linear scan -- is safe and matches the bisect approach
        # already used against self.timestamps elsewhere in this class.
        times = [b.timestamp for b in bars]
        idx = bisect_right(times, as_of)
        midnight = datetime.combine(as_of.astimezone(ET).date(), time(0), tzinfo=ET)
        first = min(bisect_left(times, midnight), idx)
        settled = self._settled.get(symbol)
        if settled is None or settled[0] != first:
            settled = (first, without_strays(bars[:first]))
            self._settled[symbol] = settled
        return settled[1] + without_strays(bars[first:idx])


async def load_replay_engine(
    clients: AlpacaClients,
    symbols: list[str],
    lookback_days: int,
    cache_dir=DEFAULT_CACHE_DIR,
    force_refresh: bool = False,
) -> ReplayEngine:
    """Fetch + build, the same orchestration
    app.scanners.intraday_backtest_runner.run_intraday_backtest already
    uses (disk-cached 5-minute bars, daily bars for the trailing-volume
    baseline/previous closes, the reference symbol's curve for
    time-of-day-normalized RVOL) -- reused here rather than duplicated.
    """
    bars_by_symbol = await get_cached_5m_bars_multi(
        clients, symbols, lookback_days, cache_dir=cache_dir, force_refresh=force_refresh
    )
    daily = await get_daily_bars_multi(clients, symbols, lookback_days=lookback_days + _WARMUP_CALENDAR_PADDING_DAYS)
    reference = await get_cached_5m_bars_multi(
        clients, [DEFAULT_REFERENCE_SYMBOL], lookback_days, cache_dir=cache_dir, force_refresh=force_refresh
    )
    curve = build_fraction_curve(reference.get(DEFAULT_REFERENCE_SYMBOL) or [])
    if not curve:
        logger.warning("Replay volume profile empty -- rvol_1h will be None for this session")
    return ReplayEngine(bars_by_symbol, daily, curve)


class ReplayEngineCache:
    """In-process, per-user cache of already-loaded ReplayEngine instances --
    not persisted (see module docstring). One app.state instance, shared by
    the router and the pacing loop, so starting a session and then playing
    it don't each pay their own fetch cost.
    """

    def __init__(self) -> None:
        self._by_user: dict[int, ReplayEngine] = {}
        self._loading: dict[int, asyncio.Lock] = {}

    def get(self, user_id: int) -> ReplayEngine | None:
        return self._by_user.get(user_id)

    async def for_session(self, clients: AlpacaClients, session: dict) -> ReplayEngine | None:
        """The session's engine, rebuilt from its stored row when the process
        that held it is gone. Without this a paused session was empty after a
        backend restart until played, and orders were priced live meanwhile.
        None when the bars cannot be fetched; the next request tries again."""
        user_id = session["user_id"]
        engine = self.get(user_id)
        if engine is not None:
            return engine
        # A dashboard asks for several things at once; one of them loads.
        async with self._loading.setdefault(user_id, asyncio.Lock()):
            engine = self.get(user_id)
            if engine is not None:
                return engine
            try:
                engine = await load_replay_engine(clients, session["symbols"], session["lookback_days"])
            except Exception:
                logger.exception("Replay engine reload failed for user %s", user_id)
                return None
            self.put(user_id, engine)
            return engine

    def put(self, user_id: int, engine: ReplayEngine) -> None:
        self._by_user[user_id] = engine

    def discard(self, user_id: int) -> None:
        self._by_user.pop(user_id, None)
