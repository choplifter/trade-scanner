import { expect, it } from "vitest";

import { barPosition } from "./noiseAreaPrimitive";

it("places a moment on the bars, over gaps and past the last one", () => {
  // Three 15-minute candles, a night, two more.
  const times = [0, 900, 1800, 50_000, 50_900];
  expect(barPosition(times, 900)).toBe(1);
  expect(barPosition(times, 1200)).toBeCloseTo(1 + 1 / 3);
  expect(barPosition(times, 50_000)).toBe(3);
  expect(barPosition(times, 52_700)).toBe(6);
  expect(barPosition(times, -5)).toBe(0);
});
