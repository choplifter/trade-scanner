import { expect, it } from "vitest";

import { aggregateBars, TIMEFRAME_OPTIONS } from "./aggregateBars";

const bar = (minute: number, c: number) => ({
  t: new Date(Date.UTC(2026, 10, 11, 14, minute)).toISOString(), o: c - 1, h: c + 2, l: c - 2, c, v: 10,
});

it("builds 2-minute candles from minutes, the last one still forming", () => {
  const minutes = TIMEFRAME_OPTIONS.find((o) => o.key === "2m")!.minutes!;
  const { bars, vwap } = aggregateBars([bar(30, 10), bar(31, 13), bar(32, 12)], [1, 2, 3], minutes);
  expect(bars).toEqual([
    { t: "2026-11-11T14:30:00.000Z", o: 9, h: 15, l: 8, c: 13, v: 20 },
    { t: "2026-11-11T14:32:00.000Z", o: 11, h: 14, l: 10, c: 12, v: 10 },
  ]);
  expect(vwap).toEqual([2, 3]);
});
