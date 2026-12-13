/**
 * Volume profile: how much volume traded at each price, as TradingView's
 * Session Volume Profile and Visible Range Volume Profile draw it.
 *
 * The range low..high is cut into `rows` equal rows. A bar's volume is
 * spread evenly over its own low..high, each row getting the share of the
 * bar's range it covers -- what TradingView does with the lower-timeframe
 * bars it reads (we feed minute bars where the chart has them).
 *
 * POC (point of control): the row with the most volume. Value area: from
 * the POC outward, always taking the heavier neighbour next, until it holds
 * `valueAreaPct` of the volume (70% by convention). VAH / VAL are its top
 * and bottom.
 */

export interface ProfileBar {
  /** Unix seconds. */
  t: number;
  h: number;
  l: number;
  v: number;
}

export interface Profile {
  low: number;
  rowHeight: number;
  /** Volume per row, bottom row first. */
  rows: number[];
  /** Index of the heaviest row. */
  poc: number;
  /** Lowest and highest row of the value area (inclusive). */
  vaLow: number;
  vaHigh: number;
  total: number;
}

export function buildProfile(bars: ProfileBar[], rowCount: number, valueAreaPct: number): Profile | null {
  let low = Infinity;
  let high = -Infinity;
  for (const b of bars) {
    if (!(b.v > 0)) continue;
    if (b.l < low) low = b.l;
    if (b.h > high) high = b.h;
  }
  if (!Number.isFinite(low) || !Number.isFinite(high) || rowCount < 1) return null;
  // A range of one price (a single flat bar) still gets one row.
  const span = high - low;
  const rowHeight = span > 0 ? span / rowCount : 1;
  const count = span > 0 ? rowCount : 1;
  const rows = new Array<number>(count).fill(0);
  let total = 0;
  for (const b of bars) {
    if (!(b.v > 0)) continue;
    total += b.v;
    const range = b.h - b.l;
    if (range <= 0) {
      rows[Math.min(count - 1, Math.floor((b.l - low) / rowHeight))] += b.v;
      continue;
    }
    const first = Math.max(0, Math.floor((b.l - low) / rowHeight));
    const last = Math.min(count - 1, Math.floor((b.h - low) / rowHeight));
    for (let r = first; r <= last; r++) {
      const rowLow = low + r * rowHeight;
      const overlap = Math.min(b.h, rowLow + rowHeight) - Math.max(b.l, rowLow);
      if (overlap > 0) rows[r] += (b.v * overlap) / range;
    }
  }
  if (total <= 0) return null;
  let poc = 0;
  for (let r = 1; r < count; r++) if (rows[r] > rows[poc]) poc = r;
  const [vaLow, vaHigh] = valueArea(rows, poc, valueAreaPct);
  return { low, rowHeight, rows, poc, vaLow, vaHigh, total };
}

/** The value area's lowest and highest row: grown from the POC one row
 * at a time towards the heavier side until it holds `pct` percent. */
export function valueArea(rows: number[], poc: number, pct: number): [number, number] {
  const total = rows.reduce((s, v) => s + v, 0);
  const target = (total * pct) / 100;
  let lo = poc;
  let hi = poc;
  let sum = rows[poc];
  while (sum < target && (lo > 0 || hi < rows.length - 1)) {
    const below = lo > 0 ? rows[lo - 1] : -1;
    const above = hi < rows.length - 1 ? rows[hi + 1] : -1;
    if (above >= below) sum += rows[++hi];
    else sum += rows[--lo];
  }
  return [lo, hi];
}

/** Price at the middle of a row. */
export function rowMid(profile: Profile, row: number): number {
  return profile.low + (row + 0.5) * profile.rowHeight;
}

const ET_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** The ET calendar date (YYYY-MM-DD) of a unix-seconds time: a session's key. */
export function etDateKey(unixSeconds: number): string {
  return ET_DATE.format(new Date(unixSeconds * 1000));
}

/** The bars with t in [from, to), from bars sorted by t. */
export function barsBetween<T extends { t: number }>(bars: T[], from: number, to: number): T[] {
  const lowerBound = (x: number) => {
    let a = 0;
    let b = bars.length;
    while (a < b) {
      const m = (a + b) >> 1;
      if (bars[m].t < x) a = m + 1;
      else b = m;
    }
    return a;
  };
  return bars.slice(lowerBound(from), lowerBound(to));
}
