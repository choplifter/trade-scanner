import { useSyncExternalStore } from "react";

import { getStored, setStored, subscribeRemote } from "../api/prefs";

/**
 * The crosshair shared between charts of the same symbol: hovering one
 * chart shows the same moment and price on every other chart of that
 * symbol, whatever its timeframe (the analysis screen's three charts, the
 * main chart, a pinned copy of the same name).
 *
 * A moment, not a bar: the hovering chart publishes the time under the
 * mouse (interpolated between its candles) and each other chart puts its
 * crosshair on its own candle that contains that time.
 */

export interface CrosshairPoint {
  /** Unix seconds. */
  time: number;
  price: number;
}

interface CrosshairMessage {
  /** Which chart sent it -- a chart ignores its own. */
  source: symbol;
  symbol: string;
  /** Null: the mouse left the sending chart. */
  point: CrosshairPoint | null;
}

type Listener = (msg: CrosshairMessage) => void;

const listeners = new Set<Listener>();

export function publishCrosshair(msg: CrosshairMessage): void {
  listeners.forEach((fn) => fn(msg));
}

export function subscribeCrosshair(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// --- The on/off switch (one for every chart, a synced pref) ---------------

export const CROSSHAIR_SYNC_KEY = "chart:crosshairSync";

/** On unless switched off: the point of three timeframes side by side is
 * reading them against each other. */
function parse(raw: string | null): boolean {
  return raw !== "off";
}

let enabled = parse(getStored(CROSSHAIR_SYNC_KEY));
const switchListeners = new Set<() => void>();

subscribeRemote(CROSSHAIR_SYNC_KEY, (raw) => {
  enabled = parse(raw);
  switchListeners.forEach((fn) => fn());
});

export function setCrosshairSync(on: boolean): void {
  enabled = on;
  setStored(CROSSHAIR_SYNC_KEY, on ? "on" : "off");
  switchListeners.forEach((fn) => fn());
}

export function useCrosshairSync(): boolean {
  return useSyncExternalStore(
    (fn) => {
      switchListeners.add(fn);
      return () => switchListeners.delete(fn);
    },
    () => enabled,
  );
}
