import { useSyncExternalStore } from "react";

import { getStored, setStored, subscribeRemote } from "../api/prefs";

/** Whether the charts show the Strat (utils/strat.ts). One switch for every
 * chart, since the Strat is read across timeframes; a synced pref, off
 * until switched on. */
export const STRAT_KEY = "chart:strat";

const parse = (raw: string | null) => raw === "on";

let enabled = parse(getStored(STRAT_KEY));
const listeners = new Set<() => void>();

subscribeRemote(STRAT_KEY, (raw) => {
  enabled = parse(raw);
  listeners.forEach((fn) => fn());
});

export function setStrat(on: boolean): void {
  enabled = on;
  setStored(STRAT_KEY, on ? "on" : "off");
  listeners.forEach((fn) => fn());
}

export function useStrat(): boolean {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => enabled,
  );
}
