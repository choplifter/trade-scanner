import type {
  IChartApiBase,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  ISeriesPrimitiveAxisView,
  Logical,
  SeriesAttachedParameter,
  SeriesType,
  Time,
} from "lightweight-charts";

import { distanceToSegment, timeToLogical, type Drawing, type DrawingPoint } from "../../utils/chartDrawings";

/** One colour for every hand-drawn line: none of the computed levels
 * (position, GEX, EM, VWAP) uses it, so a drawn line reads as the user's
 * own at a glance. */
export const DRAWING_COLOR = "#2f80ed";
const SELECTED_COLOR = "#f2994a";

/** How near (in CSS pixels) a click has to land to pick a line. */
const HIT_PX = 6;

type Target = Parameters<IPrimitivePaneRenderer["draw"]>[0];

interface Segment {
  id: string | null;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  selected: boolean;
  preview: boolean;
  /** Horizontal lines run edge to edge rather than between two points. */
  full: boolean;
}

/** Keeps a segment's ends within a sane distance of the pane: a point
 * years off-screen maps to a coordinate in the millions, which canvas
 * draws badly. Cut along the line, not clamped, so the slope survives. */
function clip(s: Segment, width: number): Segment | null {
  const lo = -width;
  const hi = 2 * width;
  let { x1, y1, x2, y2 } = s;
  if ((x1 < lo && x2 < lo) || (x1 > hi && x2 > hi)) return null;
  const at = (x: number) => (x2 === x1 ? y1 : y1 + ((x - x1) * (y2 - y1)) / (x2 - x1));
  if (x1 < lo) [x1, y1] = [lo, at(lo)];
  else if (x1 > hi) [x1, y1] = [hi, at(hi)];
  if (x2 < lo) [x2, y2] = [lo, at(lo)];
  else if (x2 > hi) [x2, y2] = [hi, at(hi)];
  return { ...s, x1, y1, x2, y2 };
}

/**
 * Draws the hand-drawn lines (utils/chartDrawings.ts) on the price series:
 * trend lines between their two points, horizontal lines across the pane
 * with their price on the axis. A series primitive rather than price lines
 * and line series, because a trend line's ends sit at times that need not
 * be candles of this timeframe -- a line series can only hold points at
 * bar times, a primitive draws wherever the coordinates say.
 */
export class DrawingsPrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApiBase<Time> | null = null;
  private series: ISeriesApi<SeriesType> | null = null;
  private requestUpdate: (() => void) | null = null;

  private drawings: Drawing[] = [];
  private times: number[] = [];
  private selectedId: string | null = null;
  private preview: { a: DrawingPoint; b: DrawingPoint } | null = null;

  private segments: Segment[] = [];
  private axisViews: ISeriesPrimitiveAxisView[] = [];

  private readonly paneView: IPrimitivePaneView = {
    renderer: () => ({ draw: (target: Target) => this.draw(target) }),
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

  setData(drawings: Drawing[], times: number[]) {
    this.drawings = drawings;
    this.times = times;
    if (this.selectedId && !drawings.some((d) => d.id === this.selectedId)) this.selectedId = null;
    this.requestUpdate?.();
  }

  setSelected(id: string | null) {
    this.selectedId = id;
    this.requestUpdate?.();
  }

  setPreview(preview: { a: DrawingPoint; b: DrawingPoint } | null) {
    this.preview = preview;
    this.requestUpdate?.();
  }

  private x(time: number): number | null {
    const logical = timeToLogical(this.times, time);
    if (logical == null || !this.chart) return null;
    return this.chart.timeScale().logicalToCoordinate(logical as Logical);
  }

  private y(price: number): number | null {
    return this.series?.priceToCoordinate(price) ?? null;
  }

  private trend(id: string | null, a: DrawingPoint, b: DrawingPoint, preview: boolean): Segment | null {
    const x1 = this.x(a.time);
    const x2 = this.x(b.time);
    const y1 = this.y(a.price);
    const y2 = this.y(b.price);
    if (x1 == null || x2 == null || y1 == null || y2 == null) return null;
    return { id, x1, y1, x2, y2, selected: id != null && id === this.selectedId, preview, full: false };
  }

  /** Coordinates move with every scroll and zoom; the library calls this
   * before each paint. */
  updateAllViews() {
    const segments: Segment[] = [];
    const axisViews: ISeriesPrimitiveAxisView[] = [];
    const series = this.series;
    const width = this.chart?.timeScale().width() ?? 0;
    if (series && width > 0) {
      for (const d of this.drawings) {
        if (d.kind === "hline") {
          const y = this.y(d.price);
          if (y == null) continue;
          const selected = d.id === this.selectedId;
          segments.push({ id: d.id, x1: 0, y1: y, x2: width, y2: y, selected, preview: false, full: true });
          const text = series.priceFormatter().format(d.price);
          axisViews.push({
            coordinate: () => y,
            text: () => text,
            textColor: () => "#ffffff",
            backColor: () => (selected ? SELECTED_COLOR : DRAWING_COLOR),
            visible: () => true,
            tickVisible: () => true,
          });
        } else {
          const s = this.trend(d.id, d.a, d.b, false);
          const cut = s && clip(s, width);
          if (cut) segments.push(cut);
        }
      }
      if (this.preview) {
        const s = this.trend(null, this.preview.a, this.preview.b, true);
        const cut = s && clip(s, width);
        if (cut) segments.push(cut);
      }
    }
    this.segments = segments;
    this.axisViews = axisViews;
  }

  paneViews() {
    return [this.paneView];
  }

  priceAxisViews() {
    return this.axisViews;
  }

  /** The line under a click, if any (CSS pixels within the pane). */
  drawingAt(x: number, y: number): string | null {
    this.updateAllViews();
    let best: { id: string; d: number } | null = null;
    for (const s of this.segments) {
      if (!s.id) continue;
      const d = s.full ? Math.abs(y - s.y1) : distanceToSegment(x, y, s.x1, s.y1, s.x2, s.y2);
      if (d <= HIT_PX && (!best || d < best.d)) best = { id: s.id, d };
    }
    return best?.id ?? null;
  }

  private draw(target: Target) {
    const segments = this.segments;
    if (segments.length === 0) return;
    target.useBitmapCoordinateSpace(({ context: ctx, horizontalPixelRatio: hr, verticalPixelRatio: vr, bitmapSize }) => {
      ctx.save();
      ctx.lineCap = "round";
      for (const s of segments) {
        ctx.strokeStyle = s.selected ? SELECTED_COLOR : DRAWING_COLOR;
        ctx.lineWidth = (s.selected ? 2 : 1.5) * hr;
        ctx.setLineDash(s.preview ? [6 * hr, 4 * hr] : []);
        ctx.beginPath();
        if (s.full) {
          const y = Math.round(s.y1 * vr) + 0.5;
          ctx.moveTo(0, y);
          ctx.lineTo(bitmapSize.width, y);
        } else {
          ctx.moveTo(s.x1 * hr, s.y1 * vr);
          ctx.lineTo(s.x2 * hr, s.y2 * vr);
        }
        ctx.stroke();
        // Handles on a selected or half-drawn trend line's ends.
        if (!s.full && (s.selected || s.preview)) {
          ctx.setLineDash([]);
          ctx.fillStyle = ctx.strokeStyle;
          for (const [px, py] of [
            [s.x1, s.y1],
            [s.x2, s.y2],
          ]) {
            ctx.beginPath();
            ctx.arc(px * hr, py * vr, 3.5 * hr, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
      ctx.restore();
    });
  }
}
