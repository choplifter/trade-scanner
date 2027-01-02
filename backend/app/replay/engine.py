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

The clock is a moment, not a bar: at 10:05 the candle stamped 10:00 is over
and known, the one stamped 10:05 has just begun. Everything here answers with
what had ended by `as_of`.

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
from datetime import date, datetime, time, timedelta

from app.alpaca.client import AlpacaClients
from app.market_data.bars import get_daily_bars_multi
from app.market_data.stray_prints import TrimmedBar, without_strays
from app.market_data.volume_profile import DEFAULT_REFERENCE_SYMBOL, build_fraction_curve
from app.scanners.backtest import _WARMUP_CALENDAR_PADDING_DAYS, _HistoricalNews
from app.scanners.bar_cache import DEFAULT_CACHE_DIR, get_cached_5m_bars_multi, get_cached_stock_minute_bars
from app.services.market_clock import ET, PREMARKET_START, sessions_between
from app.scanners.engine import _rank_gainers, _rank_losers, _rank_most_active
from app.scanners.intraday_backtest import build_rows_by_timestamp, previous_closes
from app.scanners.rvol_backtest import trailing_avg_daily_volume
from app.scanners.schemas import ScannerRow

logger = logging.getLogger(__name__)

_BAR_LENGTH = timedelta(minutes=5)
_MINUTE = timedelta(minutes=1)
# Trading days of 1-minute bars behind a 1- or 3-minute chart. Fewer than
# the live chart's ten: a replay sends them again on every step.
MINUTE_SESSIONS = 3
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
        prev_close=row.last_price / (1 + row.pct_change / 100.0) if row.pct_change != -100 else 0.0,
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
        # symbol -> (replayed day, earlier minutes without stray prints, the
        # day's minutes as fetched): see ensure_minutes.
        self._minutes: dict[str, tuple[date, list, list]] = {}
        self._minute_locks: dict[str, asyncio.Lock] = {}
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
        """The open of the first candle, before any of it has traded."""
        return self.timestamps[0] if self.timestamps else None

    @property
    def end(self) -> datetime | None:
        return self.timestamps[-1] + _BAR_LENGTH if self.timestamps else None

    def _at_or_before(self, as_of: datetime) -> datetime | None:
        i = bisect_right(self.timestamps, as_of - _BAR_LENGTH) - 1
        return self.timestamps[i] if i >= 0 else None

    def first_at_or_after(self, as_of: datetime) -> datetime | None:
        """Where a newly started session's clock should land -- the open of
        the first bar on or after the caller's requested start, since a raw calendar
        date rarely lines up with a session's first 5-minute bar (premarket
        gaps, weekends, holidays)."""
        i = bisect_left(self.timestamps, as_of)
        return self.timestamps[i] if i < len(self.timestamps) else None

    def _cohort(self, as_of: datetime) -> list:
        """The day's last finished candle; nothing at the bell, where the
        last one is yesterday's."""
        ts = self._at_or_before(as_of)
        if ts is None or ts < _midnight(as_of):
            return []
        return self._rows_by_ts[ts]

    def symbol_rows(self, as_of: datetime) -> list[ScannerRow]:
        """Every session symbol in the order given at /start, unranked and
        unfiltered, as of its last bar of the replayed day. One that has not
        traded yet that day is left out."""
        day = as_of.astimezone(ET).date()
        out = []
        for symbol, (times, rows) in self._rows_by_symbol.items():
            i = bisect_right(times, as_of - _BAR_LENGTH) - 1
            if i >= 0 and times[i].astimezone(ET).date() == day:
                out.append(self._with_forming(symbol, _row_to_scanner_row(rows[i]), as_of))
        return out

    def _with_forming(self, symbol: str, row: ScannerRow, as_of: datetime) -> ScannerRow:
        """The row moved on by the minutes since its last whole candle, where
        the chart has them: list and chart show one price."""
        forming = self._forming(symbol, as_of)
        if forming is None:
            return row
        change = (forming.close / row.prev_close - 1) * 100 if row.prev_close else row.pct_change
        return row.model_copy(
            update={
                "last_price": forming.close,
                "pct_change": change,
                "volume_today": row.volume_today + forming.volume,
                "day_high": max(row.day_high, forming.high),
                "day_low": min(row.day_low, forming.low),
            }
        )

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
        the price a replayed order should size/fill against: the last one the
        chart shows at `as_of`, None before the day's first trade. Call
        prepare_price first where the clock may stand inside a candle."""
        bars = self.bars_up_to(symbol, as_of)
        if not bars or bars[-1].timestamp < _midnight(as_of):
            return None
        return float(bars[-1].close)

    def day_high(self, symbol: str, as_of: datetime) -> float | None:
        for row in self._cohort(as_of):
            if row.symbol == symbol:
                forming = self._forming(symbol, as_of)
                return max(row.day_high, forming.high) if forming else row.day_high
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
        """This symbol's 5-minute candles from the start of the fetched range
        as they stood at `as_of` -- what the replay chart draws, so it never
        shows a price the replayed clock hasn't reached yet. Between two
        5-minute marks the last one is the candle still forming, built from
        the minutes that are over (see ensure_minutes; without them it is
        left out). Stray prints outside the regular session are trimmed (see
        stray_prints), after the cut: a wick is judged by the closes known at
        `as_of`. Returns the fetched bars (Alpaca's own Bar objects, or ones
        with the same fields, not _IntradayRow), which routers/replay.py
        serializes with the _bar_to_dict the live bars endpoint uses.
        """
        bars = self._bars_by_symbol.get(symbol) or []
        idx = _ended_by(bars, as_of, _BAR_LENGTH)
        first = min(bisect_left(bars, _midnight(as_of), key=_stamp), idx)
        settled = self._settled.get(symbol)
        if settled is None or settled[0] != first:
            settled = (first, without_strays(bars[:first]))
            self._settled[symbol] = settled
        forming = self._forming(symbol, as_of)
        return settled[1] + without_strays(bars[first:idx] + ([forming] if forming else []))

    # --- minutes ----------------------------------------------------------

    async def ensure_minutes(self, clients: AlpacaClients, symbol: str, as_of: datetime, fetch=None) -> None:
        """Hold `symbol`'s 1-minute bars of the replayed day and the
        MINUTE_SESSIONS - 1 before it. Only for what is looked at or traded:
        minutes for a whole session's universe would make starting one slow.
        One that returns nothing is remembered as empty. Raises what the
        fetch raises. `fetch` exists for tests."""
        symbol, day = symbol.upper(), as_of.astimezone(ET).date()
        if self._minutes.get(symbol, (None,))[0] == day:
            return
        async with self._minute_locks.setdefault(symbol, asyncio.Lock()):
            if self._minutes.get(symbol, (None,))[0] == day:
                return
            start, end = await asyncio.to_thread(_minute_window, day)
            bars = await (fetch or get_cached_stock_minute_bars)(clients, symbol, start, end)
            first = bisect_left(bars, _midnight(as_of), key=_stamp)
            before = await asyncio.to_thread(without_strays, bars[:first])
            self._minutes[symbol] = (day, before, bars[first:])

    async def prepare_price(self, clients: AlpacaClients, symbol: str, as_of: datetime) -> None:
        """Before reference_price: between two 5-minute marks the price is a
        minute's. Without the minutes it stays the last candle's."""
        if as_of.timestamp() % _BAR_LENGTH.total_seconds() == 0:
            return
        try:
            await self.ensure_minutes(clients, symbol, as_of)
        except Exception:
            logger.exception("Replay minute bars failed for %s", symbol)

    def minutes_up_to(self, symbol: str, as_of: datetime) -> list:
        """The 1-minute bars ensure_minutes holds, as known at `as_of`."""
        held = self._minutes.get(symbol)
        if held is None or held[0] != as_of.astimezone(ET).date():
            return []
        _day, before, bars = held
        return before + without_strays(bars[: _ended_by(bars, as_of, _MINUTE)])

    def _forming(self, symbol: str, as_of: datetime) -> TrimmedBar | None:
        held = self._minutes.get(symbol)
        if held is None or held[0] != as_of.astimezone(ET).date():
            return None
        seconds = as_of.timestamp() % _BAR_LENGTH.total_seconds()
        opened = as_of - timedelta(seconds=seconds)
        bars = held[2]
        part = bars[bisect_left(bars, opened, key=_stamp) : _ended_by(bars, as_of, _MINUTE)]
        if not part:
            return None
        volume = sum(b.volume for b in part)
        priced = [(getattr(b, "vwap", None) or b.close) * b.volume for b in part]
        return TrimmedBar(
            symbol=symbol,
            # In the feed's own timezone object: pandas refuses a column with two.
            timestamp=opened.astimezone(part[0].timestamp.tzinfo),
            open=part[0].open,
            high=max(b.high for b in part),
            low=min(b.low for b in part),
            close=part[-1].close,
            volume=volume,
            trade_count=None,
            vwap=sum(priced) / volume if volume else None,
        )


def _stamp(bar) -> datetime:
    return bar.timestamp


def _ended_by(bars: list, as_of: datetime, length: timedelta) -> int:
    """How many of `bars` (chronological) were over at `as_of`. A bar is
    stamped with its start: one stamped 10:00 holds the prices up to its end."""
    return bisect_right(bars, as_of - length, key=_stamp)


def _midnight(as_of: datetime) -> datetime:
    return datetime.combine(as_of.astimezone(ET).date(), time(0), tzinfo=ET)


def _minute_window(day: date) -> tuple[datetime, datetime]:
    """MINUTE_SESSIONS trading days ending with `day`, extended hours too."""
    sessions = sorted(d for d in sessions_between(day - timedelta(days=14), day) if d < day)
    first = sessions[-(MINUTE_SESSIONS - 1)] if len(sessions) >= MINUTE_SESSIONS - 1 else day
    return (
        datetime.combine(first, PREMARKET_START, tzinfo=ET),
        datetime.combine(day + timedelta(days=1), time(0), tzinfo=ET),
    )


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
