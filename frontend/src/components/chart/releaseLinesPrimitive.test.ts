import { expect, it } from "vitest";

import type { ReleaseSlot } from "../../utils/releases";
import { placeReleases } from "./releaseLinesPrimitive";

const times = [0, 300, 600, 900];
const slot = (t: number, over: Partial<ReleaseSlot> = {}): ReleaseSlot => ({
  t, opens: 0, clock: "", text: "", names: "", until: "", out: false, ...over,
});
const at = (s: ReleaseSlot, over = {}) => placeReleases({ slots: [s], times, placeable: true, past: false, ...over }).map((p) => p.at);

it("places a release ahead on candles that do not exist yet", () => {
  expect(at(slot(1800))).toEqual([6]);
});

it("does not guess across a night, nor on hour candles", () => {
  expect(at(slot(90_000, { opens: 80_000 }))).toEqual([null]);
  expect(at(slot(1800), { placeable: false })).toEqual([null]);
});

it("leaves one that is out to the marker on its candle", () => {
  expect(at(slot(600, { out: true }))).toEqual([]);
  // Out, its candle still to come.
  expect(at(slot(1200, { out: true }))).toEqual([4]);
  // A contract's chart has no markers.
  expect(at(slot(600, { out: true }), { past: true })).toEqual([2]);
});
