import { TickMarkType, type Time } from "lightweight-charts";
import { expect, it } from "vitest";

import { axisFormatters } from "./chartTime";

const at = (Date.UTC(2026, 10, 10, 14, 36) / 1000) as Time; // a Tuesday
const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(new Date((at as number) * 1000));

it("names the weekday at a new day and under the crosshair, not at a clock time", () => {
  const axis = axisFormatters(true);
  expect(axis.tickMarkFormatter(at, TickMarkType.DayOfMonth).startsWith(`${weekday} `)).toBe(true);
  expect(axis.timeFormatter(at).startsWith(`${weekday} `)).toBe(true);
  expect(axis.tickMarkFormatter(at, TickMarkType.Time)).not.toContain(weekday);
});

it("leaves it out for candles of a week or a month", () => {
  const axis = axisFormatters(false);
  expect(axis.tickMarkFormatter(at, TickMarkType.DayOfMonth)).not.toContain(weekday);
  expect(axis.timeFormatter(at)).not.toContain(weekday);
});
