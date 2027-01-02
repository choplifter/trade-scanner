"""Opening range breakouts on "stocks in play", against a random pick.

Zarattini, Barbon, Aziz: "A Profitable Day Trading Strategy For The U.S.
Equity Market", 2024 (sample 2016-2023):

- Eligible on a day: opens above $5, traded over 1,000,000 shares a day and
  has an ATR above $0.50, both over the 14 sessions before.
- Relative volume: shares in the first five minutes over their average in the
  first five minutes of the 14 sessions before. The 20 highest at or above 1.
- The first 5-minute candle gives the direction. A stop order at its high
  (rising candle) or low (falling); an unchanged candle is no trade.
- Stop 10 % of the ATR from the entry, otherwise out at the bell.
- Each position gets a twentieth of the account, sized to lose 1 % of that at
  the stop, at most four times levered.

Everything that selects is as known at 9:35 that day: prices and volumes in
that day's share count, and the symbols include those delisted since. The
same rules run on 20 eligible stocks drawn at random, which is what tells
whether the relative volume does anything.

Entries and exits are read off 1-minute candles. In the minute of the entry a
candle cannot say whether a low under the stop came before or after the fill,
which with a stop this close decides many trades; for those the minute's
single trades are fetched (see fetch_worst).
"""

import logging
import math
import pickle
import random
import threading
import time as clock
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import numpy as np

from app.alpaca.client import AlpacaClients
from app.alpaca.universe import _PLAIN_TICKER_RE, _fetch_active_equity_assets, _looks_like_etf, _looks_like_warrant
from app.services.market_clock import ET, sessions_between

logger = logging.getLogger(__name__)

CACHE_DIR = Path(__file__).resolve().parent.parent.parent / ".cache" / "stocks_in_play"
WINDOW = 14
MIN_PRICE, MIN_VOLUME, MIN_ATR = 5.0, 1_000_000, 0.50
PICKS = 20
STOP_ATR = 0.10
SAMPLE = 10  # one trade in so many has its spread looked up
STOPS = (0.05, 0.25, 0.5, 1.0)  # tried besides
RISK, MAX_LEVERAGE = 0.01, 4.0
YEAR = 252
RANGE = timedelta(minutes=5)
COSTS = (0.0, 1.0, 2.0, 5.0, 10.0)
_THREADS = 8
_ATTEMPTS = 4


# --- fetching ----------------------------------------------------------


def _pages(clients: AlpacaClients, kind: str, symbols: list[str], start: datetime, end: datetime, **options):
    """Yields (symbol, rows) page by page, as the feed's own JSON: tens of
    millions of candles, too many to turn into the SDK's objects."""
    params = {
        "symbols": ",".join(symbols), "start": start.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "end": end.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"), "feed": clients.feed.value, "limit": 10_000, **options,
    }
    while True:
        for attempt in range(1, _ATTEMPTS + 1):
            try:
                page = clients.data.get(f"/stocks/{kind}", params)
                break
            except Exception:
                if attempt == _ATTEMPTS:
                    raise
                clock.sleep(2 * attempt)
        yield from ((page or {}).get(kind) or {}).items()
        token = (page or {}).get("next_page_token")
        if not token:
            return
        params["page_token"] = token


def fetch_bars(clients: AlpacaClients, symbols: list[str], timeframe: str, start: datetime, end: datetime, adjustment: str):
    return _pages(clients, "bars", symbols, start, end, timeframe=timeframe, adjustment=adjustment)


def _chunks(items: list, size: int) -> list[list]:
    return [items[i : i + size] for i in range(0, len(items), size)]


def _parallel(jobs: list, work, label: str) -> None:
    done, lock, began = 0, threading.Lock(), clock.monotonic()

    def one(job):
        nonlocal done
        work(job)
        with lock:
            done += 1
            if done % 100 == 0 or done == len(jobs):
                logger.info("Stocks in play: %s %d/%d (%.0fs)", label, done, len(jobs), clock.monotonic() - began)

    with ThreadPoolExecutor(_THREADS) as pool:
        for _ in pool.map(one, jobs):
            pass


_LAST_SYMBOL = {
    "cash_mergers": "acquiree_symbol", "stock_mergers": "acquiree_symbol", "stock_and_cash_mergers": "acquiree_symbol",
    "worthless_removals": "symbol", "name_changes": "old_symbol",
}


