import { stratPatterns, stratTypes, type StratType } from "./strat";

/**
 * The Strat across timeframes: for each frame, the forming candle's number
 * (against the candle before it) and whether it is green or red so far --
 * and full timeframe continuity (FTFC) when every frame is the same colour.
 *
 * One price for every frame: the freshest close (the finest frame's), since
 * the coarser frames come from a cache a few minutes old. That price also
 * stretches a stale candle's high or low, so a move that has already taken
 * out yesterday's high reads as a 2U on the daily before the cache knows.
 */

export interface FrameBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
}

/**
 * One side of the setup the forming candle can still complete: breaking
 * the previous candle's high makes it a 2U, its low a 2D, and with the
 * candles before that the break may complete a named setup (2-1-2, 3-1-2,
 * 2-3-2, 1-2-2, 3-2-2, 2-2 -- utils/strat.ts). Null name: a plain 2 with no
 * setup behind it (a continuation of a 2, or a break out of a 3).
 */
export interface FrameTrigger {
  dir: "up" | "down";
  level: number;
  name: string | null;
  reversal: boolean;
  /** The forming candle has already traded through the level. */
  triggered: boolean;
  /** How far the price still has to go, as a percentage of the price. */
  distPct: number;
  /** The same distance as a share of the previous candle's range: the
   * yardstick that reads the same on a 15m and a monthly candle. */
  distRange: number;
}

/** Within this share of the previous candle's range, a trigger is close. */
export const NEAR_TRIGGER = 0.2;

export interface FrameRow {
  key: string;
  /** The forming candle's number, null without a candle before it. */
  type: StratType | null;
  /** The candle before it, numbered against its own predecessor. */
  prevType: StratType | null;
  /** Price at or above the forming candle's open. Null without a candle. */
  green: boolean | null;
  open: number | null;
  /** The previous candle's high and low: the levels a 1 breaks out of. */
  prevHigh: number | null;
  prevLow: number | null;
  /** The up and the down break of the previous candle, up first. Empty
   * without a previous candle. */
  triggers: FrameTrigger[];
}

function triggersFor(
  completed: FrameBar[],
  forming: FrameBar,
  price: number,
): FrameTrigger[] {
  const prev = completed.at(-1);
  if (!prev) return [];
  const types = stratTypes(completed);
  const range = prev.h - prev.l;
  return (["up", "down"] as const).map((dir) => {
    const t: StratType = dir === "up" ? "2U" : "2D";
    const hypothetical = [...types, t];
    const pattern = stratPatterns(hypothetical).find((p) => p.index === hypothetical.length - 1);
    const level = dir === "up" ? prev.h : prev.l;
    const triggered = dir === "up" ? forming.h > level : forming.l < level;
    const gap = triggered ? 0 : Math.abs(level - price);
    return {
      dir,
      level,
      name: pattern?.name ?? null,
      reversal: pattern?.reversal ?? false,
      triggered,
      distPct: price > 0 ? (gap / price) * 100 : 0,
      distRange: range > 0 ? gap / range : 0,
    };
  });
}

export function frameRows(frames: { key: string; bars: FrameBar[] }[]): { rows: FrameRow[]; price: number | null } {
  const price = frames.find((f) => f.bars.length > 0)?.bars.at(-1)?.c ?? null;
  const rows = frames.map(({ key, bars }) => {
    if (bars.length === 0) {
      return { key, type: null, prevType: null, green: null, open: null, prevHigh: null, prevLow: null, triggers: [] };
    }
    const last = bars[bars.length - 1];
    const forming =
      price == null ? last : { ...last, h: Math.max(last.h, price), l: Math.min(last.l, price), c: price };
    const types = stratTypes([...bars.slice(0, -1), forming]);
    const prev = bars.length >= 2 ? bars[bars.length - 2] : null;
    return {
      key,
      type: types[types.length - 1] ?? null,
      prevType: types.length >= 2 ? (types[types.length - 2] ?? null) : null,
      green: forming.c >= forming.o,
      open: forming.o,
      prevHigh: prev?.h ?? null,
      prevLow: prev?.l ?? null,
      triggers: triggersFor(bars.slice(0, -1), forming, forming.c),
    };
  });
  return { rows, price };
}

/** "up" when every frame with a candle is green, "down" when every one is
 * red, null when they disagree (or nothing has loaded). */
export function continuity(rows: FrameRow[]): "up" | "down" | null {
  const known = rows.filter((r) => r.green != null);
  if (known.length === 0) return null;
  if (known.every((r) => r.green)) return "up";
  if (known.every((r) => r.green === false)) return "down";
  return null;
}
