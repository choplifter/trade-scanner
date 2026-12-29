import type {
  IChartApiBase,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  Logical,
  SeriesAttachedParameter,
  SeriesType,
  Time,
} from "lightweight-charts";

import { LUX_RED, LUX_TEAL } from "../../utils/luxStrat";
import { noiseNote, turnLabels, type NoiseArea } from "../../utils/noiseArea";

type Target = Parameters<IPrimitivePaneRenderer["draw"]>[0];

const VIOLET = { light: "109, 40, 217", dark: "167, 139, 250" };
const GAP = 9;
const CHECK_EVERY = 1800;

/**
 * Where a moment lies on the bars, in bars: the candle that begins then has
 * its left edge at that whole number. Past the last candle it runs on at the
 * bars' own spacing.
 */
export function barPosition(times: number[], t: number): number {
  const n = times.length;
  if (n < 2) return 0;
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid + 1;
    else hi = mid;
  }
  const i = lo - 1;
  if (i < 0) return 0;
  const step = i < n - 1 ? times[i + 1] - times[i] : Math.min(times[n - 1] - times[n - 2], n > 2 ? times[n - 2] - times[n - 3] : Infinity);
  return i + (t - times[i]) / step;
}

interface Box {
  x1: number;
  x2: number;
  top: number;
  bottom: number;
}

interface Leg {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
}

/** The bound a signal was decided on, along the stretch it stood for. */
interface Bound {
  x1: number;
  x2: number;
  y: number;
  color: string;
}

interface Mark {
  x: number;
  y: number;
  text: string;
  color: string;
  above: boolean;
}

/**
 * The noise area (utils/noiseArea.ts): each stretch up to a check shaded
 * between the bounds that check will use, the trades of the rules from entry
 * to exit, the bound that decided each of them, and the state with the next check's prices at the top.
 */