def _gone_symbols(clients: AlpacaClients, since: date, funds: set[str]) -> set[str]:
    """Tickers that ended since then: taken over, worthless, or renamed (a
    bankrupt stock moves to a new one over the counter). The asset list has
    them under other names at best, but their candles are still there."""
    params = {
        "types": "cash_merger,stock_merger,stock_and_cash_merger,worthless_removal,name_change",
        "start": since.isoformat(), "end": datetime.now(ET).date().isoformat(), "limit": 1000,
    }
    found = set()
    while True:
        page = clients.corporate_actions.get("/corporate-actions", params) or {}
        for kind, rows in (page.get("corporate_actions") or {}).items():
            key = _LAST_SYMBOL.get(kind)
            found |= {r.get(key) or "" for r in rows if key and r.get("new_symbol") not in funds}
        if not page.get("next_page_token"):
            return found
        params["page_token"] = page["next_page_token"]


def stock_symbols(clients: AlpacaClients, since: date) -> list[str]:
    """Every plain stock ticker since then, those no longer listed included."""
    found = {a.symbol: a.name for a in _fetch_active_equity_assets(clients)}
    gone = _gone_symbols(clients, since, {s for s, name in found.items() if _looks_like_etf(name)}) - found.keys()
    for row in clients.trading.get("/assets", {"status": "inactive", "asset_class": "us_equity"}) or []:
        found.setdefault(row.get("symbol") or "", row.get("name"))
    for symbol in gone:
        found.setdefault(symbol, None)
    logger.info("Stocks in play: %d tickers ended since %s", len(gone), since)
    return sorted(
        s for s, name in found.items() if _PLAIN_TICKER_RE.match(s) and not _looks_like_etf(name) and not _looks_like_warrant(name)
    )


def _without_doubles(adjusted: dict[str, np.ndarray]) -> dict[str, np.ndarray]:
    """A renamed stock comes back whole under its new ticker and up to the
    change under its old one: the longer history stays."""
    seen: dict[tuple, set[str]] = defaultdict(set)
    out = {}
    for symbol, rows in sorted(adjusted.items(), key=lambda kv: (-np.count_nonzero(~np.isnan(kv[1][3])), kv[0])):
        dollars = rows[3] * rows[4]  # the same however a later split adjusted the two
        days = [(int(d), f"{dollars[d]:.4g}") for d in np.flatnonzero(dollars > 0)]
        if len(days) >= 3:
            one, two, three = (seen.get(d, set()) for d in days[-3:])
            if one & two or two & three or one & three:
                continue
        for d in days:
            seen[d].add(symbol)
        out[symbol] = rows
    return out


@dataclass
class Daily:
    """Daily candles as [symbol, session], split-adjusted; `factor` turns an
    adjusted price back into what was quoted that day."""

    symbols: list[str]
    days: list[date]
    open: np.ndarray
    high: np.ndarray
    low: np.ndarray
    close: np.ndarray
    volume: np.ndarray
    factor: np.ndarray


def fetch_daily(clients: AlpacaClients, days: list[date]) -> Daily:
    column = {d: i for i, d in enumerate(days)}
    start = datetime.combine(days[0], datetime.min.time(), tzinfo=ET)
    end = datetime.combine(days[-1], datetime.max.time(), tzinfo=ET)

    def table(symbols: list[str], adjustment: str, keys: str) -> dict[str, np.ndarray]:
        rows: dict[str, np.ndarray] = {}
        lock = threading.Lock()

        def work(chunk):
            for symbol, bars in fetch_bars(clients, chunk, "1Day", start, end, adjustment):
                with lock:
                    own = rows.setdefault(symbol, np.full((len(keys), len(days)), np.nan))
                for b in bars:
                    at = column.get(datetime.fromisoformat(b["t"]).astimezone(ET).date())
                    if at is not None:
                        own[:, at] = [b[k] for k in keys]

        _parallel(_chunks(symbols, 100), work, f"daily candles ({adjustment})")
        return rows

    adjusted = table(stock_symbols(clients, days[0]), "split", "ohlcv")
    # Dollars traded do not change with a split: under this on every day, a
    # symbol can never have met price and volume together.
    floor = MIN_PRICE * MIN_VOLUME / 2
    adjusted = _without_doubles({s: a for s, a in adjusted.items() if np.nanmax(a[3] * a[4]) >= floor})
    kept = sorted(adjusted)
    raw = table(kept, "raw", "c")
    kept = [s for s in kept if s in raw]
    o, h, l, c, v = (np.array([adjusted[s][k] for s in kept]) for k in range(5))
    return Daily(kept, days, o, h, l, c, v, np.array([raw[s][0] for s in kept]) / c)


