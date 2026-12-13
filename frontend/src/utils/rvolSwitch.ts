import { useSyncExternalStore } from "react";

import { getStored, setStored, subscribeRemote } from "../api/prefs";

/** Whether the charts shade their volume by RVOL (utils/rvol.ts) -- one
 * synced switch for every chart, set in the Levels menu. */
export const RVOL_KEY = "chart:rvol";

let on = getStored(RVOL_KEY) === "on";
const listeners = new Set<() => void>();

subscribeRemote(RVOL_KEY, (raw) => {
  on = raw === "on";
  listeners.forEach((fn) => fn());
});

export function setRvol(next: boolean): void {
  on = next;
  setStored(RVOL_KEY, next ? "on" : "off");
  listeners.forEach((fn) => fn());
}

export function useRvol(): boolean {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => on,
  );
}
