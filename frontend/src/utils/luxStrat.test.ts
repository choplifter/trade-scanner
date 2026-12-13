import { describe, expect, it } from "vitest";

import { luxNumbers, luxPivotCombos, luxSide, luxStratOver } from "./luxStrat";

const bar = (l: number, h: number, o = l, c = h) => ({ o, h, l, c });

describe("luxNumbers", () => {
  it("numbers as the LuxAlgo script does", () => {
    expect(
      luxNumbers([
        bar(10, 20),
        bar(12, 18), // inside
        bar(13, 19), // 2: higher high, higher low, low under the previous high
        bar(11, 18.5), // -2
        bar(10, 21), // 3
      ]),
    ).toEqual([0, 1, 2, -2, 3]);
  });

  it("gives no number to a gap or a candle that only matches a high or low", () => {
    expect(luxNumbers([bar(10, 20), bar(21, 25)])).toEqual([0, 0]); // gap up
    expect(luxNumbers([bar(10, 20), bar(10, 22)])).toEqual([0, 0]); // same low
    expect(luxNumbers([bar(10, 20), bar(11, 20)])).toEqual([0, 0]); // same high
  });
});

describe("luxSide", () => {
  it("puts a 2 by its direction and a 1 or 3 by its close", () => {
    expect(luxSide(2, bar(1, 2, 2, 1))).toBe("up");
    expect(luxSide(-2, bar(1, 2, 1, 2))).toBe("down");
    expect(luxSide(3, bar(1, 2, 1, 2))).toBe("up");
    expect(luxSide(1, bar(1, 2, 2, 1))).toBe("down");
    expect(luxSide(3, bar(1, 2, 1.5, 1.5))).toBeNull();
    expect(luxSide(0, bar(1, 2))).toBeNull();
  });
});

describe("luxPivotCombos", () => {
  it("labels a pivot low with the numbers of it and its neighbours", () => {
    // A V: falling to index 3, rising after; pivot length 2.
    const bars = [bar(10, 20), bar(8, 18), bar(6, 16), bar(3, 17), bar(7, 19), bar(9, 21), bar(11, 23)];
    const nums = luxNumbers(bars);
    expect(nums.slice(2, 5)).toEqual([-2, 3, 2]);
    expect(luxPivotCombos(bars, nums, 2)).toEqual([{ index: 3, text: "|-2|3|2|", low: true }]);
  });

  it("needs the full lookback on both sides", () => {
    const bars = [bar(10, 20), bar(3, 17), bar(7, 19)];
    expect(luxPivotCombos(bars, luxNumbers(bars), 2)).toEqual([]);
  });
});

describe("luxStratOver", () => {
  it("skips the candles left out and maps back to the full list", () => {
    const bars = [bar(10, 20), bar(1, 100), bar(12, 18)];
    // Without the middle candle the last one is inside the first.
    expect(luxStratOver(bars, (i) => i !== 1).nums).toEqual([0, 0, 1]);
    expect(luxStratOver(bars).nums).toEqual([0, 3, 1]);
  });

  it("finds the pivots with the length it is given", () => {
    const bars = [bar(10, 20), bar(8, 18), bar(6, 16), bar(3, 17), bar(7, 19), bar(9, 21), bar(11, 23)];
    expect(luxStratOver(bars, undefined, 2).combos.map((c) => c.index)).toEqual([3]);
    expect(luxStratOver(bars, undefined, 4).combos).toEqual([]);
    expect(luxStratOver(bars).combos).toEqual([]);
  });

  it("names the setup a candle completes, on that candle", () => {
    const bars = [bar(10, 20), bar(8, 22), bar(9, 21), bar(7, 20)];
    expect(luxStratOver(bars).setups).toEqual([{ index: 3, name: "3-1-2D", bullish: false, reversal: false }]);
  });

  it("finds setups over the kept candles only and maps them back", () => {
    // An extended-hours spike between the inside and the trigger.
    const bars = [bar(10, 20), bar(8, 22), bar(9, 21), bar(1, 100), bar(7, 20)];
    const { setups } = luxStratOver(bars, (i) => i !== 3);
    expect(setups.map((p) => [p.index, p.name])).toEqual([[4, "3-1-2D"]]);
  });
});