def eligible(daily: Daily) -> tuple[np.ndarray, np.ndarray]:
    """Which symbols qualify on each session, and their ATR, in that day's
    prices. Both averages end the session before."""
    previous = np.full_like(daily.close, np.nan)
    previous[:, 1:] = daily.close[:, :-1]
    true_range = np.fmax(daily.high, previous) - np.fmin(daily.low, previous)
    true_range[np.isnan(previous)] = np.nan

    def before(values: np.ndarray) -> np.ndarray:
        out = np.full_like(values, np.nan)
        for d in range(WINDOW, values.shape[1]):
            out[:, d] = values[:, d - WINDOW : d].mean(axis=1)  # a gap in the history disqualifies
        return out

    atr = before(true_range) * daily.factor
    volume = before(daily.volume) / daily.factor
    with np.errstate(invalid="ignore"):
        return (daily.open * daily.factor > MIN_PRICE) & (volume > MIN_VOLUME) & (atr > MIN_ATR), atr


class DayCache:
    """{day: {symbol: value}} on disk, a file per month; remembers a symbol
    asked for in vain, so a second run fetches nothing."""

    def __init__(self, folder: Path, name: str):
        self._folder, self._name = folder, name
        self._months: dict[str, dict] = {}
        folder.mkdir(parents=True, exist_ok=True)

    def _path(self, month: str) -> Path:
        return self._folder / f"{self._name}-{month}.pkl"

    def load(self, day: date) -> dict:
        month = f"{day:%Y-%m}"
        if month not in self._months:
            path = self._path(month)
            self._months[month] = pickle.loads(path.read_bytes()) if path.exists() else {}
        return self._months[month].setdefault(day, {})

    def save(self, month: str) -> None:
        partial = self._path(month).with_suffix(".tmp")
        partial.write_bytes(pickle.dumps(self._months[month]))
        partial.replace(self._path(month))

    def fill(self, wanted: dict[date, list[str]], fetch, label: str) -> None:
        """fetch(day, symbols) -> {symbol: value} for what is missing."""
        months: dict[str, list] = defaultdict(list)
        for day, symbols in wanted.items():
            missing = [s for s in symbols if s not in self.load(day)]
            if missing:
                months[f"{day:%Y-%m}"].append((day, missing))

        for month, jobs in sorted(months.items()):
            def work(job):
                day, symbols = job
                got = fetch(day, symbols)
                self._months[month][day].update({s: got.get(s) for s in symbols})

            _parallel(jobs, work, f"{label} {month}")
            self.save(month)


def fetch_first_candles(clients: AlpacaClients, opened: datetime, symbols: list[str]) -> dict[str, tuple]:
    out = {}
    for chunk in _chunks(symbols, 400):
        for symbol, bars in fetch_bars(clients, chunk, "5Min", opened, opened + timedelta(minutes=1), "raw"):
            b = bars[0]
            out[symbol] = (b["o"], b["h"], b["l"], b["c"], b["v"])
    return out


def fetch_minutes(clients: AlpacaClients, opened: datetime, closed: datetime, symbols: list[str]) -> dict[str, np.ndarray]:
    """Candles from after the opening range to the bell: minutes since the
    open, then open, high, low, close."""
    rows = defaultdict(list)
    for symbol, bars in fetch_bars(clients, symbols, "1Min", opened + RANGE, closed - timedelta(minutes=1), "raw"):
        for b in bars:
            minute = (datetime.fromisoformat(b["t"]) - opened).total_seconds() / 60
            rows[symbol].append((minute, b["o"], b["h"], b["l"], b["c"]))
    return {s: np.array(r, dtype=np.float32) for s, r in rows.items()}


# Sale conditions of prints that set no high or low, or come late: odd lots,
# averages, derivatives, out-of-sequence and extended-hours reports.
_NO_PRICE = frozenset("BCHIMNPQRTUVWZ479")


