import { describe, expect, it } from "vitest";

import type { Bar } from "../types/alpaca";
import { refreshedHistory, withLiveCandles } from "./liveCandles";

// December: New York is UTC-5, so the bell is 14:30Z.
const bar = (t: string, c: number, v = 10): Bar => ({ t: `2026-12-29T${t}:00Z`, o: c, h: c + 1, l: c - 1, c, v });
const starts = (bars: Bar[]) => bars.map((b) => b.t.slice(11, 16));

describe("withLiveCandles", () => {
  it("moves the last candle along and opens the next one at the half hour", () => {
    const held = [bar("14:30", 100, 500)];
    const out = withLiveCandles(held, [bar("15:28", 104), bar("15:29", 103), bar("15:30", 105), bar("15:31", 107)], "1Hour", false);
    expect(starts(out)).toEqual(["14:30", "15:30"]);
    expect(out[0]).toMatchObject({ o: 100, h: 105, l: 99, c: 103, v: 500 });
    expect(out[1]).toMatchObject({ o: 105, h: 108, l: 104, c: 107, v: 20 });
    expect(held[0].c).toBe(100);
  });

  it("leaves premarket and after-hours out of a regular-session chart", () => {
    const held = [bar("14:30", 100)];
    expect(withLiveCandles(held, [bar("21:05", 120)], "1Hour", false)).toBe(held);
  });

  it("shows them on an extended chart, on the clock hour", () => {
    const out = withLiveCandles([bar("09:00", 100)], [bar("10:05", 101), bar("14:35", 102)], "1Hour", true);
    expect(starts(out)).toEqual(["09:00", "10:00", "14:00"]);
  });

  it("cuts four-hour candles from the bell, or from 04:00 extended", () => {
    expect(starts(withLiveCandles([bar("14:30", 1)], [bar("18:31", 2)], "4Hour", false))).toEqual(["14:30", "18:30"]);
    expect(starts(withLiveCandles([bar("09:00", 1)], [bar("14:31", 2)], "4Hour", true))).toEqual(["09:00", "13:00"]);
  });

  it("returns the same list when nothing is newer, and for longer frames", () => {
    const held = [bar("15:30", 100)];
    expect(withLiveCandles(held, [bar("15:29", 90)], "1Hour", false)).toBe(held);
    expect(withLiveCandles(held, [bar("16:30", 90)], "1Day", false)).toBe(held);
    expect(withLiveCandles([], [bar("16:30", 90)], "1Hour", false)).toEqual([]);
  });
});

describe("refreshedHistory", () => {
  it("keeps the first candle, so the chart keeps its view", () => {
    const out = refreshedHistory([bar("14:30", 1), bar("15:30", 2)], [bar("15:30", 3), bar("16:30", 4)]);
    expect(out.map((b) => b.c)).toEqual([1, 3, 4]);
  });

  it("keeps what is held when the answer is empty", () => {
    const held = [bar("14:30", 1)];
    expect(refreshedHistory(held, [])).toBe(held);
  });
});
