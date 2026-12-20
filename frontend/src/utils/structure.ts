/**
 * Market structure: where a close breaks the last swing high or low, and
 * the zones such moves leave behind. Our own implementation of the rules
 * "Smart Money Concepts [LuxAlgo]" uses on TradingView, so a chart here
 * marks the same places:
 *
 *  swing    a high above the highs of the N candles after it starts a leg
 *           down, a low below theirs a leg up; the first of each leg is the
 *           swing point. It is known only N candles later.
 *  BOS      a close through the last swing point with the trend
 *  CHoCH    the same against the trend, which it turns
 *  block    at a break, the candle the move came from: the lowest low
 *           (highest high) between the swing point and the break. A candle
 *           of twice the average range or more counts by its other end.
 *           Gone once price trades through its far side.
 *  gap      three candles whose outer two do not overlap, the middle one
 *           larger than twice the average body. Gone once traded through.
 *
 *  equal    two swing points of 3 candles in a row at about the same price
 *           (within a tenth of the average range): EQH, EQL
 *  strong   the highest high and lowest low since the last swing points. The
 *           high is strong while the swing trend is down, the low while it
 *           is up; the other one is weak, the side the trend is heading for.
 *
 * Twice over: the swing structure (50 candles) and the internal one (5).
 * backend/app/market_data/structure.py is the same for the breakout study,
 * which leaves out the last two;
 * structure.fixture.json holds both to one answer.
 */

import type { OhlcBar } from "./luxStrat";

export const SWING_LENGTH = 50;
export const INTERNAL_LENGTH = 5;
const EQUAL_LENGTH = 3;
const EQUAL_WITHIN = 0.1;
const ATR_LENGTH = 200;

export interface StructureBreak {
  /** The candle that closed through the level. */
  index: number;
  /** The swing point broken. */
  from: number;
  level: number;
  up: boolean;
  /** Against the trend (CHoCH) rather than with it (BOS). */
  choch: boolean;
  internal: boolean;
}

export interface OrderBlock {
  /** The candle the zone is taken from, and the break that made it one. */
  from: number;
  index: number;
  high: number;
  low: number;
  up: boolean;
  internal: boolean;
  /** The candle that traded through it, or null while it stands. */
  end: number | null;
}

export interface FairValueGap {
  /** The middle candle, and the third, on which the gap is known. */
  from: number;
  index: number;
  high: number;
  low: number;
  up: boolean;
  end: number | null;
}

export interface SwingPoint {
  index: number;
  price: number;
  high: boolean;
  name: "HH" | "LH" | "HL" | "LL" | null;
}

export interface EqualLevel {
  from: number;
  to: number;
  fromPrice: number;
  price: number;
  high: boolean;
}

export interface Extreme {
  index: number;
  price: number;
  high: boolean;
  strong: boolean;
}

export interface Structure {
  breaks: StructureBreak[];
  blocks: OrderBlock[];
  gaps: FairValueGap[];
  /** The swing structure's points (not the internal one's). */
  swings: SwingPoint[];
  equals: EqualLevel[];
  /** The standing strong / weak high and low, as of the last candle. */
  extremes: Extreme[];
}

interface Level {
  price: number;
  index: number;
  crossed: boolean;
}

interface Layer {
  length: number;
  internal: boolean;
  /** Which way the current leg runs; a change marks a swing point. */
  legUp: boolean;
  high: Level | null;
  low: Level | null;
  trend: 1 | -1 | 0;
}

const layer = (length: number, internal: boolean): Layer => ({
  length,
  internal,
  legUp: false,
  high: null,
  low: null,
  trend: 0,
});

/** The average true range as TradingView smooths it; over the candles there
 * are while they are fewer than its length. */
function averageRange(bars: OhlcBar[]): number[] {
  let atr = 0;
  return bars.map((b, i) => {
    const prev = i > 0 ? bars[i - 1].c : b.c;
    const tr = Math.max(b.h - b.l, Math.abs(b.h - prev), Math.abs(b.l - prev));
    atr += (tr - atr) / Math.min(i + 1, ATR_LENGTH);
    return atr;
  });
}

