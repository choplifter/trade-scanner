import { expect, it } from "vitest";

import { releasesFor, releaseSlots } from "./releases";

const at = 1_796_137_200;
const jolts = { t: at, opens: at - 6 * 3600, label: "JOLTS", symbols: null, figure: null, expected: "7.46M", actual: null };
const cpi = { t: at + 3600, opens: at - 6 * 3600, label: "CPI", symbols: null, figure: "core m/m", expected: "0.2%", actual: null };

it("joins the releases of one minute and gives the result once it is out", () => {
  const ism = { ...jolts, label: "ISM Mfg", expected: "55" };
  const before = releaseSlots([ism, jolts, cpi], at - 60);
  expect(before.map((s) => [s.text, s.out])).toEqual([
    ["ISM Mfg (exp. 55), JOLTS (exp. 7.46M)", false],
    ["CPI core m/m (exp. 0.2%)", false],
  ]);
  const after = releaseSlots([{ ...jolts, actual: "7.74M" }, cpi], at);
  expect(after.map((s) => [s.text, s.out])).toEqual([
    ["JOLTS 7.74M (exp. 7.46M)", true],
    ["CPI core m/m (exp. 0.2%)", false],
  ]);
});

it("counts down to what is ahead and names another day's weekday", () => {
  expect(releaseSlots([jolts, cpi], at - 25 * 60).map((s) => [s.names, s.until])).toEqual([["JOLTS", "25m"], ["CPI", "1h 25m"]]);
  expect(releaseSlots([jolts], at)[0].until).toBe("");
  expect(releaseSlots([jolts], at - 600)[0].clock).toMatch(/^\d/);
  expect(releaseSlots([jolts], at - 18 * 3600)[0].clock).toMatch(/^[A-Z][a-z]{2} \d/);
});

it("names a release without figures plainly", () => {
  expect(releaseSlots([{ t: at, opens: at, label: "FOMC Minutes", symbols: null, figure: null, expected: null, actual: null }], 0)[0].text).toBe("FOMC Minutes");
});

it("keeps a release meant for some charts off the others", () => {
  const crude = { ...jolts, label: "Crude Stocks", symbols: ["USO", "XLE"] };
  expect(releasesFor([crude, jolts], "SPY").map((r) => r.label)).toEqual(["JOLTS"]);
  expect(releasesFor([crude, jolts], "uso").map((r) => r.label)).toEqual(["Crude Stocks", "JOLTS"]);
});
