import { describe, expect, it } from "vitest";

import { sessionKind } from "./sessionBands";

const at = (iso: string) => Date.parse(iso) / 1000;

describe("sessionKind", () => {
  it("bounds the premarket and the after-hours, winter and summer", () => {
    // ET is UTC-5 in December, UTC-4 in July.
    expect(
      ["05:00", "08:59", "09:00", "14:29", "14:30", "20:59", "21:00"].map((t) => sessionKind(at(`2026-12-22T${t}:00Z`))),
    ).toEqual(["night", "night", "pre", "pre", "regular", "regular", "post"]);
    expect(sessionKind(at("2026-12-23T00:59:00Z"))).toBe("post");
    expect(sessionKind(at("2026-12-23T01:00:00Z"))).toBe("night");
    expect(sessionKind(at("2026-07-22T07:59:00Z"))).toBe("night");
    expect(sessionKind(at("2026-07-22T08:00:00Z"))).toBe("pre");
  });
});
