import { describe, expect, it } from "vitest";

import { continuity, frameRows } from "./stratMtf";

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
  const row = (green: boolean | null) => ({ key: "", type: null, prevType: null, green, open: null, prevHigh: null, prevLow: null });
  it("is up or down only when every known frame agrees", () => {
    expect(continuity([row(true), row(true), row(null)])).toBe("up");
    expect(continuity([row(false), row(false)])).toBe("down");
    expect(continuity([row(true), row(false)])).toBeNull();
    expect(continuity([row(null)])).toBeNull();
  });
});
