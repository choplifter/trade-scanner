import { useEffect, useRef, useState } from "react";

import { getSymbolBars } from "../api/http";
import { failedIndicators } from "../utils/failedIndicators";
import { refreshedHistory } from "../utils/liveCandles";
import { parseOcc } from "../utils/occ";
import type { Bar, IndicatorResult } from "../types/alpaca";
import { useLevelsHour } from "./useLevelsHour";
import { useStrategySettingsNonce } from "./useStrategySettingsNonce";

export interface HistoricalBarsState {
  bars: Bar[];
  vwap: (number | null)[];
  /** This timeframe's own indicators. Which ones come back is decided
   * server-side -- a level describing a period the chart draws as a single
   * candle is left out entirely (see MAX_TIMEFRAME in the backend's
   * indicator loader), so this is NOT interchangeable with the intraday
   * feed's list. */
  indicators: IndicatorResult[];
  error: string | null;
  loading: boolean;
}

/** Refresh cadence of a premium chart on a higher timeframe. */
const OPTION_POLL_MS = 30000;

const EMPTY_STATE: HistoricalBarsState = {
  bars: [],
  vwap: [],
  indicators: [],
  error: null,
  loading: false,
};

/**
 * Fetch at a native Alpaca resolution (1Hour/4Hour/1Day/1Week/
 * 1Month) -- unlike useChartFeed's 1-minute intraday feed, this doesn't
 * subscribe to live updates: ChartWidget brings the hour frames up to the
 * minute feed (utils/liveCandles). Candles and indicators are fetched again
 * once an hour, on every chart at once (utils/levelsHour).
 */
export function useHistoricalBars(
  symbol: string | null,
  alpacaTimeframe: string | null,
  /** 1Hour, 4Hour: candles of the extended day too (see getSymbolBars). */
  extended = false,
): HistoricalBarsState {
  const [state, setState] = useState<HistoricalBarsState>(EMPTY_STATE);
  // Same contract as useChartFeed: signal settings shape the indicator set.
  const settingsNonce = useStrategySettingsNonce();
  const hour = useLevelsHour();
  const barsHour = useRef(hour);
  const indicatorsHour = useRef(hour);

  useEffect(() => {
    if (!symbol || !alpacaTimeframe) {
      setState(EMPTY_STATE);
      return;
    }

    let cancelled = false;
    setState({ ...EMPTY_STATE, loading: true });

    getSymbolBars(symbol, alpacaTimeframe, undefined, "bars", extended)
      .then((res) => {
        if (!cancelled) setState((s) => ({ ...s, bars: res.bars, vwap: res.vwap, loading: false }));
      })
      .catch((err: unknown) => {
        if (!cancelled) setState((s) => ({ ...s, error: String(err), loading: false }));
      });

    // A premium chart on a higher timeframe has no live tick either; a slow
    // full re-fetch keeps its newest candle current.
    const poll = parseOcc(symbol)
      ? window.setInterval(() => {
          if (cancelled || document.hidden) return;
          getSymbolBars(symbol, alpacaTimeframe)
            .then((res) => {
              if (!cancelled) setState({ bars: res.bars, vwap: res.vwap, indicators: res.indicators, error: null, loading: false });
            })
            .catch(() => {});
        }, OPTION_POLL_MS)
      : null;

    return () => {
      cancelled = true;
      if (poll != null) window.clearInterval(poll);
    };
  }, [symbol, alpacaTimeframe, extended]);

  // The new hour's candles, in place of the ones on screen.
  useEffect(() => {
    if (barsHour.current === hour) return;
    barsHour.current = hour;
    if (!symbol || !alpacaTimeframe || parseOcc(symbol)) return;
    let cancelled = false;
    getSymbolBars(symbol, alpacaTimeframe, undefined, "bars", extended)
      .then((res) => {
        if (cancelled) return;
        setState((s) => {
          const bars = refreshedHistory(s.bars, res.bars);
          return { ...s, bars, vwap: bars.map(() => null), error: null };
        });
      })
      .catch(() => {
        // The candles already shown stay.
      });
    return () => {
      cancelled = true;
    };
  }, [symbol, alpacaTimeframe, extended, hour]);

  // The indicators on their own, after the effect above has emptied the
  // state: the candles show without waiting for them.
  useEffect(() => {
    const hourly = indicatorsHour.current !== hour;
    indicatorsHour.current = hour;
    if (!symbol || !alpacaTimeframe || parseOcc(symbol)) return;
    let cancelled = false;
    getSymbolBars(symbol, alpacaTimeframe, undefined, "indicators", extended)
      .then((res) => {
        if (!cancelled) setState((s) => ({ ...s, indicators: res.indicators }));
      })
      .catch((err: unknown) => {
        // A failed hourly refresh keeps the levels already drawn.
        if (!cancelled)
          setState((s) => (hourly && s.indicators.length > 0 ? s : { ...s, indicators: [failedIndicators(err)] }));
      });
    return () => {
      cancelled = true;
    };
  }, [symbol, alpacaTimeframe, settingsNonce, extended, hour]);

  return state;
}
