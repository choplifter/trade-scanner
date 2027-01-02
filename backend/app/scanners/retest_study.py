"""Entering a breakout at once, or waiting for the retest of its level: SPY
and QQQ, minute by minute.

- Levels: high and low of the first 15 minutes, and of the premarket.
- Breakout: a 5-minute candle closes beyond the level, the one before it did
  not. From 9:45 to 11:30 ET, the first per level.
- Direct: in at the next minute's open.
- Retest on 1, 3 or 5 minutes: within an hour of the breakout price touches
  the level (TOUCH of the price around it counts), and a candle closes on the
  breakout's side again; in at the next minute's open. No trade once a
  5-minute candle closes on the wrong side, or price reached the stop.
- Limit: an order at the level for the same hour, filled when price trades
  through it, under the same two conditions.
- Stop: half the height of the first 15 minutes behind the level, the same
  for every entry, so that only the entry differs. "Tight" puts it just
  behind the worst price since the breakout instead, which is what a retest
  is said to allow.
- Exit: 2R, or 15 minutes before the bell.

A minute touching stop and target counts as stopped, one opening beyond the
stop fills at its open. Costs are charged on both sides. What decides is the
result per breakout: one that never came back is a zero for the retest, and
those are the ones that ran.
"""

import logging
import math
import pickle
from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import numpy as np

from app.alpaca.client import AlpacaClients
from app.market_data.stray_prints import price_range
from app.scanners.stocks_in_play_study import _parallel, fetch_bars
from app.services.market_clock import ET, PREMARKET_START, sessions_between

logger = logging.getLogger(__name__)

CACHE_DIR = Path(__file__).resolve().parent.parent.parent / ".cache" / "retest"
PAIR = ("SPY", "QQQ")
RANGE, LAST_BREAK, WAIT, FLAT_BEFORE = 15, 120, 60, 15  # minutes
TOUCH = 0.0002
TARGET_R = 2.0
ENTRIES = ("direct", "retest 1m", "retest 3m", "retest 5m", "retest 1m tight", "retest 3m tight", "retest 5m tight", "limit")
_MIN_PREMARKET = 30  # minutes that traded; fewer make no range


@dataclass
class Day:
    """One regular session: [minute, field] with open, high, low, close."""

    premarket: tuple[float, float] | None  # high, low
    prices: np.ndarray


@dataclass(frozen=True)
class Breakout:
    symbol: str
    day: date
    level: str  # "opening range" | "premarket"
    side: int
    at: int  # minutes after the open at which the candle had closed
    price: float
    results: dict  # entry -> (R before costs, R a basis point per side costs), None without a trade


# --- data --------------------------------------------------------------