export class NoiseAreaPrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApiBase<Time> | null = null;
  private series: ISeriesApi<SeriesType> | null = null;
  private requestUpdate: (() => void) | null = null;
  private data: { area: NoiseArea; times: number[]; lastPrice: number; dark: boolean } | null = null;

  private boxes: Box[] = [];
  private legs: Leg[] = [];
  private marks: Mark[] = [];
  private bounds: Bound[] = [];

  private readonly zoneView: IPrimitivePaneView = {
    zOrder: () => "bottom",
    renderer: () => ({ draw: (target: Target) => this.drawZone(target) }),
  };
  private readonly tradeView: IPrimitivePaneView = {
    zOrder: () => "top",
    renderer: () => ({ draw: (target: Target) => this.drawTrades(target) }),
  };

  attached(param: SeriesAttachedParameter<Time>) {
    this.chart = param.chart;
    this.series = param.series;
    this.requestUpdate = param.requestUpdate;
  }

  detached() {
    this.chart = null;
    this.series = null;
    this.requestUpdate = null;
  }

  setData(area: NoiseArea | null, times: number[], lastPrice: number, dark: boolean) {
    this.data = area && times.length > 1 ? { area, times, lastPrice, dark } : null;
    this.requestUpdate?.();
  }

  updateAllViews() {
    this.boxes = [];
    this.legs = [];
    this.marks = [];
    this.bounds = [];
    const { chart, series, data } = this;
    if (!chart || !series || !data) return;
    const { area, times, lastPrice } = data;
    const timeScale = chart.timeScale();
    const origin = timeScale.logicalToCoordinate(0 as Logical);
    if (origin === null) return;
    const spacing = timeScale.options().barSpacing;
    // A candle is drawn around its position, its left edge half a bar before.
    const x = (t: number) => origin + (barPosition(times, t) - 0.5) * spacing;
    const y = (price: number) => series.priceToCoordinate(price);
    const lastTime = times[times.length - 1];

    for (const s of area.sessions) {
      if (s.close <= times[0]) continue;
      let from = s.open;
      for (const step of s.steps) {
        // No further than the check now ahead.
        if (from > lastTime) break;
        const [top, bottom] = [y(step.upper), y(step.lower)];
        if (top !== null && bottom !== null) this.boxes.push({ x1: x(from), x2: x(step.t), top, bottom });
        from = step.t;
      }
      const labels = turnLabels(s.turns);
      s.turns.forEach((turn, i) => {
        if (turn.t < times[0]) return;
        const y1 = y(turn.price);
        if (y1 === null) return;
        const before = s.turns[i - 1];
        const next = s.turns[i + 1];
        const side = turn.side || before?.side || 1;
        const won = before?.side ? (turn.price - before.price) * before.side >= 0 : true;
        const color = turn.side ? (turn.side > 0 ? LUX_TEAL : LUX_RED) : won ? LUX_TEAL : LUX_RED;
        const bound = turn.bound == null ? null : y(turn.bound);
        if (bound !== null) this.bounds.push({ x1: x(turn.t - CHECK_EVERY), x2: x(turn.t), y: bound, color });
        this.marks.push({
          x: x(turn.t),
          y: y1,
          text: labels[i],
          color,
          // A long is named under its entry and over its exit.
          above: turn.side ? side < 0 : side > 0,
        });
        if (!turn.side) return;
        const [endT, endPrice] = next ? [next.t, next.price] : [lastTime, lastPrice];
        const y2 = y(endPrice);
        if (y2 === null) return;
        this.legs.push({
          x1: x(turn.t),
          y1,
          x2: x(endT),
          y2,
          color: (endPrice - turn.price) * turn.side >= 0 ? LUX_TEAL : LUX_RED,
        });
      });
    }
  }

  paneViews() {
    return [this.zoneView, this.tradeView];
  }

  private drawZone(target: Target) {
    if (!this.data || this.boxes.length === 0) return;
    const rgb = this.data.dark ? VIOLET.dark : VIOLET.light;
    target.useMediaCoordinateSpace(({ context: ctx }) => {
      ctx.save();
      for (const b of this.boxes) {
        ctx.fillStyle = `rgba(${rgb}, 0.1)`;
        ctx.fillRect(b.x1, b.top, b.x2 - b.x1, b.bottom - b.top);
        ctx.strokeStyle = `rgba(${rgb}, 0.9)`;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        for (const level of [b.top, b.bottom]) {
          ctx.moveTo(b.x1, level);
          ctx.lineTo(b.x2, level);
        }
        ctx.stroke();
      }
      ctx.restore();
    });
  }

  private drawTrades(target: Target) {
    const { data } = this;
    if (!data) return;
    const note = noiseNote(data.area);
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.save();
      ctx.lineWidth = 4;
      for (const b of this.bounds) {
        ctx.strokeStyle = b.color;
        ctx.beginPath();
        ctx.moveTo(b.x1, b.y);
        ctx.lineTo(b.x2, b.y);
        ctx.stroke();
      }
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 4]);
      for (const l of this.legs) {
        ctx.strokeStyle = l.color;
        ctx.beginPath();
        ctx.moveTo(l.x1, l.y1);
        ctx.lineTo(l.x2, l.y2);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.font = "600 12px system-ui, sans-serif";
      ctx.textAlign = "center";
      const halo = data.dark ? "rgba(0, 0, 0, 0.75)" : "rgba(255, 255, 255, 0.85)";
      ctx.lineJoin = "round";
      for (const m of this.marks) {
        ctx.fillStyle = m.color;
        ctx.beginPath();
        ctx.arc(m.x, m.y, 3.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.textBaseline = m.above ? "bottom" : "top";
        const ty = m.above ? m.y - GAP : m.y + GAP;
        ctx.strokeStyle = halo;
        ctx.lineWidth = 3;
        ctx.strokeText(m.text, m.x, ty);
        ctx.fillText(m.text, m.x, ty);
      }
      if (note) {
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.strokeStyle = halo;
        ctx.lineWidth = 4;
        ctx.fillStyle = `rgb(${data.dark ? VIOLET.dark : VIOLET.light})`;
        ctx.strokeText(note, 6, 8, mediaSize.width - 12);
        ctx.fillText(note, 6, 8, mediaSize.width - 12);
      }
      ctx.restore();
    });
  }
}
