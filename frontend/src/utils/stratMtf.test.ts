import { describe, expect, it } from "vitest";

import { continuity, frameRows, NEAR_TRIGGER } from "./stratMtf";

const b = (o: number, h: number, l: number, c: number) => ({ t: "", o, h, l, c });

describe("frameRows", () => {
  it("numbers the forming candle at the freshest price", () => {
    const { rows, price } = frameRows([
      { key: "15m", bars: [b(10, 12, 9, 11), b(11, 11.5, 10.5, 13)] },
      // The daily's cached candle has not seen 13 yet: it is stretched to it.
      { key: "D", bars: [b(8, 12.5, 7, 10), b(10, 11, 9, 10.5)] },
    ]);
    expect(price).toBe(13);
    expect(rows[0].type).toBe("2U");
    expect(rows[1].type).toBe("2U");
    expect(rows[1].green).toBe(true);
    expect(rows[1].prevHigh).toBe(12.5);
  });

  it("reports an inside candle and its colour against the open", () => {
    const { rows } = frameRows([{ key: "1h", bars: [b(5, 10, 0, 6), b(6, 9, 1, 4)] }]);
    expect(rows[0].type).toBe("1");
    expect(rows[0].green).toBe(false);
  });

  it("leaves a frame without candles empty", () => {
    const { rows } = frameRows([{ key: "W", bars: [] }]);
    expect(rows[0]).toMatchObject({ type: null, green: null });
  });
});

describe("continuity", () => {
  const row = (green: boolean | null) => ({
    key: "",
    type: null,
    prevType: null,
    green,
    open: null,
    prevHigh: null,
    prevLow: null,
    triggers: [],
  });
  it("is up or down only when every known frame agrees", () => {
    expect(continuity([row(true), row(true), row(null)])).toBe("up");
    expect(continuity([row(false), row(false)])).toBe("down");
    expect(continuity([row(true), row(false)])).toBeNull();
    expect(continuity([row(null)])).toBeNull();
  });
});

describe("triggers", () => {
  it("names the setup an inside candle can still complete, with the distance to each side", () => {
    // 2D, then an inside candle (high 108, low 102), forming inside it at 106.
    const { rows } = frameRows([
      { key: "D", bars: [b(110, 112, 100, 101), b(101, 109, 96, 100), b(100, 108, 102, 105), b(105, 107, 104, 106)] },
    ]);
    const [up, down] = rows[0].triggers;
    expect(up).toMatchObject({ dir: "up", level: 108, name: "2D-1-2U", reversal: true, triggered: false });
    expect(down).toMatchObject({ dir: "down", level: 102, name: "2D-1-2D", reversal: false, triggered: false });
    expect(up.distRange).toBeCloseTo(2 / 6);
    expect(down.distRange).toBeCloseTo(4 / 6);
    expect(up.distPct).toBeCloseTo((2 / 106) * 100);
  });

  it("marks a side the forming candle has broken as triggered, at no distance", () => {
    // A 2U, then the forming candle takes out its low: a 2-2 down, triggered.
    const { rows } = frameRows([{ key: "1h", bars: [b(5, 6, 4, 5), b(5, 7, 5, 6), b(6, 8, 5.5, 7), b(7, 7.5, 5, 5.2)] }]);
    const [up, down] = rows[0].triggers;
    expect(down).toMatchObject({ name: "2U-2D", triggered: true, distPct: 0 });
    // Breaking the 2U's high again is a plain continuation: no setup name.
    expect(up).toMatchObject({ name: null, triggered: false });
    expect(up.distRange < NEAR_TRIGGER).toBe(false);
  });

  it("has no triggers without a previous candle", () => {
    const { rows } = frameRows([{ key: "M", bars: [b(1, 2, 0.5, 1.5)] }]);
    expect(rows[0].triggers).toEqual([]);
  });
});
