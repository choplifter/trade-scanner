import type {
  IChartApiBase,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesPrimitive,
  Logical,
  SeriesAttachedParameter,
  Time,
} from "lightweight-charts";

import type { ReleaseSlot } from "../../utils/releases";
import { barPosition } from "./noiseAreaPrimitive";

type Target = Parameters<IPrimitivePaneRenderer["draw"]>[0];

const VIOLET = { light: "130, 80, 223", dark: "188, 140, 255" };
/** Below the lines of text at the top of the chart. */
const TOP = 52;
const ROW = 20;
/** How far beside a line a click still counts as on it. */
const LINE_REACH = 6;

export interface ReleaseLinesData {
  slots: ReleaseSlot[];
  times: number[];
  /** Whether a time ahead can be placed on this chart's candles (intraday). */
  placeable: boolean;
  /** Draw what is already out too: a chart without the release markers. */
  past: boolean;
  dark: boolean;
}

export interface PlacedRelease {
  slot: ReleaseSlot;
  /** In bars, see barPosition; null: ahead, but not to be placed yet. */
  at: number | null;
}

/** Which releases get a line and where. One that is out leaves its place to
 * the marker on its candle, once there is that candle. */
export function placeReleases({ slots, times, placeable, past }: Omit<ReleaseLinesData, "dark">): PlacedRelease[] {
  const last = times[times.length - 1];
  return slots.flatMap((slot): PlacedRelease[] => {
    if (slot.t < times[0]) return [];
    const at = barPosition(times, slot.t);
    if (slot.out && !past && (!placeable || at < times.length)) return [];
    // Before its day has a candle, the closed hours between would count as bars.
    return [{ slot, at: placeable && last >= slot.opens ? at : null }];
  });
}

/**
 * The scheduled releases still ahead: a dashed line at their time in the
 * empty space right of the last candle, and while that lies off screen a tag
 * at the right edge.
 */
export class ReleaseLinesPrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApiBase<Time> | null = null;
  private requestUpdate: (() => void) | null = null;
  private placed: PlacedRelease[] = [];
  private dark = false;
  /** Where the last drawing put things, for clicks: tags before lines. */
  private drawn: { t: number; left: number; top: number; right: number; bottom: number }[] = [];
  private readonly view: IPrimitivePaneView = {
    zOrder: () => "top",
    renderer: () => ({ draw: (target: Target) => this.draw(target) }),
  };

  attached(param: SeriesAttachedParameter<Time>) {
    this.chart = param.chart;
    this.requestUpdate = param.requestUpdate;
  }

  detached() {
    this.chart = null;
    this.requestUpdate = null;
  }

  setData(data: ReleaseLinesData | null) {
    this.placed = data && data.times.length > 1 ? placeReleases(data) : [];
    this.dark = data?.dark ?? false;
    this.requestUpdate?.();
  }

  /** The release whose tag or line is at this point of the pane. */
  releaseAt(x: number, y: number): number | null {
    return this.drawn.find((d) => x >= d.left && x <= d.right && y >= d.top && y <= d.bottom)?.t ?? null;
  }

  paneViews() {
    return [this.view];
  }

  private draw(target: Target) {
    this.drawn = [];
    if (!this.chart || this.placed.length === 0) return;
    const timeScale = this.chart.timeScale();
    const origin = timeScale.logicalToCoordinate(0 as Logical);
    if (origin === null) return;
    const spacing = timeScale.options().barSpacing;
    const rgb = this.dark ? VIOLET.dark : VIOLET.light;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.save();
      ctx.font = "600 12px system-ui, sans-serif";
      ctx.textBaseline = "middle";
      let row = 0;
      const tag = (t: number, text: string, x: number, align: "left" | "right") => {
        const width = ctx.measureText(text).width + 10;
        const left = Math.max(2, align === "left" ? Math.min(x, mediaSize.width - width - 2) : x - width);
        const top = TOP + row * ROW;
        row += 1;
        this.drawn.unshift({ t, left, top, right: left + width, bottom: top + ROW - 2 });
        ctx.fillStyle = this.dark ? "rgba(26, 26, 25, 0.9)" : "rgba(252, 252, 251, 0.92)";
        ctx.fillRect(left, top, width, ROW - 2);
        ctx.strokeStyle = `rgba(${rgb}, 0.8)`;
        ctx.lineWidth = 1;
        ctx.strokeRect(left + 0.5, top + 0.5, width - 1, ROW - 3);
        ctx.fillStyle = `rgb(${rgb})`;
        ctx.fillText(text, left + 5, top + (ROW - 2) / 2);
      };
      for (const { slot, at } of this.placed) {
        // The left edge of the candle that begins then.
        const x = at === null ? Infinity : origin + (at - 0.5) * spacing;
        if (x < 0) continue;
        const label = `${slot.clock} ${slot.names}${slot.until ? ` · in ${slot.until}` : ""}`;
        if (x > mediaSize.width) {
          if (!slot.out) tag(slot.t, `${label} →`, mediaSize.width - 4, "right");
          continue;
        }
        ctx.strokeStyle = `rgba(${rgb}, 0.9)`;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, mediaSize.height);
        ctx.stroke();
        ctx.setLineDash([]);
        this.drawn.push({ t: slot.t, left: x - LINE_REACH, top: 0, right: x + LINE_REACH, bottom: mediaSize.height });
        tag(slot.t, label, x + 4, "left");
      }
      ctx.restore();
    });
  }
}
