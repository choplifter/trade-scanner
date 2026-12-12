import { useSyncExternalStore } from "react";

import { getStored, setStored, subscribeRemote } from "../api/prefs";

/**
 * Lines drawn on a chart by hand: horizontal levels and two-point trend
 * lines. They belong to the symbol, not to the chart they were drawn on --
 * every chart of that symbol (the analysis screen's three timeframes, the
 * main chart, a pinned copy) draws the same lines from this one store.
 *
 * A point is stored in real time (unix seconds) and price, never as a bar
 * index: a bar index means a different moment on every timeframe, a time
 * means the same one. Each chart maps the time onto its own candles (see
 * timeToLogical), so a trend line drawn on the daily lands on the same
 * days on the hourly.
 */

export interface DrawingPoint {
  /** Unix seconds. */
  time: number;
  price: number;
}

export type Drawing =
  | { id: string; kind: "hline"; price: number }
  | { id: string; kind: "trend"; a: DrawingPoint; b: DrawingPoint };

export type NewDrawing = { kind: "hline"; price: number } | { kind: "trend"; a: DrawingPoint; b: DrawingPoint };

export type DrawTool = NewDrawing["kind"];

// --- Store ------------------------------------------------------------------

/** One key for every symbol (a synced pref, see api/prefs.ts): the prefs
 * sync covers a fixed list of keys, not one per symbol. */
export const DRAWINGS_KEY = "chart:drawings";
const DRAWINGS_VERSION = 1;

type BySymbol = Record<string, Drawing[]>;

const EMPTY: Drawing[] = [];

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isPoint = (p: unknown): p is DrawingPoint =>
  !!p && typeof p === "object" && finite((p as DrawingPoint).time) && finite((p as DrawingPoint).price);

function isDrawing(d: unknown): d is Drawing {
  if (!d || typeof d !== "object") return false;
  const x = d as Record<string, unknown>;
  if (typeof x.id !== "string") return false;
  if (x.kind === "hline") return finite(x.price);
  if (x.kind === "trend") return isPoint(x.a) && isPoint(x.b);
  return false;
}

/** Anything malformed is dropped line by line rather than losing the lot. */
export function parseDrawings(raw: string | null): BySymbol {
  try {
    if (!raw) return {};
    const parsed = JSON.parse(raw) as { version?: number; bySymbol?: unknown };
    if (parsed.version !== DRAWINGS_VERSION || !parsed.bySymbol || typeof parsed.bySymbol !== "object") return {};
    const out: BySymbol = {};
    for (const [symbol, list] of Object.entries(parsed.bySymbol as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const kept = list.filter(isDrawing);
      if (kept.length > 0) out[symbol] = kept;
    }
    return out;
  } catch {
    return {};
  }
}

let bySymbol: BySymbol = parseDrawings(getStored(DRAWINGS_KEY));
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((fn) => fn());
}

function commit(next: BySymbol) {
  bySymbol = next;
  setStored(DRAWINGS_KEY, JSON.stringify({ version: DRAWINGS_VERSION, bySymbol: next }));
  emit();
}

// The server's copy wins once it arrives (it is read after the first paint).
subscribeRemote(DRAWINGS_KEY, (raw) => {
  bySymbol = parseDrawings(raw);
  emit();
});

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getDrawings(symbol: string | null): Drawing[] {
  return (symbol && bySymbol[symbol]) || EMPTY;
}

/** The lines on `symbol`, kept current across every chart that shows it. */
export function useDrawings(symbol: string | null): Drawing[] {
  return useSyncExternalStore(subscribe, () => getDrawings(symbol));
}

function newId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export function addDrawing(symbol: string, drawing: NewDrawing): Drawing {
  const made = { ...drawing, id: newId() } as Drawing;
  commit({ ...bySymbol, [symbol]: [...getDrawings(symbol), made] });
  return made;
}

export function removeDrawing(symbol: string, id: string): void {
  const kept = getDrawings(symbol).filter((d) => d.id !== id);
  const next = { ...bySymbol };
  if (kept.length > 0) next[symbol] = kept;
  else delete next[symbol];
  commit(next);
}

export function clearDrawings(symbol: string): void {
  if (!bySymbol[symbol]) return;
  const next = { ...bySymbol };
  delete next[symbol];
  commit(next);
}

// --- Time <-> bar index ---------------------------------------------------

/** The candle spacing beyond either end of the data: the smallest gap
 * among the nearest few candles, so an overnight or weekend gap that
 * happens to sit at the edge is not taken for the candle size. */
function edgeStep(times: number[], fromEnd: boolean): number {
  const n = times.length;
  let step = Infinity;
  const span = Math.min(20, n - 1);
  for (let k = 0; k < span; k++) {
    const i = fromEnd ? n - 1 - k : k;
    const d = fromEnd ? times[i] - times[i - 1] : times[i + 1] - times[i];
    if (d > 0 && d < step) step = d;
  }
  return Number.isFinite(step) ? step : 60;
}

/**
 * Where `time` falls on a chart whose candles open at `times` (ascending
 * unix seconds), as a fractional bar index -- the chart's logical
 * coordinate. Between two candles it is interpolated by time; before the
 * first or after the last it is extended at the candle spacing, which is
 * how a line reaches into the empty space right of the newest bar.
 */
export function timeToLogical(times: number[], time: number): number | null {
  const n = times.length;
  if (n === 0) return null;
  if (n === 1) return 0;
  if (time <= times[0]) return (time - times[0]) / edgeStep(times, false);
  if (time >= times[n - 1]) return n - 1 + (time - times[n - 1]) / edgeStep(times, true);
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= time) lo = mid;
    else hi = mid;
  }
  return lo + (time - times[lo]) / (times[hi] - times[lo]);
}

/** The inverse of timeToLogical: the moment a logical coordinate (a click
 * position on the time axis) stands for. */
export function logicalToTime(times: number[], logical: number): number | null {
  const n = times.length;
  if (n === 0 || !Number.isFinite(logical)) return null;
  if (n === 1) return times[0];
  if (logical <= 0) return times[0] + logical * edgeStep(times, false);
  if (logical >= n - 1) return times[n - 1] + (logical - (n - 1)) * edgeStep(times, true);
  const i = Math.floor(logical);
  return times[i] + (logical - i) * (times[i + 1] - times[i]);
}

/** Pixel distance from (px, py) to the segment (x1, y1)-(x2, y2). */
export function distanceToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}
