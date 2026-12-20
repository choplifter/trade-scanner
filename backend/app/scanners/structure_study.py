"""Do the market structure signals on the chart predict anything?

Every BOS, CHoCH, order block and fair value gap (app.market_data.structure,
the chart's own rules) over weeks of regular-session candles, and what price
did next. Breaks are traded in their direction; zones when price first comes
back to them and they hold, in the direction they are said to turn it.

How it is kept honest:

  * A signal is known at its candle's close, so the entry is the next
    candle's open.
  * Each result is set against the same symbol, time of day and direction
    without a signal -- the mean over every other session. A stock that rose
    all month makes any buy signal look good; here it has to beat buying at
    that time of day for no reason.
  * Signals bunch: forty stocks break out on the same strong morning. The t
    value counts days, not signals.
  * The window's two halves are shown apart. An edge in one only is none.

Costs are not taken off. The edge is shown in percent so it can be held
against a spread.
"""

from collections import defaultdict
from dataclasses import dataclass
from datetime import timedelta
from math import sqrt
from pathlib import Path

import numpy as np

from app.alpaca.client import AlpacaClients
from app.market_data.structure import average_range, structure
from app.scanners.bar_cache import DEFAULT_CACHE_DIR, get_cached_5m_bars_multi
from app.services.market_clock import ET, sessions_between

TIMEFRAMES = {"5m": 5, "15m": 15, "1h": 60}
# Candles a trade is followed for: to the session's close at most on the
# intraday frames, across sessions on the hourly, which has seven a day.
HORIZON = 12
# Entries with fewer candles than this left in the session are not counted.
MIN_CANDLES_LEFT = 3
# A break has failed if a close is back across the level within this many.
FAIL_WITHIN = 5
MIN_SIGNALS = 100
RVOL_SESSIONS = 20

SIGNALS = (
    "BOS (swing)",
    "BOS (internal)",
    "CHoCH (swing)",
    "CHoCH (internal)",
    "Order block held (swing)",
    "Order block held (internal)",
    "Fair value gap held",
)


@dataclass
class Candles:
    open: np.ndarray
    high: np.ndarray
    low: np.ndarray
    close: np.ndarray
    volume: np.ndarray
    # Session number and candle number within it.
    day: np.ndarray
    slot: np.ndarray


def to_candles(bars: list, sessions: dict, minutes: int) -> Candles:
    """5-minute bars -> regular-session candles counted from the open."""
    days = {day: n for n, day in enumerate(sorted(sessions))}
    groups: dict[tuple[int, int], list] = {}
    for bar in bars:
        at = bar.timestamp.astimezone(ET)
        hours = sessions.get(at.date())
        if hours is None or not hours[0] <= at < hours[1]:
            continue
        slot = int((at - hours[0]) / timedelta(minutes=minutes))
        key = (days[at.date()], slot)
        row = groups.get(key)
        if row is None:
            groups[key] = [bar.open, bar.high, bar.low, bar.close, bar.volume]
        else:
            row[1], row[2], row[3] = max(row[1], bar.high), min(row[2], bar.low), bar.close
            row[4] += bar.volume
    keys = sorted(groups)
    table = np.array([groups[k] for k in keys], dtype=float).reshape(-1, 5)
    index = np.array(keys, dtype=int).reshape(-1, 2)
    return Candles(*table.T, index[:, 0], index[:, 1])


