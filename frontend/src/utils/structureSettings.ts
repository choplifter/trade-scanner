import { useSyncExternalStore } from "react";

import { getStored, setStored, subscribeRemote } from "../api/prefs";
import { perChartSwitch } from "./perChartSwitch";
import { SWING_LENGTH } from "./structure";

/** What the market structure study (utils/structure.ts) draws, for every
 * chart alike; whether a chart shows it at all is its own switch. */
export interface StructureSettings {
  swing: boolean;
  internal: boolean;
  blocks: boolean;
  gaps: boolean;
  /** EQH / EQL, and the strong / weak high and low. */
  equals: boolean;
  extremes: boolean;
  /** Count premarket and after-hours candles on an intraday chart. */
  extendedHours: boolean;
  /** HH / HL / LH / LL at the swing points. */
  swingPoints: boolean;
  swingLength: number;
}

export const STRUCTURE_SETTINGS_KEY = "chart:structureSettings";
export const STRUCTURE_CHARTS_KEY = "chart:structureCharts";

export const DEFAULT_STRUCTURE_SETTINGS: StructureSettings = {
  swing: true,
  internal: true,
  blocks: true,
  gaps: false,
  equals: true,
  extremes: true,
  extendedHours: true,
  swingPoints: true,
  swingLength: SWING_LENGTH,
};

export const SWING_LENGTH_MIN = 10;
export const SWING_LENGTH_MAX = 200;

export function parseStructureSettings(raw: string | null): StructureSettings {
  const out = { ...DEFAULT_STRUCTURE_SETTINGS };
  try {
    const parsed = raw ? (JSON.parse(raw) as Partial<StructureSettings> | null) : null;
    if (!parsed || typeof parsed !== "object") return out;
    for (const key of ["swing", "internal", "blocks", "gaps", "equals", "extremes", "extendedHours", "swingPoints"] as const) {
      const value = parsed[key];
      if (typeof value === "boolean") out[key] = value;
    }
    const n = parsed.swingLength;
    if (Number.isInteger(n) && n! >= SWING_LENGTH_MIN && n! <= SWING_LENGTH_MAX) out.swingLength = n!;
  } catch {
    // A broken value falls back to the defaults.
  }
  return out;
}

let current = parseStructureSettings(getStored(STRUCTURE_SETTINGS_KEY));
const listeners = new Set<() => void>();

subscribeRemote(STRUCTURE_SETTINGS_KEY, (raw) => {
  current = parseStructureSettings(raw);
  listeners.forEach((fn) => fn());
});

export function setStructureSettings(next: StructureSettings): void {
  current = next;
  setStored(STRUCTURE_SETTINGS_KEY, JSON.stringify(next));
  listeners.forEach((fn) => fn());
}

export function useStructureSettings(): StructureSettings {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => current,
  );
}

/** On the Market screen's charts from the start, elsewhere on request. */
export const structureOnByDefault = (chartId: string): boolean => chartId.startsWith("market_");

export const structureSwitch = perChartSwitch(STRUCTURE_CHARTS_KEY, structureOnByDefault);
