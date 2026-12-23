import { describe, expect, it } from "vitest";

import { chartLabel, labelLegend } from "./chartLabels";

describe("chartLabel", () => {
  it.each([
    ["Market Structure", "bounce 75", "MS 75"],
    ["Market Structure", "bounce 100 #2", "MS 100"],
    ["Daily Range", "High", "PDH"],
    ["Weekly Range", "Close", "PWC"],
    ["Monthly Range", "Low", "PMoL"],
    ["Premarket Range", "High", "PreH"],
    ["Opening Range", "Low", "ORL"],
    ["GEX", "Call Wall", "GEX CW"],
    ["GEX", "Wall 730", "GEX"],
    ["GEX", "Max pain 0d", "MaxP 0d"],
    ["Near GEX", "0DTE Call Wall", "CW 0d"],
    ["Near GEX", "1d Put Wall", "PW 1d"],
    ["Near GEX", "0DTE Flip", "Flip 0d"],
    ["EM band", "EM band 0DTE +", "EM+ 0d"],
    ["EM band", "EM band 3d −", "EM− 3d"],
    ["Delta lines", "16Δ 45d put", "16ΔP 45d"],
    ["Strategy Signal", "Target", "Sig Tgt"],
    ["Bollinger", "Bollinger lower", "BB−"],
    ["VWAP", "+1 SD", "VWAP+1"],
    ["VWAP", "VWAP", "VWAP"],
    ["MA", "EMA 20", "EMA 20"],
    ["RSI", "RSI 14", "RSI 14"],
    ["Entry ±", "−50%", "Entry −50%"],
    ["Expected move", "+1σ (SPY 733.10)", "+1σ 733.10"],
    ["Theta", "At close", "θ close"],
    ["Intrinsic", "Intrinsic", "Intr"],
    ["Something New", "Mid", "Something New Mid"],
  ])("%s / %s is %s", (indicator, series, label) => {
    expect(chartLabel(indicator, series)).toBe(label);
  });

  it("never gives two lines of the range indicators the same label", () => {
    const labels = ["Daily", "Weekly", "Monthly", "Premarket", "Opening"].flatMap((r) =>
      ["High", "Low", "Close"].map((s) => chartLabel(`${r} Range`, s)),
    );
    expect(new Set(labels).size).toBe(labels.length);
  });
});

describe("labelLegend", () => {
  it("spells the labels out, and is silent where nothing is shortened", () => {
    expect(labelLegend("Daily Range", ["High", "Low"])).toBe("On the chart: PDH = High · PDL = Low");
    expect(labelLegend("MA", ["EMA 9"])).toBeUndefined();
  });
});
