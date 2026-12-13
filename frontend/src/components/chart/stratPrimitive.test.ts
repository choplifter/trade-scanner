import { describe, expect, it } from "vitest";

import { cullOverlapping, type Text } from "./stratPrimitive";

const label = (x: number, y = 100, above = false, text = "2D-2U"): Text => ({
  x,
  y,
  text,
  color: "#fff",
  above,
  size: 11,
  bold: true,
});

describe("cullOverlapping", () => {
  it("keeps the newest of two labels that would collide", () => {
    expect(cullOverlapping([label(100), label(110)]).map((t) => t.x)).toEqual([110]);
  });

  it("keeps labels that clear each other", () => {
    expect(cullOverlapping([label(100), label(200)]).map((t) => t.x)).toEqual([200, 100]);
  });

  it("does not let a bullish label hide a bearish one, or one far above it", () => {
    expect(cullOverlapping([label(100), label(105, 100, true)])).toHaveLength(2);
    expect(cullOverlapping([label(100, 100), label(105, 300)])).toHaveLength(2);
  });
});
