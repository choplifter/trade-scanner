/**
 * Relative volume per candle, as TradingView's "Relative Volume at Time"
 * reads it: a candle's volume over the average volume of the candles at
 * the same time of day in the sessions before it. 10:15 is compared with
 * earlier 10:15s, not with a whole day's average -- the open's volume is
 * several times the lunch hour's on any ordinary day, so only the same
 * slot says whether *this* candle is unusual.
 *
 * Charts without a time of day (daily and up) compare with the candles
 * just before, which is the ordinary RVOL.
 *
 * The candle still forming carries the volume it has so far, so it reads
 * low until it closes -- as on TradingView.
 */

export interface VolumeBar {
  v: number;
}

/** Earlier candles of the same slot averaged (TradingView's default 10;
 * the intraday chart loads ten sessions, so today is compared with nine). */
export const RVOL_LOOKBACK = 10;
/** Fewer earlier candles than this and the average says too little. */
export const RVOL_MIN_SAMPLES = 3;

/**
 * Each candle's RVOL, or null where there are too few earlier candles of
 * its slot or they traded nothing. `slotOf` names a candle's slot: the
 * same string for the same time of day; one constant for a chart with no
 * time of day.
 */
export function rvolByBar(
  bars: VolumeBar[],
  slotOf: (index: number) => string,
  lookback = RVOL_LOOKBACK,
  minSamples = RVOL_MIN_SAMPLES,
): (number | null)[] {
  const history = new Map<string, number[]>();
  return bars.map((bar, i) => {
    const slot = slotOf(i);
    let earlier = history.get(slot);
    if (!earlier) {
      earlier = [];
      history.set(slot, earlier);
    }
    let ratio: number | null = null;
    if (earlier.length >= minSamples) {
      const avg = earlier.reduce((sum, v) => sum + v, 0) / earlier.length;
      if (avg > 0) ratio = bar.v / avg;
    }
    earlier.push(bar.v);
    if (earlier.length > lookback) earlier.shift();
    return ratio;
  });
}

/** The steps a volume column is drawn at, from faint to solid. */
export const RVOL_STEPS: { below: number; alpha: number }[] = [
  { below: 0.5, alpha: 0.15 },
  { below: 1, alpha: 0.3 },
  { below: 1.5, alpha: 0.5 },
  { below: 2.5, alpha: 0.75 },
  { below: Infinity, alpha: 1 },
];

/** How opaque a column with this RVOL is drawn; null (no average yet)
 * keeps the ordinary volume colour's 0.5. */
export function rvolAlpha(ratio: number | null): number {
  if (ratio == null) return 0.5;
  return RVOL_STEPS.find((s) => ratio < s.below)!.alpha;
}

export function formatRvol(ratio: number | null): string {
  if (ratio == null) return "RVOL –";
  return `RVOL ${ratio >= 10 ? ratio.toFixed(0) : ratio.toFixed(1)}×`;
}
