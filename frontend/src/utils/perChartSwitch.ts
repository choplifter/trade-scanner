import { useSyncExternalStore } from "react";

import { getStored, setStored, subscribeRemote } from "../api/prefs";

type ByChart = Record<string, boolean>;

function parse(raw: string | null): ByChart {
  try {
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter((e): e is [string, boolean] => typeof e[1] === "boolean"),
    );
  } catch {
    return {};
  }
}

/** An on/off switch each chart has for itself; one synced pref holds them
 * all. `defaultOn` says which charts start with it on, until switched. For
 * the chart ids see utils/stratSwitch.ts. */
export function perChartSwitch(key: string, defaultOn: (chartId: string) => boolean = () => false) {
  let byChart = parse(getStored(key));
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((fn) => fn());
  subscribeRemote(key, (raw) => {
    byChart = parse(raw);
    emit();
  });
  return {
    set(chartId: string, on: boolean): void {
      byChart = { ...byChart, [chartId]: on };
      setStored(key, JSON.stringify(byChart));
      emit();
    },
    use(chartId: string): boolean {
      return useSyncExternalStore(
        (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        () => byChart[chartId] ?? defaultOn(chartId),
      );
    },
  };
}
