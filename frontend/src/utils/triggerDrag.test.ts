import { describe, expect, it } from "vitest";

import { triggerDragError } from "./triggerDrag";

const both = { premium_below: 5, premium_above: 9 };

describe("triggerDragError", () => {
  it("lets a bound move on its own side of the price", () => {
    expect(triggerDragError("premium_below", 6.8, both, [7.19, null], false)).toBeNull();
    expect(triggerDragError("premium_above", 7.5, both, [7.19], false)).toBeNull();
  });

  it("refuses a drop that would close at once, by any known price", () => {
    expect(triggerDragError("premium_below", 7.19, both, [7.19], false)).toContain("at once");
    expect(triggerDragError("premium_below", 7.1, both, [7.19, 7.05], false)).toContain("7.05");
    expect(triggerDragError("premium_above", 7, both, [7.19], false)).toContain("at once");
  });

  it("keeps the two bounds in order and leaves live triggers alone", () => {
    expect(triggerDragError("premium_below", 9, both, [], false)).toContain("below the target");
    expect(triggerDragError("premium_below", 6, both, [7.19], true)).toContain("Live mode");
  });
});
