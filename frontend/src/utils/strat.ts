/**
 * The Strat (Rob Smith): every candle is numbered by how its range sits
 * against the candle before it, and a few sequences of those numbers are
 * the setups.
 *
 *  1   inside   -- high and low both within the previous candle's range
 *  2U  up       -- takes out the previous high only
 *  2D  down     -- takes out the previous low only
 *  3   outside  -- takes out both
 *
 * Equal counts as within: a high that only touches the previous high has
 * not taken it out. The first candle has nothing to compare with.
 */

export type StratType = "1" | "2U" | "2D" | "3";

export interface StratBar {
  h: number;
  l: number;
}

export function stratTypes(bars: StratBar[]): (StratType | null)[] {
  return bars.map((bar, i) => {
    if (i === 0) return null;
    const prev = bars[i - 1];
    const up = bar.h > prev.h;
    const down = bar.l < prev.l;
    if (up && down) return "3";
    if (up) return "2U";
    if (down) return "2D";
    return "1";
  });
}

export interface StratPattern {
  /** Index of the candle that completes the setup (its trigger candle). */
  index: number;
  /** "2-1-2", "3-1-2", "2-3-2", "1-2-2", "3-2-2", "2-2". */
  name: string;
  bullish: boolean;
  /** Reversal (the trigger goes against the candle before the inside or
   * the first directional one) or continuation. */
  reversal: boolean;
}

const isTwo = (t: StratType | null): t is "2U" | "2D" => t === "2U" || t === "2D";

/**
 * The common setups, each marked on the candle that completes it. A
 * three-candle setup takes precedence over the two-candle 2-2 it ends in,
 * so a 1-2-2 is not also counted as a 2-2.
 *
 *  2-1-2  directional, inside, directional (continuation or reversal)
 *  3-1-2  outside, inside, directional
 *  2-3-2  directional, outside, directional (continuation or reversal
 *         against the first 2)
 *  1-2-2  RevStrat: inside, directional, directional the other way
 *  3-2-2  outside, directional, directional the other way
 *  2-2    directional, directional the other way (reversal)
 */
export function stratPatterns(types: (StratType | null)[]): StratPattern[] {
  const out: StratPattern[] = [];
  for (let i = 1; i < types.length; i++) {
    const t = types[i];
    if (!isTwo(t)) continue;
    const bullish = t === "2U";
    const a = i >= 2 ? types[i - 2] : null;
    const b = types[i - 1];
    if (b === "1" && isTwo(a)) {
      out.push({ index: i, name: "2-1-2", bullish, reversal: a !== t });
    } else if (b === "1" && a === "3") {
      out.push({ index: i, name: "3-1-2", bullish, reversal: false });
    } else if (b === "3" && isTwo(a)) {
      out.push({ index: i, name: "2-3-2", bullish, reversal: a !== t });
    } else if (isTwo(b) && b !== t && a === "1") {
      out.push({ index: i, name: "1-2-2", bullish, reversal: true });
    } else if (isTwo(b) && b !== t && a === "3") {
      out.push({ index: i, name: "3-2-2", bullish, reversal: true });
    } else if (isTwo(b) && b !== t) {
      out.push({ index: i, name: "2-2", bullish, reversal: true });
    }
  }
  return out;
}

/** Candle colours by type -- our own scheme, not LuxAlgo's (which colours
 * only the 2s and draws a 1 or a 3 green or red by its close): a colour
 * each for 1 and 3, and a 2 by its range, not its close -- a 2U that
 * closed red is still green. */
export function stratColor(type: StratType | null, up: string, down: string): string | null {
  switch (type) {
    case "1":
      return STRAT_INSIDE_COLOR;
    case "3":
      return STRAT_OUTSIDE_COLOR;
    case "2U":
      return up;
    case "2D":
      return down;
    default:
      return null;
  }
}

export const STRAT_INSIDE_COLOR = "#e2b93b";
export const STRAT_OUTSIDE_COLOR = "#a46be8";
