import { describe, expect, it } from "vitest";

import { DEFAULT_STRAT_SETTINGS, parseStratSettings, shownSetups } from "./stratSettings";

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

describe("shownSetups", () => {
  const setups = [
    { index: 3, name: "3-1-2D", bullish: false, reversal: false },
    { index: 5, name: "2D-2U", bullish: true, reversal: true },
  ];

  it("shows none by default, as LuxAlgo's script", () => {
    expect(shownSetups(setups, DEFAULT_STRAT_SETTINGS)).toEqual([]);
  });

  it("shows every setup, 2-2 included, once switched on", () => {
    expect(shownSetups(setups, { ...DEFAULT_STRAT_SETTINGS, setups: true })).toEqual(setups);
  });

  it("leaves out the 2-2 reversals alone when asked", () => {
    expect(shownSetups(setups, { ...DEFAULT_STRAT_SETTINGS, setups: true, twoTwos: false }).map((s) => s.name)).toEqual(["3-1-2D"]);
  });

  it("shows none with setups off, whatever the 2-2 switch says", () => {
    expect(shownSetups(setups, { ...DEFAULT_STRAT_SETTINGS, setups: false })).toEqual([]);
  });

  it("reads a stored value from before the switch as on", () => {
    expect(parseStratSettings(JSON.stringify({ setups: true })).twoTwos).toBe(true);
  });
});