def build_day(rows: list[tuple[datetime, float, float, float, float]], opened: datetime, closed: datetime) -> Day | None:
    """None for a session with more than a few minutes missing."""
    length = int((closed - opened).total_seconds() // 60)
    prices = np.full((length, 4), np.nan)
    before = []
    for at, *ohlc in rows:
        minute = int((at - opened).total_seconds() // 60)
        if 0 <= minute < length:
            prices[minute] = ohlc
        elif minute < 0:
            before.append(SimpleNamespace(timestamp=at, open=ohlc[0], high=ohlc[1], low=ohlc[2], close=ohlc[3]))
    empty = np.isnan(prices[:, 0])
    if empty[0] or empty.sum() > 5:
        return None
    for m in np.flatnonzero(empty):
        prices[m] = prices[m - 1, 3]
    return Day(price_range(before) if len(before) >= _MIN_PREMARKET else None, prices)


def fetch_days(clients: AlpacaClients, sessions: dict, folder: Path) -> dict[str, dict[date, Day]]:
    """{symbol: {day: Day}}, a file per symbol and quarter."""
    folder.mkdir(parents=True, exist_ok=True)
    quarters: dict[str, list[date]] = defaultdict(list)
    for day in sorted(sessions):
        quarters[f"{day.year}Q{(day.month + 2) // 3}"].append(day)
    out: dict[str, dict[date, Day]] = {s: {} for s in PAIR}

    def work(job):
        symbol, quarter, days = job
        path = folder / f"{symbol}-{quarter}-{days[0]}-{days[-1]}.pkl"
        if path.exists():
            out[symbol].update(pickle.loads(path.read_bytes()))
            return
        rows = defaultdict(list)
        start = datetime.combine(days[0], PREMARKET_START, tzinfo=ET)
        end = sessions[days[-1]][1] - timedelta(minutes=1)
        for _symbol, bars in fetch_bars(clients, [symbol], "1Min", start, end, "raw"):
            for b in bars:
                at = datetime.fromisoformat(b["t"]).astimezone(ET)
                if at.time() >= PREMARKET_START:
                    rows[at.date()].append((at, b["o"], b["h"], b["l"], b["c"]))
        built = {d: build_day(rows[d], *sessions[d]) for d in days if rows.get(d)}
        built = {d: day for d, day in built.items() if day is not None}
        path.write_bytes(pickle.dumps(built))
        out[symbol].update(built)

    _parallel([(s, q, d) for s in PAIR for q, d in quarters.items()], work, "retest minutes")
    return out


# --- one breakout ------------------------------------------------------


def _play(prices: np.ndarray, side: int, minute: int, entry: float, stop: float, filled_inside: bool = False) -> tuple | None:
    """(R before costs, R per basis point a side) of a trade entered in
    `minute`. `filled_inside`: entered during it, so its target does not count
    -- the high may have come first -- while its stop does."""
    risk = side * (entry - stop)
    if risk <= 0:
        return None
    target = entry + side * TARGET_R * risk
    flat_at = len(prices) - FLAT_BEFORE
    out = prices[flat_at, 0]
    for m in range(minute, flat_at):
        opened, high, low, _ = prices[m]
        inside = filled_inside and m == minute
        if not inside and side * (opened - stop) <= 0:
            out = opened
            break
        if side * ((low if side > 0 else high) - stop) <= 0:
            out = stop
            break
        if not inside and side * ((high if side > 0 else low) - target) >= 0:
            out = target
            break
    return side * (out - entry) / risk, (entry + out) / 10_000 / risk


def _candle_close(prices: np.ndarray, end: int) -> float:
    return prices[end - 1, 3]


def _retest(prices, side, level, stop, at, step, touch) -> tuple[int, float] | None:
    """(minute of the entry, worst price since the breakout)."""
    worst, touched = side * math.inf, False
    for m in range(at, min(at + WAIT, len(prices) - FLAT_BEFORE - 1)):
        against = prices[m, 2] if side > 0 else prices[m, 1]
        worst = min(worst, against) if side > 0 else max(worst, against)
        if side * (worst - stop) <= 0:
            return None
        touched = touched or side * (worst - level) <= touch
        over = m + 1
        beyond = side * (prices[m, 3] - level) > 0
        # A candle counts only whole: begun after the breakout's had closed.
        if over % step == 0 and over - step >= at and touched and beyond:
            return over, worst
        if over % 5 == 0 and not beyond:
            return None
    return None


def _limit(prices, side, level, stop, at) -> tuple[int, float] | None:
    for m in range(at, min(at + WAIT, len(prices) - FLAT_BEFORE - 1)):
        opened, high, low, close = prices[m]
        if side * ((low if side > 0 else high) - level) < 0:
            return m, (opened if side * (opened - level) < 0 else level)
        if (m + 1) % 5 == 0 and side * (close - level) <= 0:
            return None
    return None


def breakouts(symbol: str, day: date, data: Day, touch: float = TOUCH) -> list[Breakout]:
    prices = data.prices
    high, low = prices[:RANGE, 1].max(), prices[:RANGE, 2].min()
    room = (high - low) / 2
    if room <= 0:
        return []
    levels = [("opening range", 1, high), ("opening range", -1, low)]
    if data.premarket:
        levels += [("premarket", 1, data.premarket[0]), ("premarket", -1, data.premarket[1])]
    out = []
    for name, side, level in levels:
        for at in range(RANGE + 5, LAST_BREAK + 1, 5):
            if side * (_candle_close(prices, at) - level) > 0 >= side * (_candle_close(prices, at - 5) - level):
                break
        else:
            continue
        stop, near = level - side * room, touch * level
        results = {"direct": _play(prices, side, at, prices[at, 0], stop)}
        for step in (1, 3, 5):
            found = _retest(prices, side, level, stop, at, step, near)
            results[f"retest {step}m"] = results[f"retest {step}m tight"] = None
            if found:
                minute, worst = found
                entry = prices[minute, 0]
                results[f"retest {step}m"] = _play(prices, side, minute, entry, stop)
                results[f"retest {step}m tight"] = _play(prices, side, minute, entry, min(worst, level) - near if side > 0 else max(worst, level) + near)
        found = _limit(prices, side, level, stop, at)
        results["limit"] = _play(prices, side, *found, stop, filled_inside=True) if found else None
        out.append(Breakout(symbol, day, name, side, at, prices[at, 0], results))
    return out


# --- the report --------------------------------------------------------


def _mean_t(values: np.ndarray) -> tuple[float | None, float | None]:
    if len(values) < 2:
        return (float(values[0]) if len(values) else None), None
    spread = values.std(ddof=1)
    return float(values.mean()), float(values.mean() / (spread / math.sqrt(len(values)))) if spread else None


def net(result: tuple | None, cost_bps: float) -> float:
    return 0.0 if result is None else result[0] - result[1] * cost_bps


def compare(found: list[Breakout], entry: str, cost_bps: float) -> dict:
    """One way in against the direct one, over the same breakouts."""
    taken = [b for b in found if b.results[entry]]
    rs = np.array([net(b.results[entry], cost_bps) for b in taken])
    per = np.array([net(b.results[entry], cost_bps) for b in found])
    gain = per - np.array([net(b.results["direct"], cost_bps) for b in found])
    avg, t = _mean_t(rs)
    better, better_t = _mean_t(gain) if entry != "direct" else (None, None)
    middle = sorted(b.day for b in found)[len(found) // 2] if found else None
    halves = [_mean_t(gain[[(b.day < middle) == early for b in found]])[0] for early in (True, False)] if found else [None, None]
    missed = np.array([net(b.results["direct"], cost_bps) for b in found if not b.results[entry]])
    return {
        "entry": entry, "breakouts": len(found), "trades": len(taken),
        "won": float((rs > 0).mean()) if len(rs) else None, "avg_r": avg, "t": t,
        "gross_r": float(np.mean([b.results[entry][0] for b in taken])) if taken else None,
        "per_breakout": float(per.mean()) if len(per) else None, "gain": better, "gain_t": better_t,
        "gain_halves": halves if entry != "direct" else [None, None],
        "missed_direct": float(missed.mean()) if len(missed) else None,
    }


def report(found: list[Breakout], cost_bps: float) -> list[dict]:
    rows = []
    for symbol in PAIR:
        for level in ("opening range", "premarket"):
            own = [b for b in found if b.symbol == symbol and b.level == level]
            rows += [{"symbol": symbol, "level": level, **compare(own, entry, cost_bps)} for entry in ENTRIES]
    return rows


def run_retest_study(
    clients: AlpacaClients, lookback_days: int = 1100, cost_bps: float = 1.0, cache_dir: Path = CACHE_DIR
) -> dict:
    """Blocking; what it fetched stays on disk."""
    last = datetime.now(ET).date() - timedelta(days=1)
    sessions = sessions_between(last - timedelta(days=lookback_days), last)
    days = fetch_days(clients, sessions, cache_dir)
    found = [b for s in PAIR for d in sorted(days[s]) for b in breakouts(s, d, days[s][d])]
    held = sorted(set().union(*(days[s] for s in PAIR)))
    return {
        "sessions": len(held), "first": held[0] if held else None, "last": held[-1] if held else None,
        "rows": report(found, cost_bps),
    }
