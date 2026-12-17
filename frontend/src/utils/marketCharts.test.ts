import { describe, expect, it } from "vitest";

import { MARKET_DEFAULTS, parseMarketCharts } from "./marketCharts";

describe("parseMarketCharts", () => {
  it("starts with six charts on 15m", () => {
    expect(parseMarketCharts(null)).toEqual(MARKET_DEFAULTS);
    expect(MARKET_DEFAULTS).toHaveLength(6);
    expect(MARKET_DEFAULTS.every((c) => c.timeframe === "15m")).toBe(true);
  });

  it("keeps each slot's own choice and drops only broken ones", () => {
    const raw = JSON.stringify([{ symbol: "TSLA", timeframe: "5m" }, null, { symbol: "<b>", timeframe: "7x" }]);
    const charts = parseMarketCharts(raw);
    expect(charts[0]).toEqual({ symbol: "TSLA", timeframe: "5m" });
    expect(charts.slice(1)).toEqual(MARKET_DEFAULTS.slice(1));
  });

  it("survives a value that is not a list", () => {
    expect(parseMarketCharts("{oops")).toEqual(MARKET_DEFAULTS);
    expect(parseMarketCharts("{}")).toEqual(MARKET_DEFAULTS);
  });
});
