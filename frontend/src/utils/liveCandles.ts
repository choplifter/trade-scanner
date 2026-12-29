import { etMinutes } from "../components/chart/sessionBands";
import type { Bar } from "../types/alpaca";

/** Candle length in minutes of the hour frames, the ones kept live here.
 * A day or longer changes too little per minute to be worth it. */
const LIVE_MINUTES: Record<string, number> = { "1Hour": 60, "4Hour": 240 };

/**
 * An hour chart's candles brought up to the minute feed. The server's are
 * as old as the request; without this a 1h chart stood still beside a 5m
 * one of the same symbol.
 *
 * Candles are cut as the server cuts them (RTH_SESSION_TIMEFRAMES in
 * market_data/bars.py): counted from 09:30 ET over the regular session, or
 * from 04:00 to 20:00 with `extended`. Half days are cut as whole ones --
 * the frontend has no exchange calendar (see sessionBands).
 *
 * The last candle held is widened rather than rebuilt, so a minute the feed
 * missed cannot shrink it. Returns `bars` itself when there is nothing newer.
 */
export function withLiveCandles(bars: Bar[], minuteBars: Bar[], timeframe: string, extended: boolean): Bar[] {
  const length = LIVE_MINUTES[timeframe];
  if (!length || bars.length === 0 || minuteBars.length === 0) return bars;
  const open = extended ? 4 * 60 : 9 * 60 + 30;
  const close = extended ? 20 * 60 : 16 * 60;

  const last = bars[bars.length - 1];
  const lastMs = Date.parse(last.t);
  let from = minuteBars.length;
  while (from > 0 && Date.parse(minuteBars[from - 1].t) >= lastMs) from -= 1;

  const fresh: Bar[] = [];
  let currentMs = NaN;
  for (let i = from; i < minuteBars.length; i++) {
    const bar = minuteBars[i];
    const ms = Date.parse(bar.t);
    const minutes = etMinutes(ms / 1000);
    if (minutes < open || minutes >= close) continue;
    const startMs = Math.floor(ms / 60_000) * 60_000 - ((minutes - open) % length) * 60_000;
    if (startMs < lastMs) continue;
    if (startMs === currentMs) {
      const candle = fresh[fresh.length - 1];
      candle.h = Math.max(candle.h, bar.h);
      candle.l = Math.min(candle.l, bar.l);
      candle.c = bar.c;
      candle.v += bar.v;
    } else {
      fresh.push({ t: new Date(startMs).toISOString(), o: bar.o, h: bar.h, l: bar.l, c: bar.c, v: bar.v });
      currentMs = startMs;
    }
  }
  if (fresh.length === 0) return bars;

  const [first, ...later] = fresh;
  if (Date.parse(first.t) !== lastMs) return [...bars, ...fresh];
  const widened: Bar = {
    ...last,
    h: Math.max(last.h, first.h),
    l: Math.min(last.l, first.l),
    c: first.c,
    v: Math.max(last.v, first.v),
  };
  return [...bars.slice(0, -1), widened, ...later];
}

/** A refetched history in place of the one held. The lookback rolls, so the
 * new one starts later; the held candles before it stay, because the chart
 * takes a different first candle for a different chart and resets its view. */
export function refreshedHistory(held: Bar[], fresh: Bar[]): Bar[] {
  if (fresh.length === 0) return held;
  const start = Date.parse(fresh[0].t);
  const older = held.filter((b) => Date.parse(b.t) < start);
  return older.length > 0 ? [...older, ...fresh] : fresh;
}
