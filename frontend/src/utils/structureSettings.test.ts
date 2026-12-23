import { describe, expect, it } from "vitest";

import { DEFAULT_STRUCTURE_SETTINGS, parseStructureSettings, structureOnByDefault } from "./structureSettings";

describe("structure defaults", () => {
  it("starts with the swing points and without the gaps", () => {
    expect(parseStructureSettings(null)).toEqual(DEFAULT_STRUCTURE_SETTINGS);
    expect(DEFAULT_STRUCTURE_SETTINGS).toMatchObject({ gaps: false, swingPoints: true, blocks: true, extendedHours: true });
  });

  it("keeps a stored choice over the defaults", () => {
    const s = parseStructureSettings(JSON.stringify({ gaps: true, swingPoints: false }));
    expect(s).toMatchObject({ gaps: true, swingPoints: false, swing: true });
  });

  it("is on for the Market screen's charts alone", () => {
    expect(["market_1", "market_6", "chart", "analysis_1", "chart#2"].map(structureOnByDefault)).toEqual([true, true, false, false, false]);
  });
});
