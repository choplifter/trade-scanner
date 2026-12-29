import { expect, it } from "vitest";

import { releaseSlots } from "./releases";

const at = 1_796_137_200;
const jolts = { t: at, label: "JOLTS", figure: null, expected: "7.46M", actual: null };
const cpi = { t: at + 3600, label: "CPI", figure: "core m/m", expected: "0.2%", actual: null };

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

it("names a release without figures plainly", () => {
  expect(releaseSlots([{ t: at, label: "FOMC Minutes", figure: null, expected: null, actual: null }], 0)[0].text).toBe("FOMC Minutes");
});
