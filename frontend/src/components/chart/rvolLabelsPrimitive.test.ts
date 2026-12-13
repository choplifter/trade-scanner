import { describe, expect, it } from "vitest";

import { rvolLabel, rvolLabelIndices, type RvolColumn } from "./rvolLabelsPrimitive";

const col = (ratio: number | null): RvolColumn => ({ v: 100, ratio, up: true });

describe("rvolLabel", () => {
  it("writes one decimal, none from 10 up", () => {
    expect(rvolLabel(0.42)).toBe("0.4");
    expect(rvolLabel(2.34)).toBe("2.3");
    expect(rvolLabel(13.4)).toBe("13");
  });
});

describe("rvolLabelIndices", () => {
  it("numbers every column with an RVOL when there is room", () => {
    const cols = [col(0.5), col(null), col(1.2), col(3)];
    const xs = [0, 30, 60, 90];
    expect(rvolLabelIndices(xs, cols, 30).sort()).toEqual([0, 2, 3]);
  });

  it("numbers only the notable columns when they are narrow", () => {
    const cols = [col(0.5), col(2.5), col(1.2), col(1.9), col(4)];
    const xs = [0, 50, 100, 150, 200];
    expect(rvolLabelIndices(xs, cols, 5).sort()).toEqual([1, 4]);
  });

  it("lets the newest of two colliding numbers win", () => {
    const cols = [col(3), col(4)];
    expect(rvolLabelIndices([0, 5], cols, 5)).toEqual([1]);
  });
});
