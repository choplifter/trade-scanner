import { useEffect, useState } from "react";

import { getNoiseArea } from "../api/http";
import { getReplayNoiseArea } from "../api/replay";
import { checkOverdue, type NoiseArea } from "../utils/noiseArea";

/** Read anew with every 5-minute candle, a few seconds after it closed. */
const CANDLE_MS = 5 * 60_000;
const LAG_MS = 4_000;
const TICK_MS = 5_000;

/**
 * The noise area of `symbol`, live or as of a replay clock (`replayAsOf`).
 * Null while off, loading or failed: it is an extra, the chart does not
 * wait for it.
 */
export function useNoiseArea(symbol: string | null, replayAsOf: string | null): NoiseArea | null {
  const [state, setState] = useState<{ symbol: string; area: NoiseArea } | null>(null);
  const replaying = replayAsOf !== null;

  useEffect(() => {
    setState(null);
  }, [symbol, replaying]);

  useEffect(() => {
    if (!symbol || replayAsOf === null) return;
    let cancelled = false;
    getReplayNoiseArea(symbol)
      .then((res) => {
        if (!cancelled) setState({ symbol, area: { sessions: res.sessions, asOf: Date.parse(replayAsOf) / 1000 } });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [symbol, replayAsOf]);

  useEffect(() => {
    if (!symbol || replaying) return;
    let cancelled = false;
    let candle = -1;
    let busy = false;
    let overdue = false;
    const tick = () => {
      if (document.hidden || busy) return;
      const now = Math.floor((Date.now() - LAG_MS) / CANDLE_MS);
      if (now === candle && !overdue) return;
      busy = true;
      getNoiseArea(symbol)
        .then((res) => {
          if (cancelled) return;
          candle = now;
          const asOf = Date.now() / 1000;
          overdue = checkOverdue(res.sessions, asOf);
          setState({ symbol, area: { sessions: res.sessions, asOf } });
        })
        .catch(() => {
          // Tried again with the next candle; what is drawn stays.
          candle = now;
        })
        .finally(() => {
          busy = false;
        });
    };
    tick();
    const timer = window.setInterval(tick, TICK_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [symbol, replaying]);

  return state && state.symbol === symbol ? state.area : null;
}