def fetch_worst(clients: AlpacaClients, pick: "Pick", at: datetime) -> float | None:
    """The price furthest against the trade after its entry, within the
    minute of the entry; None without a usable print."""
    side = direction(pick)
    level = pick.candle[1] if side > 0 else pick.candle[2]
    worst = None
    for _symbol, trades in _pages(clients, "trades", [pick.symbol], at, at + timedelta(minutes=1)):
        for t in trades:
            if _NO_PRICE.intersection(t.get("c") or ()):
                continue
            if worst is not None:
                worst = min(worst, side * t["p"])
            elif side * t["p"] >= side * level:
                worst = side * t["p"]
    return None if worst is None else side * worst


def fetch_half_spread(clients: AlpacaClients, symbol: str, at: datetime) -> float | None:
    """Half the distance of bid and ask at that moment, in bp of the price:
    what a market order pays on one side before any slippage."""
    for _symbol, quotes in _pages(clients, "quotes", [symbol], at, at + timedelta(minutes=1), limit=1):
        bid, ask = quotes[0].get("bp") or 0, quotes[0].get("ap") or 0
        return (ask - bid) / (ask + bid) * 10_000 if 0 < bid <= ask else None
    return None


# --- selection and replay ----------------------------------------------


@dataclass(frozen=True)
class Pick:
    day: date
    symbol: str
    rank: int  # 0 is the most relative volume; -1 for the random draw
    relative_volume: float
    atr: float
    candle: tuple  # open, high, low, close, volume of the first five minutes


@dataclass(frozen=True)
class Trade:
    pick: Pick
    side: int
    minute: int
    entry: float
    exit: float
    stopped: bool
    risk: float  # entry to stop, per share
    exit_minute: int
    cost: float = 0.0  # both sides, per share

    @property
    def r(self) -> float:
        return (self.side * (self.exit - self.entry) - self.cost) / self.risk

    @property
    def ret(self) -> float:
        """On its twentieth of the account."""
        size = min(RISK / (self.risk / self.entry), MAX_LEVERAGE)
        return size * (self.side * (self.exit - self.entry) - self.cost) / self.entry


def select(daily: Daily, mask: np.ndarray, atr: np.ndarray, first: DayCache) -> tuple[list[Pick], list[Pick]]:
    """The day's stocks in play, and as many drawn from everything eligible."""
    played, drawn = [], []
    for d in range(WINDOW, len(daily.days)):
        day = daily.days[d]
        today = first.load(day)
        past = [first.load(daily.days[k]) for k in range(d - WINDOW, d)]
        ranked = []
        for s in np.flatnonzero(mask[:, d]):
            symbol = daily.symbols[s]
            candle = today.get(symbol)
            if not candle:
                continue
            # In today's share count; a session without a print counts as none.
            shares = [(p.get(symbol) or (0,) * 5)[4] * daily.factor[s, d - WINDOW + k] / daily.factor[s, d] for k, p in enumerate(past)]
            usual = sum(shares) / WINDOW
            if usual > 0:
                ranked.append((candle[4] / usual, symbol, float(atr[s, d]), candle))
        ranked.sort(reverse=True)
        played += [Pick(day, sym, i, rv, a, c) for i, (rv, sym, a, c) in enumerate(ranked[:PICKS]) if rv >= 1]
        chosen = random.Random(day.toordinal()).sample(ranked, min(PICKS, len(ranked)))
        drawn += [Pick(day, sym, -1, rv, a, c) for rv, sym, a, c in chosen]
    return played, drawn


def direction(pick: Pick) -> int:
    o, _h, _l, c, _volume = pick.candle
    return (c > o) - (c < o)


def unclear(pick: Pick, minutes: np.ndarray | None) -> int | None:
    """The minute of the entry when its candle reaches the closest stop tried
    but may have done so before the fill; None when there is no question."""
    t = replay(pick, minutes, STOPS[0])
    if t is None or not t.stopped:
        return None
    opened = float(minutes[minutes[:, 0] == t.minute][0, 1])
    level = pick.candle[1] if t.side > 0 else pick.candle[2]
    at_open = t.side * round(opened, 4) >= t.side * level  # then the whole candle came after the fill
    return None if at_open or t.exit_minute != t.minute else t.minute


