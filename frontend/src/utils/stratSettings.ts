import { useSyncExternalStore } from "react";

import { getStored, setStored, subscribeRemote } from "../api/prefs";
import type { StratPattern } from "./strat";
import { LUX_PIVOT_LENGTH, LUX_RED, LUX_TEAL } from "./luxStrat";

/**
 * How the Strat is drawn -- the inputs of "The Strat [LuxAlgo]", set in the
 * chart's indicator menu (⚙ next to "The Strat"). One synced pref for every
 * chart, as an indicator's settings on TradingView follow the template;
 * whether a chart shows the Strat at all stays per chart (stratSwitch.ts).
 */
export interface StratSettings {
  /** Candles each side a pivot low / high must beat (LuxAlgo: 14). */
  pivotLength: number;
  /** The 1 / 2 / 3 under or over each candle. */
  numbers: boolean;
  /** The "|-2|3|2|" combos at the pivots. */
  combos: boolean;
  /** The setup a candle completes ("3-1-2D", "2D-2U"), on that candle. Not
   * in LuxAlgo's script, so off by default: from utils/strat.ts, as the MTF
   * table names them. */
  setups: boolean;
  /** Among them the two-candle 2-2 reversals, the most frequent by far. */
  twoTwos: boolean;
  /** A 2 coloured whole, a 1's wick. */
  colorCandles: boolean;
  /** A 3's range outlined. */
  outlineThrees: boolean;
  upColor: string;
  downColor: string;
}

export const STRAT_SETTINGS_KEY = "chart:stratSettings";

export const DEFAULT_STRAT_SETTINGS: StratSettings = {
  pivotLength: LUX_PIVOT_LENGTH,
  numbers: true,
  combos: true,
  // Off, so Defaults is LuxAlgo's chart and nothing more.
  setups: false,
  twoTwos: true,
  colorCandles: true,
  outlineThrees: true,
  upColor: LUX_TEAL,
  downColor: LUX_RED,
};

export const PIVOT_LENGTH_MIN = 1;
export const PIVOT_LENGTH_MAX = 100;

const HEX = /^#[0-9a-fA-F]{6}$/;

/** A stored value read back, every field checked on its own so one bad
 * field falls back to its default without losing the rest. */
export function parseStratSettings(raw: string | null): StratSettings {
  let parsed: Record<string, unknown> = {};
  try {
    const value = raw ? (JSON.parse(raw) as unknown) : null;
    if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch {
    // fall through to the defaults
  }
  const d = DEFAULT_STRAT_SETTINGS;
  const bool = (key: keyof StratSettings, fallback: boolean) =>
    typeof parsed[key] === "boolean" ? (parsed[key] as boolean) : fallback;
  const color = (key: keyof StratSettings, fallback: string) =>
    typeof parsed[key] === "string" && HEX.test(parsed[key] as string) ? (parsed[key] as string) : fallback;
  const length = parsed.pivotLength;
  return {
    pivotLength:
      typeof length === "number" && Number.isInteger(length) && length >= PIVOT_LENGTH_MIN && length <= PIVOT_LENGTH_MAX
        ? length
        : d.pivotLength,
    numbers: bool("numbers", d.numbers),
    combos: bool("combos", d.combos),
    setups: bool("setups", d.setups),
    twoTwos: bool("twoTwos", d.twoTwos),
    colorCandles: bool("colorCandles", d.colorCandles),
    outlineThrees: bool("outlineThrees", d.outlineThrees),
    upColor: color("upColor", d.upColor),
    downColor: color("downColor", d.downColor),
  };
}

/** The setups the chart labels under these settings. */
export function shownSetups(setups: StratPattern[], settings: StratSettings): StratPattern[] {
  if (!settings.setups) return [];
  if (settings.twoTwos) return setups;
  return setups.filter((s) => s.name.split("-").length > 2);
}

let current = parseStratSettings(getStored(STRAT_SETTINGS_KEY));
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

subscribeRemote(STRAT_SETTINGS_KEY, (raw) => {
  current = parseStratSettings(raw);
  emit();
});

export function getStratSettings(): StratSettings {
  return current;
}

export function setStratSettings(next: StratSettings): void {
  current = parseStratSettings(JSON.stringify(next));
  setStored(STRAT_SETTINGS_KEY, JSON.stringify(current));
  emit();
}

export function useStratSettings(): StratSettings {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => current,
  );
}
