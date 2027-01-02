import { describe, expect, it } from "vitest";

import { netPrices, withLive } from "./liveQuote";

const polled = { symbol: "X", bid: 1, ask: 1.2, mid: 1.1, last: 1.15 };

describe("withLive", () => {
  it("lays a newer streamed quote over the polled one", () => {
    expect(withLive(polled, { bid: 1.3, ask: 1.5, at: 2000 }, 1000)).toEqual({ ...polled, bid: 1.3, ask: 1.5, mid: 1.4 });
  });
  it("keeps the poll when that is newer, or nothing is streamed", () => {
    expect(withLive(polled, { bid: 1.3, ask: 1.5, at: 500 }, 1000)).toBe(polled);
    expect(withLive(polled, null, 1000)).toBe(polled);
  });
  it("does not make a mid of a one-sided quote", () => {
    expect(withLive(polled, { bid: 0, ask: 1.5, at: 2000 }, 1000).mid).toBe(1.15);
    expect(withLive({ ...polled, last: null }, { bid: 0, ask: 1.5, at: 2000 }, 1000).mid).toBeNull();
  });
});

describe("netPrices", () => {
  const long = { side: "buy" as const, ratio_qty: 1, bid: 3, ask: 3.2, mid: 3.1 };
  const short = { side: "sell" as const, ratio_qty: 1, bid: 1, ask: 1.1, mid: 1.05 };
  it("buys at the ask and sells at the bid for the natural", () => {
    expect(netPrices([long, short], "debit")).toEqual({ mid: 2.05, natural: 2.2 });
  });
  it("counts a credit as positive, and ratios", () => {
    const legs = [{ ...long, side: "sell" as const }, { ...short, side: "buy" as const, ratio_qty: 2 }];
    expect(netPrices(legs, "credit")).toEqual({ mid: 1, natural: 0.8 });
  });
  it("has no price with a hole in it, nor the wrong way round", () => {
    expect(netPrices([long, { ...short, bid: null }], "debit").natural).toBeNull();
    expect(netPrices([long, short], "credit").mid).toBeNull();
  });
});