def replay(
    pick: Pick, minutes: np.ndarray | None, stop_atr: float = STOP_ATR, worst: float | None = None
) -> Trade | None:
    """`worst` is fetch_worst's answer for the entry minute; without it that
    minute's whole candle counts, so a doubtful stop is a stop."""
    _o, h, l, _c, _volume = pick.candle
    side = direction(pick)
    if not side or minutes is None or not len(minutes):
        return None
    level = h if side > 0 else l
    # Turned upside down, a short is a long.
    opens, closes = side * minutes[:, 1].astype(float), side * minutes[:, 4].astype(float)
    highs, lows = (minutes[:, 2], minutes[:, 3]) if side > 0 else (-minutes[:, 3], -minutes[:, 2])
    # The feed's cents, free of the 32-bit rounding that would miss a touch.
    highs, lows, opens, closes = (np.round(x.astype(float), 4) for x in (highs, lows, opens, closes))
    hit = np.flatnonzero(highs >= side * level)
    if not len(hit):
        return None
    i = int(hit[0])
    entry = max(opens[i], side * level)
    risk = stop_atr * pick.atr
    stop = entry - risk

    def done(price: float, stopped: bool, k: int) -> Trade:
        return Trade(pick, side, int(minutes[i, 0]), side * entry, side * price, stopped, risk, int(minutes[k, 0]))

    if (lows[i] if worst is None else side * worst) <= stop:
        return done(stop, True, i)
    later = np.flatnonzero(lows[i + 1 :] <= stop)
    if len(later):
        k = i + 1 + int(later[0])
        return done(min(opens[k], stop), True, k)
    return done(closes[-1], False, len(minutes) - 1)


def with_cost(trade: Trade, bps: float) -> Trade:
    return replace(trade, cost=(trade.entry + trade.exit) * bps / 10_000)


# --- figures -----------------------------------------------------------


def _t(values: list[float]) -> float | None:
    if len(values) < 2:
        return None
    spread = float(np.std(values, ddof=1))
    return float(np.mean(values)) / (spread / math.sqrt(len(values))) if spread else None


def summarise(trades: list[Trade], days: list[date], label: str, slots: int = PICKS) -> dict:
    """`t` is over days, not trades: twenty breakouts on one morning rise and
    fall together and are not twenty observations."""
    by_day: dict[date, list[Trade]] = defaultdict(list)
    for t in trades:
        by_day[t.pick.day].append(t)
    if not trades:
        return {"label": label, "trades": 0}
    returns = [sum(t.ret for t in by_day.get(d, ())) / slots for d in days]
    equity = np.cumprod(1 + np.array(returns))
    spread = float(np.std(returns, ddof=1)) if len(days) > 1 else 0.0
    return {
        "label": label,
        "trades": len(trades),
        "won": sum(t.r > 0 for t in trades) / len(trades),
        "stopped": sum(t.stopped for t in trades) / len(trades),
        "avg_r": float(np.mean([t.r for t in trades])),
        "t": _t([float(np.mean([t.r for t in own])) for own in by_day.values()]),
        "risk_pct": float(np.median([t.risk / t.entry for t in trades])) * 100,
        "yearly": float(equity[-1] ** (YEAR / len(days)) - 1) if equity[-1] > 0 else -1.0,
        "sharpe": float(np.mean(returns)) / spread * math.sqrt(YEAR) if spread else None,
        "drawdown": float(np.max(1 - equity / np.maximum.accumulate(np.maximum(equity, 1)))),
    }


def report(played: list[Pick], drawn: list[Pick], minutes: DayCache, worst: DayCache, days: list[date], cost_bps: float) -> list[dict]:
    def run(picks, bps=cost_bps, **kwargs):
        found = (replay(p, minutes.load(p.day).get(p.symbol), worst=worst.load(p.day).get(p.symbol), **kwargs) for p in picks)
        return [with_cost(t, bps) for t in found if t]

    main = run(played)
    rows = [
        summarise(main, days, f"In play, {cost_bps:g} bp"),
        summarise(run(drawn), days, "Random eligible stocks"),
        summarise([t for t in main if t.side > 0], days, "In play: long"),
        summarise([t for t in main if t.side < 0], days, "In play: short"),
        summarise([t for t in main if t.pick.rank < 5], days, "In play: top 5", 5),
    ]
    for year in sorted({d.year for d in days}):
        rows.append(summarise([t for t in main if t.pick.day.year == year], [d for d in days if d.year == year], f"In play: {year}"))
    rows += [summarise(run(played, bps), days, f"In play at {bps:g} bp") for bps in COSTS if bps != cost_bps]
    rows += [summarise(run(played, stop_atr=s), days, f"In play, stop {s:.0%} of ATR") for s in STOPS]
    return rows


