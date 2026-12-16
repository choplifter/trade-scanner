import type { IndicatorResult } from "../types/alpaca";

/** Stands in for a chart's indicators when their own request failed: the
 * Levels menu lists it as failed, with the reason, and the candles -- which
 * came separately -- stay on screen. The same shape the server uses for a
 * single indicator that could not be computed. */
export function failedIndicators(err: unknown): IndicatorResult {
  return { name: "Indicators", kind: "error", series: {}, colors: {}, style: {}, error: String(err) };
}
