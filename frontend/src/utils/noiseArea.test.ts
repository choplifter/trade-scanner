import { describe, expect, it } from "vitest";

import { checkOverdue, noiseNote, turnLabels, turnReason, type NoiseSession } from "./noiseArea";

const HALF_HOUR = 1800;
const OPEN = 1_765_204_200;
const session = (over: Partial<NoiseSession> = {}): NoiseSession => ({
  open: OPEN,
  close: OPEN + 13 * HALF_HOUR,
  steps: Array.from({ length: 12 }, (_, i) => ({ t: OPEN + (i + 1) * HALF_HOUR, lower: 99 - i, upper: 101 + i })),
  turns: [],
  checked: null,
  ...over,
});

describe("noise area", () => {
  it("names the trade a turn ended and the side it began", () => {
    const turns = [
      { t: 1, side: 1, price: 100 },
      { t: 2, side: -1, price: 101 },
      { t: 3, side: 0, price: 102.01 },
    ];
    expect(turnLabels(turns)).toEqual(["Long", "+1.00% → Short", "−1.00%"]);
  });

  it("gives the two prices a turn was decided on", () => {
    const long = { t: 1, side: 1, price: 672.75, seen: 672.76, bound: 672.51 };
    expect(turnReason(long)).toBe("672.76 > 672.51");
    const flat = { t: 2, side: 0, price: 670, seen: 670.1, bound: 671, by_vwap: true };
    expect(turnReason(flat, long)).toBe("670.10 ≤ VWAP 671.00");
    expect(turnReason({ ...flat, by_vwap: false }, { ...long, side: -1 })).toBe("670.10 ≥ 671.00");
    expect(turnReason({ ...long, seen: 672.512, bound: 672.5101 })).toBe("672.5120 > 672.5101");
    expect(turnReason({ t: 3, side: 0, price: 1 }, long)).toBeNull();
    const t = OPEN + HALF_HOUR;
    const note = noiseNote({ sessions: [session({ checked: t, turns: [{ ...long, t }] })], asOf: t + 60 });
    expect(note).toContain("(672.76 > 672.51) · next check");
  });

  it("says what the next check looks for", () => {
    const flat = noiseNote({ sessions: [session()], asOf: OPEN + 600 });
    expect(flat).toContain("Flat");
    expect(flat).toContain("long above 101.00, short below 99.00");
    const t = OPEN + HALF_HOUR;
    const long = noiseNote({ sessions: [session({ checked: t, turns: [{ t, side: 1, price: 102 }] })], asOf: t + 60 });
    expect(long).toContain("Long since");
    expect(long).toContain("out below 102.00 or the VWAP");
  });

  it("is silent once the session is over", () => {
    expect(noiseNote({ sessions: [session()], asOf: OPEN + 13 * HALF_HOUR })).toBeNull();
    expect(noiseNote({ sessions: [], asOf: OPEN })).toBeNull();
  });

  it("asks again for a check that is due and missing, but not for long", () => {
    const t = OPEN + HALF_HOUR;
    expect(checkOverdue([session()], t - 1)).toBe(false);
    expect(checkOverdue([session()], t + 10)).toBe(true);
    expect(checkOverdue([session({ checked: t })], t + 10)).toBe(false);
    expect(checkOverdue([session()], t + 300)).toBe(false);
  });
});
