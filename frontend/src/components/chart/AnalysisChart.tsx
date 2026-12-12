import { useCallback } from "react";

import { getStored, setStored } from "../../api/prefs";
import { TIMEFRAME_OPTIONS } from "../../utils/aggregateBars";
import { ChartWidget } from "./ChartWidget";

/** The analysis screen's three charts, highest timeframe first: the trend,
 * the swing, the entry. Each can be switched in its own toolbar and keeps
 * what it was switched to. */
export const ANALYSIS_DEFAULT_TIMEFRAMES = ["1D", "1h", "5m"] as const;

export type AnalysisSlot = 0 | 1 | 2;

const KEY = "chart:analysisTimeframes";

function loadTimeframes(): string[] {
  const out: string[] = [...ANALYSIS_DEFAULT_TIMEFRAMES];
  try {
    const raw = getStored(KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (Array.isArray(parsed)) {
      parsed.slice(0, 3).forEach((key, i) => {
        if (typeof key === "string" && TIMEFRAME_OPTIONS.some((o) => o.key === key)) out[i] = key;
      });
    }
  } catch {
    // A broken value falls back to the defaults.
  }
  return out;
}

interface AnalysisChartProps {
  slot: AnalysisSlot;
  /** The dashboard's selection: all three charts follow it together, so
   * the lines drawn on one (stored per symbol) show on the other two. */
  symbol: string | null;
  onSelectSymbol: (symbol: string) => void;
}

/** One of the analysis screen's three charts (dock panels analysis_1..3). */
export function AnalysisChart({ slot, symbol, onSelectSymbol }: AnalysisChartProps) {
  const onTimeframeChange = useCallback(
    (key: string) => {
      const current = loadTimeframes();
      if (current[slot] === key) return;
      current[slot] = key;
      setStored(KEY, JSON.stringify(current));
    },
    [slot],
  );
  return (
    <div className="chart-copy">
      <ChartWidget
        symbol={symbol}
        onSelectSymbol={onSelectSymbol}
        initialTimeframe={loadTimeframes()[slot]}
        onTimeframeChange={onTimeframeChange}
        chartId={`analysis_${slot + 1}`}
      />
    </div>
  );
}
