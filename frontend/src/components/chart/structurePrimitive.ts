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
import type { FairValueGap, OrderBlock, Structure } from "../../utils/structure";
import type { StructureSettings } from "../../utils/structureSettings";
import { cullOverlapping, type Text } from "./stratPrimitive";

type Target = Parameters<IPrimitivePaneRenderer["draw"]>[0];

/** Standing zones drawn of each kind, the newest first (LuxAlgo's five). */
const MAX_ZONES = 5;
const GAP = 3;

/** Blocks in blue / rose, gaps in green / amber: the two often lie over one
 * another and must be told apart. Dark shades on the light page, light ones
 * on the dark page, to stand out from it and from the session tint. */
const ZONE_COLORS = {
  light: {
    block: { up: "29, 78, 216", down: "190, 18, 60" },
    gap: { up: "4, 120, 87", down: "180, 83, 9" },
    fill: 0.16,
  },
  dark: {
    block: { up: "96, 165, 250", down: "251, 113, 133" },
    gap: { up: "52, 211, 153", down: "251, 191, 36" },
    fill: 0.2,
  },
};

interface Line {
  x1: number;
  x2: number;
  y: number;
  /** Where it ends, if not level. */
  y2?: number;
  color: string;
  dash: number[];
}

interface Box {
  x: number;
  top: number;
  bottom: number;
  rgb: string;
  label: string;
  edge: boolean;
}

/** The newest zones not yet traded through. */
export function standing<T extends OrderBlock | FairValueGap>(zones: T[]): T[] {
  return zones.filter((z) => z.end === null).slice(-MAX_ZONES);
}

/**
 * Market structure on the price series (utils/structure.ts): each break a
 * line from the swing point to the candle that closed through it, solid
 * for the swing structure and dashed for the internal one, named BOS or
 * CHoCH; the standing order blocks and fair value gaps as boxes running to
 * the right edge; equal highs and lows dotted, the strong and weak high and
 * low as lines to the right edge.
 */
