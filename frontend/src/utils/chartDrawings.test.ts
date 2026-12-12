import { describe, expect, it } from "vitest";

import { distanceToSegment, logicalToTime, parseDrawings, timeToLogical } from "./chartDrawings";

// Hourly candles with an overnight gap between the third and the fourth.
const H = 3600;
const times = [0, H, 2 * H, 20 * H, 21 * H];

describe("timeToLogical", () => {
  it("lands on the index of a candle's own time", () => {
    times.forEach((t, i) => expect(timeToLogical(times, t)).toBe(i));
  });

  it("interpolates by time between candles, gap included", () => {
    expect(timeToLogical(times, 1.5 * H)).toBeCloseTo(1.5);
    expect(timeToLogical(times, 11 * H)).toBeCloseTo(2.5);
  });

  it("extends past either end at the candle spacing, not the gap", () => {
    expect(timeToLogical(times, 24 * H)).toBeCloseTo(7);
    expect(timeToLogical(times, -2 * H)).toBeCloseTo(-2);
  });

  it("has nothing to say without candles", () => {
    expect(timeToLogical([], 5)).toBeNull();
  });
});

describe("logicalToTime", () => {
  it("is timeToLogical's inverse, inside and beyond the data", () => {
    for (const t of [-3 * H, 0, 1.25 * H, 11 * H, 21 * H, 30 * H]) {
      expect(logicalToTime(times, timeToLogical(times, t)!)).toBeCloseTo(t);
    }
  });
});

describe("distanceToSegment", () => {
  it("measures to the nearest point of the segment, ends included", () => {
    expect(distanceToSegment(5, 3, 0, 0, 10, 0)).toBe(3);
    expect(distanceToSegment(13, 4, 0, 0, 10, 0)).toBe(5);
    expect(distanceToSegment(1, 1, 2, 2, 2, 2)).toBeCloseTo(Math.SQRT2);
  });
});

describe("parseDrawings", () => {
  it("keeps well-formed lines and drops the rest", () => {
    const raw = JSON.stringify({
      version: 1,
      bySymbol: {
        SPY: [
          { id: "a", kind: "hline", price: 600 },
          { id: "b", kind: "trend", a: { time: 1, price: 2 }, b: { time: 3, price: 4 } },
          { id: "c", kind: "trend", a: { time: 1 } },
          { kind: "hline", price: 1 },
        ],
        QQQ: [{ id: "d", kind: "circle" }],
      },
    });
    const parsed = parseDrawings(raw);
    expect(parsed.SPY.map((d) => d.id)).toEqual(["a", "b"]);
    expect(parsed.QQQ).toBeUndefined();
  });

  it("starts empty on a missing, broken or foreign value", () => {
    expect(parseDrawings(null)).toEqual({});
    expect(parseDrawings("{")).toEqual({});
    expect(parseDrawings(JSON.stringify({ version: 2, bySymbol: {} }))).toEqual({});
  });
});