export function structure(
  bars: OhlcBar[],
  swingLength = SWING_LENGTH,
  internalLength = INTERNAL_LENGTH,
): Structure {
  const out: Structure = { breaks: [], blocks: [], gaps: [], swings: [], equals: [], extremes: [] };
  const atr = averageRange(bars);
  const swing = layer(swingLength, false);
  const internal = layer(internalLength, true);
  const equal = layer(EQUAL_LENGTH, true);
  let top: { index: number; price: number } | null = null;
  let bottom: { index: number; price: number } | null = null;
  let openBlocks: OrderBlock[] = [];
  let openGaps: FairValueGap[] = [];
  let bodySum = 0;

  /** Marks the swing point the candle `i` confirms, if it does. */
  const updateSwing = (s: Layer, i: number) => {
    const p = i - s.length;
    if (p < 0) return;
    let above = true;
    let below = true;
    for (let j = p + 1; j <= i && (above || below); j++) {
      if (bars[j].h >= bars[p].h) above = false;
      if (bars[j].l <= bars[p].l) below = false;
    }
    if (above ? !s.legUp : !below || s.legUp) return;
    s.legUp = !above;
    const price = above ? bars[p].h : bars[p].l;
    const before = above ? s.high : s.low;
    if (above) s.high = { price, index: p, crossed: false };
    else s.low = { price, index: p, crossed: false };
    if (s === equal && before && Math.abs(before.price - price) < EQUAL_WITHIN * atr[i]) {
      out.equals.push({ from: before.index, to: p, fromPrice: before.price, price, high: above });
    }
    if (!s.internal) {
      if (above) top = { index: p, price };
      else bottom = { index: p, price };
      const name = !before ? null : above ? (price > before.price ? "HH" : "LH") : price < before.price ? "LL" : "HL";
      out.swings.push({ index: p, price, high: above, name });
    }
  };

  const breakLevel = (s: Layer, up: boolean, i: number, before: number | null) => {
    const level = up ? s.high : s.low;
    if (!level || level.crossed || before === null || i === 0) return;
    const was = bars[i - 1].c;
    const is = bars[i].c;
    if (up ? !(is > level.price && was <= before) : !(is < level.price && was >= before)) return;
    // The internal structure leaves the swing structure's own levels to it.
    if (s.internal && level.price === (up ? swing.high : swing.low)?.price) return;
    const against = up ? -1 : 1;
    out.breaks.push({
      index: i,
      from: level.index,
      level: level.price,
      up,
      choch: s.trend === against,
      internal: s.internal,
    });
    level.crossed = true;
    s.trend = up ? 1 : -1;

    let from = level.index;
    let extreme = up ? Infinity : -Infinity;
    let zone: [number, number] = [0, 0];
    for (let j = level.index; j < i; j++) {
      const wide = bars[j].h - bars[j].l >= 2 * atr[j];
      const high = wide ? bars[j].l : bars[j].h;
      const low = wide ? bars[j].h : bars[j].l;
      if (up ? low < extreme : high > extreme) {
        extreme = up ? low : high;
        from = j;
        zone = [Math.min(high, low), Math.max(high, low)];
      }
    }
    const block = { from, index: i, high: zone[1], low: zone[0], up, internal: s.internal, end: null };
    out.blocks.push(block);
    openBlocks.push(block);
  };

  const tradedThrough = (zone: { up: boolean; high: number; low: number }, bar: OhlcBar) =>
    zone.up ? bar.l < zone.low : bar.h > zone.high;
  const close = <T extends OrderBlock | FairValueGap>(zones: T[], i: number): T[] =>
    zones.filter((z) => {
      if (!tradedThrough(z, bars[i])) return true;
      z.end = i;
      return false;
    });

  for (let i = 0; i < bars.length; i++) {
    // What each level was a candle ago: the previous close is held against
    // that one, so a level only just confirmed can be crossed at once.
    const before = [internal, swing].map((s) => [s.high?.price ?? null, s.low?.price ?? null] as const);
    if (top && bars[i].h >= top.price) top = { index: i, price: bars[i].h };
    if (bottom && bars[i].l <= bottom.price) bottom = { index: i, price: bars[i].l };
    updateSwing(swing, i);
    updateSwing(internal, i);
    updateSwing(equal, i);
    [internal, swing].forEach((s, k) => {
      breakLevel(s, true, i, before[k][0]);
      breakLevel(s, false, i, before[k][1]);
    });
    openBlocks = close(openBlocks, i);
    openGaps = close(openGaps, i);

    if (i < 2) continue;
    const [first, middle, last] = [bars[i - 2], bars[i - 1], bars[i]];
    const body = middle.o ? (middle.c - middle.o) / middle.o : 0;
    bodySum += Math.abs(body);
    const large = (2 * bodySum) / i;
    let gap: FairValueGap | null = null;
    if (last.l > first.h && middle.c > first.h && body > large) {
      gap = { from: i - 1, index: i, high: last.l, low: first.h, up: true, end: null };
    } else if (last.h < first.l && middle.c < first.l && -body > large) {
      gap = { from: i - 1, index: i, high: first.l, low: last.h, up: false, end: null };
    }
    if (gap) {
      out.gaps.push(gap);
      openGaps.push(gap);
    }
  }
  // As TypeScript cannot follow assignments made inside updateSwing.
  const [high, low] = [top, bottom] as ({ index: number; price: number } | null)[];
  if (high) out.extremes.push({ ...high, high: true, strong: swing.trend === -1 });
  if (low) out.extremes.push({ ...low, high: false, strong: swing.trend === 1 });
  return out;
}

/** structure() over the candles `include` keeps (the regular session on an
 * intraday chart), indexed into the full list. */
export function structureOver(
  bars: OhlcBar[],
  include: ((index: number) => boolean) | undefined,
  swingLength = SWING_LENGTH,
  internalLength = INTERNAL_LENGTH,
): Structure {
  if (!include) return structure(bars, swingLength, internalLength);
  const kept = bars.map((_, i) => i).filter(include);
  const s = structure(kept.map((i) => bars[i]), swingLength, internalLength);
  const span = <T extends { from: number; index: number }>(x: T): T => ({ ...x, from: kept[x.from], index: kept[x.index] });
  const zone = <T extends { from: number; index: number; end: number | null }>(x: T): T => ({
    ...span(x),
    end: x.end === null ? null : kept[x.end],
  });
  return {
    breaks: s.breaks.map(span),
    blocks: s.blocks.map(zone),
    gaps: s.gaps.map(zone),
    swings: s.swings.map((p) => ({ ...p, index: kept[p.index] })),
    equals: s.equals.map((e) => ({ ...e, from: kept[e.from], to: kept[e.to] })),
    extremes: s.extremes.map((e) => ({ ...e, index: kept[e.index] })),
  };
}
