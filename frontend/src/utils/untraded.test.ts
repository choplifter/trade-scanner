import { expect, it } from "vitest";

import { untradedAt } from "./untraded";

it("lists the expiries without a print by the replayed moment", () => {
  const first = { "2026-10-16": "2026-10-14T13:30:00+00:00", "2026-11-03": null, "2026-10-28": "2026-10-14T14:05:00+00:00" };
  expect(untradedAt(first, "2026-10-14T14:04:00+00:00")).toEqual(["2026-10-28", "2026-11-03"]);
  // It counts once its minute is over, as it does for the chain.
  expect(untradedAt(first, "2026-10-14T14:05:00+00:00")).toEqual(["2026-10-28", "2026-11-03"]);
  expect(untradedAt(first, "2026-10-14T14:06:00+00:00")).toEqual(["2026-11-03"]);
});
