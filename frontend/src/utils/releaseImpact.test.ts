import { expect, it } from "vitest";

import { directionRows, directionText, gapText, ruleText, sizeText, type MoveSummary, type ReleaseDetail, type ReleaseImpact } from "./releaseImpact";

const moves = (over: Partial<MoveSummary> = {}): MoveSummary => ({ n: 10, median: 0.1, size: 0.4, up: 5, down: 5, ...over });
const impact: ReleaseImpact = { symbol: "SPY", t: 0, minutes: 30, price: 700, releases: [], normal: { n: 90, size: 0.2 }, since: [] };
const release = (over: Partial<ReleaseDetail> = {}): ReleaseDetail => ({
  label: "Chicago PMI", figure: null, expected: "56.6", actual: null, previous: null, surprise: null, lean: null, gap: null, rule: null,
  past: moves(), above: moves(), below: moves(), ...over,
});

it("sets the usual move against a half hour without a release", () => {
  expect(sizeText(moves(), impact)).toBe("Moves more than usual: typically ±0.40% (±2.80 $) in 30 min, normally ±0.20% at this time");
  expect(sizeText(moves({ size: 0.25 }), impact)).toMatch(/^No more than usual/);
  expect(sizeText(moves(), { ...impact, normal: { n: 3, size: null }, price: null })).toBe("Typically ±0.40% in 30 min");
  expect(sizeText(moves({ n: 4 }), impact)).toBe("Too few past cases to judge (4)");
});

it("names a direction only where most of enough cases went that way", () => {
  expect(directionText(moves({ n: 10, up: 8, down: 2 }))).toBe("8 of 10 up, median +0.10%: mostly up");
  expect(directionText(moves({ n: 10, up: 2, down: 8, median: -0.2 }))).toBe("2 of 10 up, median −0.20%: mostly down");
  expect(directionText(moves({ n: 10, up: 7, down: 3 }))).toMatch(/no clear direction$/);
  expect(directionText(moves({ n: 4, up: 4, down: 0 }))).toMatch(/too few to tell$/);
  expect(directionText(moves({ n: 0, median: null }))).toBe("no past case");
});

it("shows both sides until the result is out", () => {
  const sides = (over: Partial<ReleaseDetail>) => directionRows(release(over)).map((r) => r.when);
  expect(sides({})).toEqual(["Above forecast", "Below forecast"]);
  expect(sides({ surprise: -1 })).toEqual(["Below forecast"]);
  expect(sides({ surprise: 0 })).toEqual(["Past releases"]);
  expect(sides({ above: moves({ n: 0 }), below: moves({ n: 0 }) })).toEqual(["Past releases"]);
});

it("gives a direction only where a rule has one", () => {
  const rule = (kind: "inflation" | "rate" | "fed", surprise: number | null, n = 19) =>
    ruleText(release({ surprise, rule: { kind, hits: 13, n } }), "QQQ");
  expect(rule("inflation", 1)).toBe("Rule of thumb: above forecast tends to push stocks down ▼. QQQ followed this in 13 of 19 cases.");
  expect(rule("inflation", -1)).toMatch(/^Rule of thumb: below forecast tends to lift stocks ▲, with weaker evidence\./);
  expect(rule("inflation", null)).toMatch(/push stocks down ▼, below forecast tends to lift them ▲/);
  expect(rule("inflation", 0)).toMatch(/no direction$/);
  expect(rule("rate", 0, 0)).toMatch(/^As expected gives no direction.*press conference 30 min later/);
  expect(rule("rate", -1, 0)).toMatch(/lift stocks ▲\. The press/);
  expect(rule("fed", 1)).toMatch(/^No fixed direction/);
  expect(ruleText(release(), "QQQ")).toBe("No known direction for stocks");
});

it("ranks the miss among enough earlier ones", () => {
  expect(gapText(release({ gap: { smaller: 7, n: 9 } }))).toBe("Further off the forecast than 7 of 9 earlier results");
  expect(gapText(release({ gap: { smaller: 1, n: 3 } }))).toBe("");
});