def run_stocks_in_play_study(
    clients: AlpacaClients, lookback_days: int = 1100, cost_bps: float = 2.0, cache_dir: Path = CACHE_DIR
) -> dict:
    """Blocking, and minutes long the first time; what it fetched stays on
    disk, so an interrupted run goes on where it stopped."""
    last = datetime.now(ET).date() - timedelta(days=1)
    sessions = sessions_between(last - timedelta(days=lookback_days), last)
    days = sorted(sessions)
    cache_dir.mkdir(parents=True, exist_ok=True)
    path = cache_dir / "daily.pkl"
    daily = pickle.loads(path.read_bytes()) if path.exists() else None
    if daily is None or daily.days[-1] != days[-1] or daily.days[0] > days[0]:
        daily = fetch_daily(clients, days)
        path.write_bytes(pickle.dumps(daily))
    days = daily.days
    sessions = sessions_between(days[0], days[-1])
    mask, atr = eligible(daily)

    # The candles a day's ranking needs: its own, and the 14 sessions before.
    first = DayCache(cache_dir, "first")
    needed = {
        day: [daily.symbols[s] for s in np.flatnonzero(mask[:, d : d + WINDOW + 1].any(axis=1))] for d, day in enumerate(days)
    }
    first.fill(needed, lambda day, symbols: fetch_first_candles(clients, sessions[day][0], symbols), "first candles")

    played, drawn = select(daily, mask, atr, first)
    wanted: dict[date, set] = defaultdict(set)
    for pick in played + drawn:
        wanted[pick.day].add(pick.symbol)
    minutes = DayCache(cache_dir, "minutes")
    minutes.fill(
        {day: sorted(symbols) for day, symbols in wanted.items()},
        lambda day, symbols: fetch_minutes(clients, *sessions[day], symbols), "minute candles",
    )
    asked = {(p.day, p.symbol): p for p in played + drawn if unclear(p, minutes.load(p.day).get(p.symbol)) is not None}
    doubtful: dict[date, list[str]] = defaultdict(list)
    for day, symbol in sorted(asked):
        doubtful[day].append(symbol)

    def resolve(day: date, symbols: list[str]) -> dict[str, float | None]:
        out = {}
        for symbol in symbols:
            pick = asked[day, symbol]
            out[symbol] = fetch_worst(
                clients, pick, sessions[day][0] + timedelta(minutes=unclear(pick, minutes.load(day)[symbol]))
            )
        return out

    worst = DayCache(cache_dir, "worst")
    worst.fill(doubtful, resolve, "entry minutes")

    # What a side really costs, at the start of the minute of the entry.
    entered: dict[date, dict[str, int]] = defaultdict(dict)
    for p in played:
        if (p.day.toordinal() + p.rank) % SAMPLE == 0 and (t := replay(p, minutes.load(p.day).get(p.symbol))):
            entered[p.day][p.symbol] = t.minute
    spreads = DayCache(cache_dir, "spread")
    spreads.fill(
        {day: sorted(own) for day, own in entered.items()},
        lambda day, symbols: {
            s: fetch_half_spread(clients, s, sessions[day][0] + timedelta(minutes=entered[day][s])) for s in symbols
        }, "spreads",
    )
    traded = days[2 * WINDOW :]  # the first with a full ATR and a full volume history
    return {
        "sessions": len(traded), "first": traded[0], "last": traded[-1],
        "eligible": float(mask[:, 2 * WINDOW :].sum(axis=0).mean()),
        "half_spreads": [x for day, own in entered.items() if day >= traded[0] for s in own if (x := spreads.load(day).get(s)) is not None],
        "rows": report(*([p for p in picks if p.day >= traded[0]] for picks in (played, drawn)), minutes, worst, traded, cost_bps),
    }
