import { describe, expect, it } from "vitest";

import { formatRvol, rvolAlpha, rvolByBar } from "./rvol";

describe("rvolByBar", () => {
  it("compares a candle with the earlier candles of its own slot", () => {
    // Two slots a day, "open" heavy and "noon" light, four days.
    const volumes = [1000, 100, 1000, 100, 1000, 100, 3000, 100];
    const slots = ["open", "noon", "open", "noon", "open", "noon", "open", "noon"];
    const r = rvolByBar(volumes.map((v) => ({ v })), (i) => slots[i]);
    expect(r.slice(0, 6)).toEqual([null, null, null, null, null, null]);
    // Day 4: the open trades 3x its usual, noon its usual -- noon is not
    // compared with the open's volume.
    expect(r[6]).toBe(3);
    expect(r[7]).toBe(1);
  });

  it("averages only the last `lookback` candles of the slot", () => {
    const bars = [100, 100, 100, 400, 400, 400, 400].map((v) => ({ v }));
    const r = rvolByBar(bars, () => "day", 3, 3);
    expect(r[3]).toBe(4);
    expect(r[6]).toBe(1);
  });

  it("says nothing when the earlier candles traded nothing", () => {
    const r = rvolByBar([0, 0, 0, 50].map((v) => ({ v })), () => "x");
    expect(r[3]).toBeNull();
  });
});

describe("rvolAlpha / formatRvol", () => {
  it("steps from faint to solid", () => {
    expect(rvolAlpha(0.2)).toBe(0.15);
    expect(rvolAlpha(1.2)).toBe(0.5);
    expect(rvolAlpha(2)).toBe(0.75);
    expect(rvolAlpha(6)).toBe(1);
    expect(rvolAlpha(null)).toBe(0.5);
  });

  it("formats the ratio", () => {
    expect(formatRvol(2.345)).toBe("RVOL 2.3×");
    expect(formatRvol(12.6)).toBe("RVOL 13×");
    expect(formatRvol(null)).toBe("RVOL –");
  });
});
