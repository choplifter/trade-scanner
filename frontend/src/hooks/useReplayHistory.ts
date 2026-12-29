import { useEffect, useState } from "react";

import { getReplayHistory } from "../api/replay";
import type { Bar } from "../types/alpaca";
import { refreshedHistory } from "../utils/liveCandles";
import type { ReplayBarsState } from "./useReplayBars";

/** Candles of an hour or longer end on the hour or half hour (New York's
 * open included), so between two of those the answer cannot change. */
const STEP_MS = 30 * 60_000;

const EMPTY: Bar[] = [];

/** The completed candles of a 1Hour..1Month chart at the replay clock. The
 * candle still forming is not among them; ChartWidget adds it from the
 * replayed 5-minute bars on the hour frames. */
export function useReplayHistory(
  symbol: string | null,
  timeframe: string | null,
  asOf: string | null,
  extended: boolean,
): ReplayBarsState {
  const [state, setState] = useState<ReplayBarsState>({ bars: EMPTY, loading: false, error: null });
  const step = asOf ? Math.floor(Date.parse(asOf) / STEP_MS) : null;

  useEffect(() => {
    setState({ bars: EMPTY, loading: !!symbol && !!timeframe, error: null });
  }, [symbol, timeframe, extended]);

  useEffect(() => {
    if (!symbol || !timeframe || step == null) return;
    let cancelled = false;
    getReplayHistory(symbol, timeframe, extended)
      .then((res) => {
        if (!cancelled) setState((s) => ({ bars: refreshedHistory(s.bars, res.bars), loading: false, error: null }));
      })
      .catch((err: unknown) => {
        if (!cancelled)
          setState((s) => ({ ...s, loading: false, error: err instanceof Error ? err.message : "Failed to load replay history" }));
      });
    return () => {
      cancelled = true;
    };
  }, [symbol, timeframe, extended, step]);

  return state;
}
