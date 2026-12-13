/**
 * The Strat as the chart draws it: a port of "The Strat [LuxAlgo]"
 * (TradingView, CC BY-NC-SA 4.0, © LuxAlgo), so a chart here reads the
 * same as the user's TradingView chart. Its rules differ from utils/strat.ts
 * (Rob Smith's numbering, which the MTF table and the setup names keep)
 * on the edges, and those are kept as they are there:
 *
 *  1   high < previous high and low > previous low (strictly)
 *  2   high > previous high, low > previous low, low < previous high --
 *      so a gap above the previous candle is no 2
 *  -2  the mirror image
 *  3   high > previous high and low < previous low
 *
 * A candle that only matches a previous high or low gets no number at all.
 *
 * What it draws (its Plots section): a 2 is coloured whole, teal up / red
 * down; a 1 keeps its candle and has its wick coloured, a 3 keeps its
 * candle and has its full range outlined -- both teal if it closed up, red
 * if down, nothing if flat. The number sits under the candle in teal or
 * over it in red by the same rule (a 2 by its direction), written "2" both
 * ways. And at each 14-bar pivot low / high, the numbers of the pivot and
 * the candle either side, "|-2|3|2|", under it in teal / over it in red
 * (its "Pivot Combos", on by default; label shows on the pivot bar once
 * the 14 bars after it exist).
 */

import { stratPatterns, stratTypes, type StratPattern } from "./strat";

export type LuxNum = 0 | 1 | 2 | -2 | 3;

export interface OhlcBar {
  o: number;
  h: number;
  l: number;
  c: number;
}

/** TradingView's color.teal and color.red, which the script uses. */
export const LUX_TEAL = "#089981";
export const LUX_RED = "#F23645";

/** The script's pivot lookback and the bars either side in a combo. */
export const LUX_PIVOT_LENGTH = 14;
const LEFT_BARS = 1;
const RIGHT_BARS = 1;

export function luxNumbers(bars: OhlcBar[]): LuxNum[] {
  return bars.map((bar, i) => {
    if (i === 0) return 0;
    const prev = bars[i - 1];
    if (bar.h < prev.h && bar.l > prev.l) return 1;
    if (bar.h > prev.h && bar.l > prev.l && bar.l < prev.h) return 2;
    if (bar.h < prev.h && bar.l < prev.l && bar.h > prev.l) return -2;
    if (bar.h > prev.h && bar.l < prev.l) return 3;
    return 0;
  });
}

/** Up (teal, under the candle), down (red, over it) or neither, for the
 * candle's colour and its number. */
export function luxSide(num: LuxNum, bar: OhlcBar): "up" | "down" | null {
  if (num === 2) return "up";
  if (num === -2) return "down";
  if (num === 1 || num === 3) return bar.c > bar.o ? "up" : bar.c < bar.o ? "down" : null;
  return null;
}

export interface LuxCombo {
  /** The pivot candle, which the label sits on. */
  index: number;
  text: string;
  /** Pivot low (teal, under) or pivot high (red, over). */
  low: boolean;
}

/** A candle with no number reads "3" in a combo, as in the script. */
const comboCode = (n: LuxNum) => (n === 1 ? "1" : n === 2 ? "2" : n === -2 ? "-2" : "3");

/** The 14-bar pivots and their combos. A pivot's low (high) is below
 * (above) every other in the 14 candles either side. */
export function luxPivotCombos(bars: OhlcBar[], nums: LuxNum[], length = LUX_PIVOT_LENGTH): LuxCombo[] {
  const out: LuxCombo[] = [];
  for (let p = length; p + length < bars.length; p++) {
    let isLow = true;
    let isHigh = true;
    for (let j = p - length; j <= p + length && (isLow || isHigh); j++) {
      if (j === p) continue;
      if (bars[j].l <= bars[p].l) isLow = false;
      if (bars[j].h >= bars[p].h) isHigh = false;
    }
    if (!isLow && !isHigh) continue;
    let text = "|";
    for (let k = p - LEFT_BARS; k <= p + RIGHT_BARS; k++) text += `${comboCode(nums[k])}|`;
    if (isHigh) out.push({ index: p, text, low: false });
    if (isLow) out.push({ index: p, text, low: true });
  }
  return out;
}

/**
 * Numbers, combos and setups (utils/strat.ts's, by Rob Smith's numbering)
 * over the candles `include` keeps (the regular
 * session on an intraday chart, as on TradingView's RTH chart), indexed
 * into the full list. A candle left out has number 0 and is skipped.
 */
export function luxStratOver(
  bars: OhlcBar[],
  include?: (index: number) => boolean,
  length = LUX_PIVOT_LENGTH,
): { nums: LuxNum[]; combos: LuxCombo[]; setups: StratPattern[] } {
  if (!include) {
    const nums = luxNumbers(bars);
    return { nums, combos: luxPivotCombos(bars, nums, length), setups: stratPatterns(stratTypes(bars)) };
  }
  const kept: number[] = [];
  bars.forEach((_, i) => {
    if (include(i)) kept.push(i);
  });
  const keptBars = kept.map((i) => bars[i]);
  const keptNums = luxNumbers(keptBars);
  const nums: LuxNum[] = bars.map(() => 0);
  keptNums.forEach((n, k) => {
    nums[kept[k]] = n;
  });
  const combos = luxPivotCombos(keptBars, keptNums, length).map((c) => ({ ...c, index: kept[c.index] }));
  const setups = stratPatterns(stratTypes(keptBars)).map((p) => ({ ...p, index: kept[p.index] }));
  return { nums, combos, setups };
}
