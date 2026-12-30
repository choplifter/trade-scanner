import { expect, it } from "vitest";

import type { ReleaseSlot } from "../../utils/releases";
import { placeReleases, ReleaseLinesPrimitive } from "./releaseLinesPrimitive";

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

it("knows which release a click hit once drawn", () => {
  const lines = new ReleaseLinesPrimitive();
  expect(lines.releaseAt(10, 10)).toBeNull();
  const ctx = new Proxy({ measureText: () => ({ width: 80 }) } as Record<string, unknown>, {
    get: (o, k) => o[k as string] ?? (() => {}),
    set: () => true,
  });
  const timeScale = { logicalToCoordinate: () => 0, options: () => ({ barSpacing: 10 }) };
  lines.attached({ chart: { timeScale: () => timeScale }, requestUpdate: () => {} } as never);
  lines.setData({ slots: [slot(1800), slot(90_000)], times, placeable: true, past: false, dark: false });
  const target = { useMediaCoordinateSpace: (f: (s: unknown) => void) => f({ context: ctx, mediaSize: { width: 400, height: 300 } }) };
  lines.paneViews()[0].renderer()!.draw(target as never);
  // The line at bar 6 (its left edge), its tag beside it, and the tag of the
  // one off screen at the right edge.
  expect(lines.releaseAt(55, 250)).toBe(1800);
  expect(lines.releaseAt(100, 60)).toBe(1800);
  expect(lines.releaseAt(380, 80)).toBe(90_000);
  expect(lines.releaseAt(200, 250)).toBeNull();
});
