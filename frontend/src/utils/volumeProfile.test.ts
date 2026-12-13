import { describe, expect, it } from "vitest";

import { barsBetween, buildProfile, etDateKey, rowMid, valueArea } from "./volumeProfile";

const bar = (l: number, h: number, v: number, t = 0) => ({ t, l, h, v });

describe("buildProfile", () => {
  it("spreads a bar's volume over the rows its range covers", () => {
    // 10..20 in 2 rows of 5; the bar 10..20 splits evenly, 15..20 all up.
    const p = buildProfile([bar(10, 20, 100), bar(15, 20, 50)], 2, 70)!;
    expect(p.rowHeight).toBe(5);
    expect(p.rows).toEqual([50, 100]);
    expect(p.poc).toBe(1);
    expect(rowMid(p, p.poc)).toBe(17.5);
    expect(p.total).toBe(150);
  });

  it("puts a flat bar in the row of its price, the top price in the top row", () => {
    const p = buildProfile([bar(10, 20, 10), bar(20, 20, 40)], 4, 70)!;
    expect(p.rows[3]).toBeCloseTo(42.5);
  });

  it("gives nothing for no volume", () => {
    expect(buildProfile([], 10, 70)).toBeNull();
    expect(buildProfile([bar(1, 2, 0)], 10, 70)).toBeNull();
  });
});

describe("valueArea", () => {
  it("grows from the POC towards the heavier neighbour until it holds the share", () => {
    // total 100; POC row 2 (40); then 25 above, then 20 below -> 85 >= 70.
    expect(valueArea([5, 20, 40, 25, 10], 2, 70)).toEqual([1, 3]);
    expect(valueArea([5, 20, 40, 25, 10], 2, 60)).toEqual([2, 3]);
    expect(valueArea([5, 20, 40, 25, 10], 2, 100)).toEqual([0, 4]);
  });
});

describe("etDateKey / barsBetween", () => {
  it("keys a time by its New York date", () => {
    // 2026-12-11 03:00 UTC is still the 10th in New York.
    expect(etDateKey(Date.UTC(2026, 11, 11, 3) / 1000)).toBe("2026-12-10");
    expect(etDateKey(Date.UTC(2026, 11, 11, 15) / 1000)).toBe("2026-12-11");
  });

  it("slices a sorted list by time, end excluded", () => {
    const bars = [1, 2, 3, 4, 5].map((t) => ({ t }));
    expect(barsBetween(bars, 2, 4).map((b) => b.t)).toEqual([2, 3]);
    expect(barsBetween(bars, 0, 99)).toHaveLength(5);
  });
});
