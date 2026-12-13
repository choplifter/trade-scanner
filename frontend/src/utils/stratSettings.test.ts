import { describe, expect, it } from "vitest";

import { DEFAULT_STRAT_SETTINGS, parseStratSettings } from "./stratSettings";

describe("parseStratSettings", () => {
  it("gives LuxAlgo's defaults for nothing stored or garbage", () => {
    expect(parseStratSettings(null)).toEqual(DEFAULT_STRAT_SETTINGS);
    expect(parseStratSettings("not json")).toEqual(DEFAULT_STRAT_SETTINGS);
    expect(parseStratSettings("[1,2]")).toEqual(DEFAULT_STRAT_SETTINGS);
    expect(DEFAULT_STRAT_SETTINGS.pivotLength).toBe(14);
  });

  it("keeps the good fields and defaults each bad one on its own", () => {
    const parsed = parseStratSettings(
      JSON.stringify({ pivotLength: 5, numbers: false, combos: "yes", upColor: "#112233", downColor: "red" }),
    );
    expect(parsed).toEqual({ ...DEFAULT_STRAT_SETTINGS, pivotLength: 5, numbers: false, upColor: "#112233" });
  });

  it("refuses a length that is not a whole number in range", () => {
    for (const pivotLength of [0, -3, 2.5, 101, "7"]) {
      expect(parseStratSettings(JSON.stringify({ pivotLength })).pivotLength).toBe(14);
    }
    expect(parseStratSettings(JSON.stringify({ pivotLength: 100 })).pivotLength).toBe(100);
  });
});
