import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { levelsHour, levelsHourAt, subscribeLevelsHour } from "./levelsHour";

const at = (t: string) => Date.parse(`2026-12-29T${t}Z`);
const page = { hidden: false, addEventListener: () => {}, removeEventListener: () => {} };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("document", page);
  page.hidden = false;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("turns a little after the full hour", () => {
  expect(levelsHourAt(at("15:02:00"))).toBe(levelsHourAt(at("14:30:00")));
  expect(levelsHourAt(at("15:04:00"))).toBe(levelsHourAt(at("14:30:00")) + 1);
});

it("tells every chart once per hour, and none while the tab is hidden", () => {
  vi.setSystemTime(at("14:50:00"));
  const a = vi.fn();
  const b = vi.fn();
  const stops = [subscribeLevelsHour(a), subscribeLevelsHour(b)];
  const before = levelsHour();
  vi.advanceTimersByTime(20 * 60_000);
  expect([a.mock.calls.length, b.mock.calls.length]).toEqual([1, 1]);
  expect(levelsHour()).toBe(before + 1);
  page.hidden = true;
  vi.advanceTimersByTime(120 * 60_000);
  expect(a).toHaveBeenCalledTimes(1);
  page.hidden = false;
  vi.advanceTimersByTime(15_000);
  expect(a).toHaveBeenCalledTimes(2);
  stops.forEach((stop) => stop());
});
