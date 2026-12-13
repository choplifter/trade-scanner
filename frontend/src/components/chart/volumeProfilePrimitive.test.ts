import { describe, expect, it } from "vitest";

import { sessionProfiles } from "./volumeProfilePrimitive";
import { DEFAULT_VOLUME_PROFILE } from "../../utils/volumeProfileSettings";

const at = (day: number, hour: number) => Date.UTC(2026, 11, day, hour) / 1000;

describe("sessionProfiles", () => {
  it("builds one profile per New York date, spanning that date's included candles", () => {
    const chartTimes = [at(10, 15), at(10, 16), at(10, 17), at(11, 15), at(11, 16)];
    const source = chartTimes.map((t, i) => ({ t, l: 100 + i, h: 101 + i, v: 10 }));
    const sessions = sessionProfiles({
      chartTimes,
      chartIncluded: [false, true, true, true, true],
      source,
      sessionCapable: true,
      settings: { ...DEFAULT_VOLUME_PROFILE, on: true },
    });
    expect(sessions.map((s) => [s.first, s.last])).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(sessions[0].profile.total).toBe(30);
    expect(sessions[1].profile.total).toBe(20);
  });
});