def outcomes(c: Candles, atr: np.ndarray, up: bool, overnight: bool) -> dict[str, np.ndarray]:
    """What a trade entered at the open after each candle came to; NaN where
    there was none. `won`: one ATR for before one against (both in one
    candle counts against; neither, by where it ended). `held`: percent at
    the horizon."""
    n, sign = len(c.close), 1.0 if up else -1.0
    entry = np.full(n, np.nan)
    entry[:-1] = c.open[1:]
    won = np.full(n, np.nan)
    last = np.full(n, np.nan)
    left = np.zeros(n, dtype=int)
    best = np.zeros(n)
    worst = np.zeros(n)
    for k in range(1, HORIZON + 1):
        if k >= n:
            break
        at = slice(0, n - k)
        alive = np.ones(n - k, dtype=bool) if overnight else c.day[k:] == c.day[: n - k]
        favourable = sign * ((c.high if up else c.low)[k:] - entry[at])
        adverse = sign * ((c.low if up else c.high)[k:] - entry[at])
        undecided = alive & np.isnan(won[at])
        lost = undecided & (adverse <= -atr[at])
        won[at] = np.where(lost, 0.0, np.where(undecided & ~lost & (favourable >= atr[at]), 1.0, won[at]))
        best[at] = np.where(alive, np.maximum(best[at], favourable), best[at])
        worst[at] = np.where(alive, np.minimum(worst[at], adverse), worst[at])
        last[at] = np.where(alive, c.close[k:], last[at])
        left[at] += alive
    move = sign * (last - entry)
    won = np.where(np.isnan(won), np.where(move > 0, 1.0, 0.0), won)
    valid = (left >= MIN_CANDLES_LEFT) & (entry > 0) & (atr > 0)
    safe = np.where(valid, atr, 1.0)
    return {
        name: np.where(valid, values, np.nan)
        for name, values in {
            "won": won,
            "held": move / np.where(valid, entry, 1.0) * 100,
            "best": best / safe,
            "worst": worst / safe,
        }.items()
    }


def _slot_means(values: np.ndarray, slot: np.ndarray) -> np.ndarray:
    """Each candle's time-of-day mean over all sessions."""
    out = np.full(len(values), np.nan)
    for s in np.unique(slot):
        at = slot == s
        known = values[at][~np.isnan(values[at])]
        if len(known):
            out[at] = known.mean()
    return out


