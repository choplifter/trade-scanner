import { useSyncExternalStore } from "react";

import { getStored, setStored, subscribeRemote } from "../../api/prefs";
import type { ScreenPreset } from "./ScreenerTab";

/** The reader's own screener presets: one synced pref, shared by every
 * screener on the page (the built-in ones are ScreenerTab's). */
export const PRESETS_KEY = "screener.presets";

export function parsePresets(raw: string | null): ScreenPreset[] {
  try {
    const list = raw ? (JSON.parse(raw) as ScreenPreset[]) : [];
    return Array.isArray(list) ? list.filter((p) => p && typeof p.name === "string") : [];
  } catch {
    return [];
  }
}

/** The server's presets, then those whose name only this browser had. */
export function joinPresets(remote: ScreenPreset[], own: ScreenPreset[]): ScreenPreset[] {
  return [...remote, ...own.filter((p) => !remote.some((r) => r.name === p.name))];
}

let presets = parsePresets(getStored(PRESETS_KEY));
const listeners = new Set<() => void>();

function show(next: ScreenPreset[]) {
  presets = next;
  listeners.forEach((fn) => fn());
}

export function setSavedPresets(next: ScreenPreset[]): void {
  setStored(PRESETS_KEY, JSON.stringify(next));
  show(next);
}

subscribeRemote(PRESETS_KEY, (raw, previous) => {
  const remote = parsePresets(raw);
  const joined = joinPresets(remote, parsePresets(previous));
  if (joined.length > remote.length) setSavedPresets(joined);
  else show(remote);
});

export function useSavedPresets(): ScreenPreset[] {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => presets,
  );
}
