/** Past moves of one kind (backend market_data.release_impact), in percent. */
export interface MoveSummary {
  n: number;
  median: number | null;
  /** The median move whichever way it went. */
  size: number | null;
  up: number;
  down: number;
}

export interface ReleaseDetail {
  label: string;
  figure: string | null;
  expected: string | null;
  /** Null until its minute. */
  actual: string | null;
  previous: string | null;
  /** The result against the forecast: 1 above, -1 below, 0 as expected. */
  surprise: number | null;
  past: MoveSummary;
  above: MoveSummary;
  below: MoveSummary;
}

export interface ReleaseImpact {
  /** What the moves were measured on: the fund, for an index. */
  symbol: string;
  t: number;
  /** The horizon of all moves but `since`. */
  minutes: number;
  price: number | null;
  releases: ReleaseDetail[];
  normal: { n: number; size: number | null };
  since: { minutes: number; move: number }[];
}

/** Fewer past cases than this say nothing about the size of the move. */
const FEW = 5;
/** A direction is only named from this many cases, this share one way. */
const DIRECTION_CASES = 8;
const DIRECTION_SHARE = 0.8;
/** So many times the normal half hour counts as more than usual. */
const MORE = 1.5;

export function signed(percent: number): string {
  const text = Math.abs(percent).toFixed(2);
  return `${text === "0.00" ? "" : percent > 0 ? "+" : "−"}${text}%`;
}

/** "Moves more than usual: typically ±0.35% (±2.57 $) in 30 min, normally ±0.20% at this time". */
export function sizeText(past: MoveSummary, impact: ReleaseImpact): string {
  if (past.size === null || past.n < FEW) return `Too few past cases to judge (${past.n})`;
  const dollars = impact.price === null ? "" : ` (±${((impact.price * past.size) / 100).toFixed(2)} $)`;
  const typical = `typically ±${past.size.toFixed(2)}%${dollars} in ${impact.minutes} min`;
  const normal = impact.normal.size;
  if (!normal) return typical[0].toUpperCase() + typical.slice(1);
  const verdict = past.size >= MORE * normal ? "Moves more than usual" : "No more than usual";
  return `${verdict}: ${typical}, normally ±${normal.toFixed(2)}% at this time`;
}

export function directionText(side: MoveSummary): string {
  if (side.n === 0 || side.median === null) return "no past case";
  const share = Math.max(side.up, side.down) / side.n;
  const clear = side.n >= DIRECTION_CASES && share >= DIRECTION_SHARE;
  const verdict = clear ? (side.up > side.down ? "mostly up" : "mostly down") : side.n < DIRECTION_CASES ? "too few to tell" : "no clear direction";
  return `${side.up} of ${side.n} up, median ${signed(side.median)}: ${verdict}`;
}

/** What followed results on the same side of the forecast; both sides while
 * the result is not out, none for a release without figures. */
export function directionRows(release: ReleaseDetail): { when: string; text: string }[] {
  const above = { when: "Above forecast", text: directionText(release.above) };
  const below = { when: "Below forecast", text: directionText(release.below) };
  if (release.surprise === 1) return [above];
  if (release.surprise === -1) return [below];
  if (release.surprise === 0 || release.above.n + release.below.n === 0) return [{ when: "Past releases", text: directionText(release.past) }];
  return [above, below];
}

export function surpriseText(release: ReleaseDetail): string {
  if (release.surprise === null) return "";
  return release.surprise === 0 ? "as expected" : release.surprise > 0 ? "above forecast" : "below forecast";
}
