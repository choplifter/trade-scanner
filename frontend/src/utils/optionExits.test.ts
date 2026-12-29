import { describe, expect, it } from "vitest";

import type { Payoff } from "../types/options";
import { exitAt, exitError, exitTitle, sideRole, startingExits } from "./optionExits";

const leg = (kind: "call" | "put", strike: number, side: "buy" | "sell") => ({
  kind, strike, side, ratio: 1, expiry: "2026-10-19", iv: 0.2, price: null,
});
const payoff = (legs: ReturnType<typeof leg>[], net_price: number) =>
  ({ legs, net_price, spot: 710, multiplier: 100, as_of: "2026-10-14T14:00:00Z", mark_shift: 0, expiry: "2026-10-19" }) as unknown as Payoff;

const put = payoff([leg("put", 710, "buy")], 6);
const condor = payoff([leg("put", 690, "buy"), leg("put", 700, "sell"), leg("call", 720, "sell"), leg("call", 730, "buy")], -4);

describe("option exits on the underlying's price", () => {
  it("knows a put's stop lies above and a call's below", () => {
    expect([sideRole(put, "close_below"), sideRole(put, "close_above")]).toEqual(["target", "stop"]);
    const call = payoff([leg("call", 710, "buy")], 6);
    expect([sideRole(call, "close_below"), sideRole(call, "close_above")]).toEqual(["stop", "target"]);
  });

  it("gives an iron condor a stop on each side", () => {
    expect([sideRole(condor, "close_below"), sideRole(condor, "close_above")]).toEqual(["stop", "stop"]);
  });

  it("puts the estimated result in the title, and leaves it out unpriced", () => {
    expect(exitAt(put, 700)!.pl).toBeGreaterThan(0);
    expect(exitTitle(put, "close_below", 700)).toMatch(/^Target ≤ ≈ \+\$\d+$/);
    expect(exitTitle(put, "close_above", 720)).toMatch(/^Stop ≥ ≈ −\$\d+$/);
    expect(exitTitle(null, "close_above", 720, " · after fill")).toBe("Exit ≥ · after fill");
  });

  it("refuses an exit that would fire at once, crossed ones and live", () => {
    expect(exitError("close_below", 700, 720, 710)).toBeNull();
    expect(exitError("close_below", 710, null, 710)).toContain("at once");
    expect(exitError("close_above", 709, null, 710)).toContain("at once");
    expect(exitError("close_above", 715, 716, null)).toContain("below the upper");
    expect(exitError("close_below", 700, null, 710, true)).toContain("Live mode");
  });

  it("starts both lines inside a day's move", () => {
    expect(startingExits(710, 0.2)).toEqual({ below: 707.76, above: 712.24 });
    expect(startingExits(100, null)).toEqual({ below: 99.7, above: 100.3 });
  });
});
