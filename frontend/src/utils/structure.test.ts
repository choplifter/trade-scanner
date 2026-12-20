import { describe, expect, it } from "vitest";

import type { OhlcBar } from "./luxStrat";
import { structure, structureOver } from "./structure";
import fixture from "./structure.fixture.json";

/** Candles through the given closes, each opening at the one before. */
const path = (closes: number[]): OhlcBar[] =>
  closes.map((c, i) => {
    const o = i > 0 ? closes[i - 1] : c;
    return { o, c, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1 };
  });

describe("structure", () => {
  // Up through 14 and then 16, and at last down through 13. The high of 12
  // at the start is no swing point yet: no leg up came before it.
  const bars = path([10, 11, 12, 11, 10, 12, 14, 13, 12, 11, 13, 15, 16, 15, 14, 13, 15, 17, 15, 14, 12, 11]);
  const s = structure(bars, 50, 2);

  it("marks a break with the trend as BOS and against it as CHoCH", () => {
    expect(s.breaks.map((b) => [b.index, b.up, b.choch])).toEqual([
      [11, true, false],
      [17, true, false],
      [20, false, true],
    ]);
  });

  it("never uses a swing point before it is confirmed", () => {
    for (const b of s.breaks) expect(b.index).toBeGreaterThan(b.from + 2);
  });

  it("takes the block from the low the move came from, until traded through", () => {
    const block = s.blocks.find((b) => b.index === 17)!;
    expect(block.low).toBeCloseTo(12.9);
    expect(block.end).toBe(20);
  });

  it("finds the gap a large candle leaves, and when it is filled", () => {
    const quiet = path(Array.from({ length: 12 }, (_, i) => 10 + (i % 2) * 0.1));
    const gap = [
      { o: 10.1, c: 12, h: 12.1, l: 10 },
      { o: 12, c: 12.2, h: 12.3, l: 11.8 },
      { o: 12.2, c: 10, h: 12.2, l: 9.8 },
    ];
    const [found] = structure([...quiet, ...gap]).gaps;
    expect(found).toMatchObject({ from: 12, index: 13, up: true, high: 11.8, end: 14 });
    expect(found.low).toBeCloseTo(10.2);
  });

  it("marks equal highs, and the strong high over a falling trend", () => {
    const twice = structure(path([10, 11, 12, 11, 10, 9, 8, 9, 10, 11, 12, 11, 10, 9, 8, 9, 10, 11, 12, 11, 10, 9, 8, 7, 6, 5, 4]), 4, 2);
    expect(twice.equals.map((e) => [e.from, e.to, e.high])).toEqual([
      [7, 15, false],
      [11, 19, true],
    ]);
    expect(twice.extremes).toEqual([
      { index: 19, price: 12.1, high: true, strong: true },
      { index: 26, price: 3.9, high: false, strong: false },
    ]);
  });

  it("leaves out candles of other sessions and indexes into the full list", () => {
    const mixed = bars.flatMap((b) => [b, { o: 99, h: 99, l: 1, c: 50 }]);
    const over = structureOver(mixed, (i) => i % 2 === 0, 50, 2);
    expect(over.breaks.map((b) => b.index)).toEqual(s.breaks.map((b) => b.index * 2));
  });

  it("agrees with the backend's", () => {
    const bars = fixture.bars.map(([o, h, l, c]) => ({ o, h, l, c }));
    expect(structure(bars, fixture.swingLength, fixture.internalLength)).toEqual(fixture.expected);
  });
});
