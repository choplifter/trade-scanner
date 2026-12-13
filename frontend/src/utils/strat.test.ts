import { describe, expect, it } from "vitest";

import { stratPatterns, stratTypes, type StratType } from "./strat";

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
    expect(names([null, "2U", "1", "2U"])).toEqual(["3:2-1-2Uc"]);
    expect(names([null, "2U", "1", "2D"])).toEqual(["3:2-1-2Dr"]);
  });

  it("finds 3-1-2", () => {
    expect(names([null, "3", "1", "2D"])).toEqual(["3:3-1-2Dc"]);
  });

  it("finds 2-3-2 continuations and reversals", () => {
    expect(names([null, "2D", "3", "2U"])).toEqual(["3:2-3-2Ur"]);
    expect(names([null, "2U", "3", "2U"])).toEqual(["3:2-3-2Uc"]);
    expect(names([null, "2U", "3", "2D"])).toEqual(["3:2-3-2Dr"]);
  });

  it("prefers the three-candle reversal over the 2-2 it ends in", () => {
    expect(names([null, "1", "2D", "2U"])).toEqual(["3:1-2-2Ur"]);
    expect(names([null, "3", "2U", "2D"])).toEqual(["3:3-2-2Dr"]);
    expect(names([null, "2U", "2D", "2U"])).toEqual(["2:2-2Dr", "3:2-2Ur"]);
  });

  it("is quiet on a run in one direction", () => {
    expect(names([null, "2U", "2U", "2U"])).toEqual([]);
  });
});
