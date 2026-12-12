"""The candles the Strat timeframe table reads (frontend
components/chart/StratMtfPanel.tsx): the last few bars of each timeframe,
so the browser can number the forming candle against the one before it and
say whether it is green or red so far.

15 minutes is built here from the minute bars -- Alpaca's historical
timeframes start at the hour -- by the same epoch bucketing the chart uses
(frontend utils/aggregateBars.ts), so a 15m candle here is the 15m candle
on the chart.
"""

from datetime import datetime, timezone

#: How many candles of each frame go out: the forming one, the one it is
#: numbered against, and the two before that -- the previous candle's own
#: number, and the one before it, so the table can name the three-candle
#: setup (2-1-2, 3-1-2, 1-2-2, 3-2-2) the forming candle would complete.
KEEP = 4


def bucket_minutes(bars: list, minutes: int) -> list[dict]:
    """Minute bars (alpaca Bar objects) -> OHLCV dicts of `minutes` each,
    a bucket opening on every multiple of `minutes` since the epoch."""
    out: list[dict] = []
    span = minutes * 60
    for bar in bars:
        ts = bar.timestamp.timestamp()
        start = int(ts // span) * span
        current = out[-1] if out else None
        if current is not None and current["_start"] == start:
            current["h"] = max(current["h"], bar.high)
            current["l"] = min(current["l"], bar.low)
            current["c"] = bar.close
            current["v"] += bar.volume
        else:
            out.append(
                {
                    "_start": start,
                    "t": datetime.fromtimestamp(start, tz=timezone.utc).isoformat(),
                    "o": bar.open,
                    "h": bar.high,
                    "l": bar.low,
                    "c": bar.close,
                    "v": bar.volume,
                }
            )
    for b in out:
        del b["_start"]
    return out


def bar_dict(bar) -> dict:
    return {
        "t": bar.timestamp.isoformat(),
        "o": bar.open,
        "h": bar.high,
        "l": bar.low,
        "c": bar.close,
        "v": bar.volume,
    }
