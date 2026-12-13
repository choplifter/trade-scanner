import { describe, expect, it } from "vitest";

import { stratOver, stratPatterns, stratTypes, type StratType } from "./strat";

const bar = (l: number, h: number) => ({ l, h });

describe("stratTypes", () => {
  it("numbers each candle against the one before", () => {
    const types = stratTypes([
      bar(10, 20),
      bar(12, 18), // inside
      bar(13, 19), // up: 19 > 18
      bar(11, 18.5), // down: 11 < 13
      bar(10, 21), // outside
    ]);
    expect(types).toEqual([null, "1", "2U", "2D", "3"]);
  });

  it("counts touching the previous high or low as within", () => {
    expect(stratTypes([bar(10, 20), bar(10, 20)])).toEqual([null, "1"]);
    expect(stratTypes([bar(10, 20), bar(10, 20.01)])).toEqual([null, "2U"]);
  });
});

describe("stratPatterns", () => {
  const names = (types: (StratType | null)[]) =>
    stratPatterns(types).map((p) => `${p.index}:${p.name}${p.bullish ? "U" : "D"}${p.reversal ? "r" : "c"}`);

  it("finds 2-1-2 continuations and reversals", () => {
    expect(names([null, "2U", "1", "2U"])).toEqual(["3:2U-1-2UUc"]);
    expect(names([null, "2U", "1", "2D"])).toEqual(["3:2U-1-2DDr"]);
  });

  it("finds 3-1-2", () => {
    expect(names([null, "3", "1", "2D"])).toEqual(["3:3-1-2DDc"]);
  });

  it("finds 2-3-2 continuations and reversals", () => {
    expect(names([null, "2D", "3", "2U"])).toEqual(["3:2D-3-2UUr"]);
    expect(names([null, "2U", "3", "2U"])).toEqual(["3:2U-3-2UUc"]);
    expect(names([null, "2U", "3", "2D"])).toEqual(["3:2U-3-2DDr"]);
  });

  it("prefers the three-candle reversal over the 2-2 it ends in", () => {
    expect(names([null, "1", "2D", "2U"])).toEqual(["3:1-2D-2UUr"]);
    expect(names([null, "3", "2U", "2D"])).toEqual(["3:3-2U-2DDr"]);
    expect(names([null, "2U", "2D", "2U"])).toEqual(["2:2U-2DDr", "3:2D-2UUr"]);
  });

  it("is quiet on a run in one direction", () => {
    expect(names([null, "2U", "2U", "2U"])).toEqual([]);
  });
});

describe("stratOver", () => {
  it("skips the candles left out and numbers across the gap", () => {
    // Prior close 2D, a premarket 2U the regular session leaves out, then
    // an outside candle and a 2D -- SPY 15m on 2026-12-11.
    const bars = [bar(10, 20), bar(8, 18), bar(9, 19), bar(7, 20), bar(6, 17)];
    const names = (r: ReturnType<typeof stratOver>) => r.patterns.map((p) => `${p.index}:${p.name}`);
    const rth = stratOver(bars, (i) => i !== 2);
    expect(rth.types).toEqual([null, "2D", null, "3", "2D"]);
    expect(names(rth)).toEqual(["4:2D-3-2D"]);
    // With the premarket candle the same 2D reads as a reversal.
    expect(names(stratOver(bars))).toEqual(["2:2D-2U", "4:2U-3-2D"]);
  });
});