export class StructurePrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApiBase<Time> | null = null;
  private series: ISeriesApi<SeriesType> | null = null;
  private requestUpdate: (() => void) | null = null;
  private data: { found: Structure; settings: StructureSettings; dark: boolean } | null = null;

  private lines: Line[] = [];
  private boxes: Box[] = [];
  private texts: Text[] = [];

  private readonly boxView: IPrimitivePaneView = {
    zOrder: () => "bottom",
    renderer: () => ({ draw: (target: Target) => this.drawBoxes(target) }),
  };
  private readonly lineView: IPrimitivePaneView = {
    renderer: () => ({ draw: (target: Target) => this.drawLines(target) }),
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

  setData(found: Structure | null, settings: StructureSettings, dark: boolean) {
    this.data = found ? { found, settings, dark } : null;
    this.requestUpdate?.();
  }

  updateAllViews() {
    this.lines = [];
    this.boxes = [];
    this.texts = [];
    const { chart, series, data } = this;
    const range = chart?.timeScale().getVisibleLogicalRange();
    if (!chart || !series || !range || !data) return;
    const { found, settings } = data;
    const zoneColors = data.dark ? ZONE_COLORS.dark : ZONE_COLORS.light;
    const timeScale = chart.timeScale();
    const x = (index: number) => timeScale.logicalToCoordinate(index as Logical);
    const y = (price: number) => series.priceToCoordinate(price);

    const addZones = (zones: (OrderBlock | FairValueGap)[], colors: { up: string; down: string }, name: string) => {
      for (const z of zones) {
        const [left, top, bottom] = [x(z.from), y(z.high), y(z.low)];
        if (left === null || top === null || bottom === null) continue;
        this.boxes.push({
          x: left,
          top,
          bottom,
          rgb: z.up ? colors.up : colors.down,
          label: name,
          edge: "internal" in z && !z.internal,
        });
      }
    };
    if (settings.gaps) addZones(standing(found.gaps), zoneColors.gap, "FVG");
    if (settings.blocks) {
      // Each structure's own five, as far as that structure is shown.
      for (const internal of [true, false]) {
        if (!(internal ? settings.internal : settings.swing)) continue;
        addZones(standing(found.blocks.filter((b) => b.internal === internal)), zoneColors.block, "OB");
      }
    }

    const labels: Text[] = [];
    for (const b of found.breaks) {
      if (!(b.internal ? settings.internal : settings.swing)) continue;
      if (b.index < range.from || b.from > range.to) continue;
      const [x1, x2, level] = [x(b.from), x(b.index), y(b.level)];
      if (x1 === null || x2 === null || level === null) continue;
      const color = b.up ? LUX_TEAL : LUX_RED;
      this.lines.push({ x1, x2, y: level, color, dash: b.internal ? [4, 3] : [] });
      labels.push({
        x: (x1 + x2) / 2,
        y: b.up ? level - GAP : level + GAP,
        text: b.choch ? "CHoCH" : "BOS",
        color,
        above: b.up,
        size: b.internal ? 9 : 11,
        bold: !b.internal,
      });
    }
    if (settings.equals) {
      for (const e of found.equals) {
        if (e.to < range.from || e.from > range.to) continue;
        const [x1, x2, y1, y2] = [x(e.from), x(e.to), y(e.fromPrice), y(e.price)];
        if (x1 === null || x2 === null || y1 === null || y2 === null) continue;
        const color = e.high ? LUX_RED : LUX_TEAL;
        this.lines.push({ x1, x2, y: y1, y2, color, dash: [1, 2] });
        labels.push({
          x: (x1 + x2) / 2,
          y: e.high ? Math.min(y1, y2) - GAP : Math.max(y1, y2) + GAP,
          text: e.high ? "EQH" : "EQL",
          color,
          above: e.high,
          size: 9,
          bold: false,
        });
      }
    }
    if (settings.extremes) {
      for (const e of found.extremes) {
        const [x1, level] = [x(e.index), y(e.price)];
        if (x1 === null || level === null) continue;
        const right = timeScale.width();
        const color = e.high ? LUX_RED : LUX_TEAL;
        this.lines.push({ x1, x2: right, y: level, color, dash: [] });
        labels.push({
          x: right - 40,
          y: e.high ? level - GAP : level + GAP,
          text: `${e.strong ? "Strong" : "Weak"} ${e.high ? "High" : "Low"}`,
          color,
          above: e.high,
          size: 11,
          bold: true,
        });
      }
    }
    if (settings.swingPoints) {
      for (const p of found.swings) {
        if (!p.name || p.index < range.from || p.index > range.to) continue;
        const [px, py] = [x(p.index), y(p.price)];
        if (px === null || py === null) continue;
        const color = p.high ? LUX_RED : LUX_TEAL;
        labels.push({ x: px, y: p.high ? py - GAP : py + GAP, text: p.name, color, above: p.high, size: 11, bold: true });
      }
    }
    // The swing structure's names win over the internal ones' in their way.
    const major = cullOverlapping(labels.filter((t) => t.bold));
    const minor = cullOverlapping(labels.filter((t) => !t.bold)).filter(
      (t) => cullOverlapping([...major, t]).length > major.length,
    );
    this.texts = [...major, ...minor];
  }

  paneViews() {
    return [this.boxView, this.lineView];
  }

  private drawBoxes(target: Target) {
    if (this.boxes.length === 0) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.save();
      const fill = (this.data?.dark ? ZONE_COLORS.dark : ZONE_COLORS.light).fill;
      ctx.font = "600 10px system-ui, sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (const b of this.boxes) {
        const height = Math.max(1, b.bottom - b.top);
        // Told by its outline and the bar where it begins, the fill light: an
        // overnight gap can be taller than the day's range and must not bury
        // the candles.
        ctx.fillStyle = `rgba(${b.rgb}, ${fill})`;
        ctx.fillRect(b.x, b.top, mediaSize.width - b.x, height);
        ctx.strokeStyle = `rgba(${b.rgb}, ${b.edge ? 1 : 0.6})`;
        ctx.lineWidth = b.edge ? 1.5 : 1;
        ctx.strokeRect(b.x, b.top, mediaSize.width - b.x + 3, height);
        ctx.fillStyle = `rgb(${b.rgb})`;
        ctx.fillRect(b.x, b.top, 3, height);
        ctx.fillText(b.label, mediaSize.width - 4, (b.top + b.bottom) / 2);
      }
      ctx.restore();
    });
  }

  private drawLines(target: Target) {
    if (this.lines.length === 0 && this.texts.length === 0) return;
    target.useMediaCoordinateSpace(({ context: ctx }) => {
      ctx.save();
      ctx.lineWidth = 1;
      for (const l of this.lines) {
        ctx.strokeStyle = l.color;
        ctx.setLineDash(l.dash);
        ctx.beginPath();
        ctx.moveTo(l.x1, Math.round(l.y) + 0.5);
        ctx.lineTo(l.x2, Math.round(l.y2 ?? l.y) + 0.5);
        ctx.stroke();
      }
      ctx.textAlign = "center";
      for (const t of this.texts) {
        ctx.font = `${t.bold ? "600 " : ""}${t.size}px system-ui, sans-serif`;
        ctx.textBaseline = t.above ? "bottom" : "top";
        ctx.fillStyle = t.color;
        ctx.fillText(t.text, t.x, t.y);
      }
      ctx.restore();
    });
  }
}
