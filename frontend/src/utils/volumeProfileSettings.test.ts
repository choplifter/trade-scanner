import { describe, expect, it } from "vitest";

import { DEFAULT_VOLUME_PROFILE, parseVolumeProfileSettings } from "./volumeProfileSettings";

describe("parseVolumeProfileSettings", () => {
  it("defaults to off, session, 24 rows, 70% value area", () => {
    expect(parseVolumeProfileSettings(null)).toEqual(DEFAULT_VOLUME_PROFILE);
    expect(DEFAULT_VOLUME_PROFILE).toMatchObject({ on: false, mode: "session", rows: 24, valueArea: 70 });
  });

  it("keeps good fields and defaults each bad one", () => {
    const p = parseVolumeProfileSettings(JSON.stringify({ on: true, mode: "visible", rows: 3, valueArea: 68, width: "x" }));
    expect(p).toEqual({ ...DEFAULT_VOLUME_PROFILE, on: true, mode: "visible", valueArea: 68 });
  });
});