def relative_volume(c: Candles) -> np.ndarray:
    """Volume against the same candle of the sessions before it."""
    out = np.full(len(c.volume), np.nan)
    for s in np.unique(c.slot):
        at = np.flatnonzero(c.slot == s)
        for k in range(RVOL_SESSIONS // 2, len(at)):
            mean = c.volume[at[max(0, k - RVOL_SESSIONS) : k]].mean()
            if mean > 0:
                out[at[k]] = c.volume[at[k]] / mean
    return out


def signals_in(c: Candles) -> list[tuple[str, int, bool, bool | None]]:
    """(signal, candle it is known at, up, whether a break failed)."""
    found = structure(c.open.tolist(), c.high.tolist(), c.low.tolist(), c.close.tolist())
    out = []
    for b in found.breaks:
        after = c.close[b.index + 1 : b.index + 1 + FAIL_WITHIN]
        failed = bool((after < b.level).any() if b.up else (after > b.level).any())
        layer = "internal" if b.internal else "swing"
        out.append((f"{'CHoCH' if b.choch else 'BOS'} ({layer})", b.index, b.up, failed))
    for zone in found.blocks + found.gaps:
        stop = len(c.close) if zone.end is None else zone.end + 1
        span = slice(zone.index + 1, stop)
        touched = np.flatnonzero(c.low[span] <= zone.high if zone.up else c.high[span] >= zone.low)
        # Back at the zone for the first time, and not through it.
        if not len(touched) or zone.index + 1 + touched[0] == zone.end:
            continue
        if zone.internal is None:
            name = "Fair value gap held"
        else:
            name = f"Order block held ({'internal' if zone.internal else 'swing'})"
        out.append((name, int(zone.index + 1 + touched[0]), zone.up, None))
    # Two zones met by one candle are one trade.
    return list({(name, i, up): (name, i, up, failed) for name, i, up, failed in out}.values())


def observe(bars_by_symbol: dict[str, list], sessions: dict, timeframe: str) -> list[dict]:
    minutes = TIMEFRAMES[timeframe]
    overnight = minutes >= 60
    rows: list[dict] = []
    for symbol, bars in bars_by_symbol.items():
        c = to_candles(bars, sessions, minutes)
        if len(c.close) < 100:
            continue
        atr = np.array(average_range(c.high, c.low, c.close, 14))
        rvol = relative_volume(c)
        results = {up: outcomes(c, atr, up, overnight) for up in (True, False)}
        usual = {
            up: {name: _slot_means(r[name], c.slot) for name in ("won", "held")} for up, r in results.items()
        }
        for name, i, up, failed in signals_in(c):
            r = results[up]
            if np.isnan(r["won"][i]):
                continue
            rows.append(
                {
                    "signal": name,
                    "symbol": symbol,
                    "day": int(c.day[i]),
                    "minute": int((c.slot[i] + 1) * minutes),
                    "up": up,
                    "failed": failed,
                    "rvol": None if np.isnan(rvol[i]) else float(rvol[i]),
                    "won": float(r["won"][i]),
                    "usual_won": float(usual[up]["won"][i]),
                    "held": float(r["held"][i]),
                    "edge": float(r["held"][i] - usual[up]["held"][i]),
                    "best": float(r["best"][i]),
                    "worst": float(r["worst"][i]),
                }
            )
    return rows


def day_t(rows: list[dict]) -> float | None:
    """The edge's t value with every day one observation's worth of error."""
    by_day: dict[int, list[float]] = defaultdict(list)
    for r in rows:
        by_day[r["day"]].append(r["edge"])
    if len(by_day) < 10:
        return None
    mean = sum(r["edge"] for r in rows) / len(rows)
    error = sqrt(sum(sum(e - mean for e in edges) ** 2 for edges in by_day.values()))
    return mean * len(rows) / error if error else None


def summarise(rows: list[dict], label: str, middle_day: float) -> dict:
    def mean(key, subset=rows):
        return sum(r[key] for r in subset) / len(subset) if subset else None

    breaks = [r for r in rows if r["failed"] is not None]
    return {
        "label": label,
        "signals": len(rows),
        "won": 100 * mean("won") if rows else None,
        "usual_won": 100 * mean("usual_won") if rows else None,
        "held": mean("held"),
        "edge": mean("edge"),
        "t": day_t(rows) if rows else None,
        "first_half": mean("edge", [r for r in rows if r["day"] < middle_day]),
        "second_half": mean("edge", [r for r in rows if r["day"] >= middle_day]),
        "best": float(np.median([r["best"] for r in rows])) if rows else None,
        "worst": float(np.median([r["worst"] for r in rows])) if rows else None,
        "failed": 100 * mean("failed", breaks) if breaks else None,
    }


def _rvol_band(r: dict) -> str:
    v = r["rvol"]
    if v is None:
        return "Volume not known"
    return "Volume below 1x" if v < 1 else "Volume 1-2x" if v < 2 else "Volume from 2x"


def _part(r: dict) -> str:
    return "First hour" if r["minute"] <= 60 else "Last 90 minutes" if r["minute"] > 300 else "Midday"


SLICES = (
    (lambda r: "Long" if r["up"] else "Short", ("Long", "Short")),
    (_rvol_band, ("Volume below 1x", "Volume 1-2x", "Volume from 2x")),
    (_part, ("First hour", "Midday", "Last 90 minutes")),
)


def report(rows: list[dict], timeframe: str) -> list[dict]:
    """One entry per signal, with its slices. Aggregates only: the signals
    themselves run into the tens of thousands."""
    if not rows:
        return []
    days = [r["day"] for r in rows]
    middle = (min(days) + max(days) + 1) / 2
    out = []
    for signal in SIGNALS:
        mine = [r for r in rows if r["signal"] == signal]
        if not mine:
            continue
        entry = {"timeframe": timeframe, **summarise(mine, signal, middle), "slices": []}
        for key, labels in SLICES:
            for label in labels:
                part = [r for r in mine if key(r) == label]
                if part:
                    entry["slices"].append(summarise(part, label, middle))
        out.append(entry)
    return out


async def run_structure_study(
    clients: AlpacaClients,
    symbols: list[str],
    lookback_days: int = 90,
    cache_dir: Path = DEFAULT_CACHE_DIR,
    force_refresh: bool = False,
) -> dict:
    bars_by_symbol = await get_cached_5m_bars_multi(
        clients, symbols, lookback_days, cache_dir=cache_dir, force_refresh=force_refresh
    )
    stamps = [b.timestamp.astimezone(ET).date() for bars in bars_by_symbol.values() if bars for b in (bars[0], bars[-1])]
    if not stamps:
        return {"symbols": 0, "sessions": 0, "rows": []}
    sessions = sessions_between(min(stamps), max(stamps))
    rows = []
    for timeframe in TIMEFRAMES:
        rows += report(observe(bars_by_symbol, sessions, timeframe), timeframe)
    return {"symbols": len(bars_by_symbol), "sessions": len(sessions), "rows": rows}
