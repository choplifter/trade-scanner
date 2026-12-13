import { useSyncExternalStore } from "react";

import { getStored, setStored, subscribeRemote } from "../api/prefs";

/**
 * The volume profile (utils/volumeProfile.ts): on or off and how it is
 * drawn, for every chart -- one synced pref, set in the Levels menu.
 */
export type ProfileMode = "session" | "visible";

export interface VolumeProfileSettings {
  on: boolean;
  /** One profile per session, or one for the candles on screen. */
  mode: ProfileMode;
  /** Price rows per profile (TradingView: 24). */
  rows: number;
  /** Share of the volume in the value area, percent (70). */
  valueArea: number;
  /** Intraday: count the regular session only, as the Strat does. */
  rthOnly: boolean;
  /** The widest row, as a percent of the session's width (session) or the
   * chart's (visible range). */
  width: number;
}

export const VOLUME_PROFILE_KEY = "chart:volumeProfile";

export const DEFAULT_VOLUME_PROFILE: VolumeProfileSettings = {
  on: false,
  mode: "session",
  rows: 24,
  valueArea: 70,
  rthOnly: true,
  width: 30,
};

export const PROFILE_LIMITS = {
  rows: { min: 6, max: 200 },
  valueArea: { min: 10, max: 100 },
  width: { min: 5, max: 100 },
} as const;

function intIn(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

export function parseVolumeProfileSettings(raw: string | null): VolumeProfileSettings {
  let p: Record<string, unknown> = {};
  try {
    const value = raw ? (JSON.parse(raw) as unknown) : null;
    if (value && typeof value === "object" && !Array.isArray(value)) p = value as Record<string, unknown>;
  } catch {
    // defaults
  }
  const d = DEFAULT_VOLUME_PROFILE;
  return {
    on: typeof p.on === "boolean" ? p.on : d.on,
    mode: p.mode === "session" || p.mode === "visible" ? p.mode : d.mode,
    rows: intIn(p.rows, PROFILE_LIMITS.rows.min, PROFILE_LIMITS.rows.max, d.rows),
    valueArea: intIn(p.valueArea, PROFILE_LIMITS.valueArea.min, PROFILE_LIMITS.valueArea.max, d.valueArea),
    rthOnly: typeof p.rthOnly === "boolean" ? p.rthOnly : d.rthOnly,
    width: intIn(p.width, PROFILE_LIMITS.width.min, PROFILE_LIMITS.width.max, d.width),
  };
}

let current = parseVolumeProfileSettings(getStored(VOLUME_PROFILE_KEY));
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

subscribeRemote(VOLUME_PROFILE_KEY, (raw) => {
  current = parseVolumeProfileSettings(raw);
  emit();
});

export function setVolumeProfileSettings(next: VolumeProfileSettings): void {
  current = parseVolumeProfileSettings(JSON.stringify(next));
  setStored(VOLUME_PROFILE_KEY, JSON.stringify(current));
  emit();
}

export function useVolumeProfileSettings(): VolumeProfileSettings {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => current,
  );
}
