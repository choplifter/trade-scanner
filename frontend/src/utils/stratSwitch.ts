import { useSyncExternalStore } from "react";

import { getStored, setStored, subscribeRemote } from "../api/prefs";

/**
 * Whether a chart shows the Strat (utils/strat.ts) -- per chart, so the
 * daily can carry it while the 5m stays plain. Keyed by a chart's own id:
 * "chart" for the main chart, "analysis_1".."analysis_3" for the analysis
 * screen's, "market_1".."market_6" for the Market screen's, a copy's dock panel id ("chart#2") for a pinned copy. One
 * synced pref holds them all.
 *
 * A chart never switched on its own follows the old single switch
 * (STRAT_LEGACY_KEY), so whatever had the Strat on before this keeps it.
 */
export const STRAT_CHARTS_KEY = "chart:stratCharts";
const STRAT_LEGACY_KEY = "chart:strat";

type ByChart = Record<string, boolean>;

function parse(raw: string | null): ByChart {
  try {
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: ByChart = {};
    for (const [id, on] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof on === "boolean") out[id] = on;
    }
    return out;
  } catch {
    return {};
  }
}

let byChart = parse(getStored(STRAT_CHARTS_KEY));
let legacy = getStored(STRAT_LEGACY_KEY) === "on";
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

subscribeRemote(STRAT_CHARTS_KEY, (raw) => {
  byChart = parse(raw);
  emit();
});
subscribeRemote(STRAT_LEGACY_KEY, (raw) => {
  legacy = raw === "on";
  emit();
});

export function isStratOn(chartId: string): boolean {
  return byChart[chartId] ?? legacy;
}

export function setStrat(chartId: string, on: boolean): void {
  byChart = { ...byChart, [chartId]: on };
  setStored(STRAT_CHARTS_KEY, JSON.stringify(byChart));
  emit();
}

export function useStrat(chartId: string): boolean {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => isStratOn(chartId),
  );
}
