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

type Target = Parameters<IPrimitivePaneRenderer["draw"]>[0];

const FONT_SIZE = 10;
const GAP = 2;
/** With too little room for every column's number, only these get one:
 * the candles whose volume is clearly out of the ordinary. */
export const RVOL_LABEL_NOTABLE = 2;

export interface RvolColumn {
  /** The column's height, in volume. */
  v: number;
  ratio: number | null;
  up: boolean;
}

interface Label {
  x: number;
  y: number;
  text: string;
  color: string;
  bold: boolean;
}

/** "2.3", or "13" from 10 up -- the × is left out above a column, where
 * every number means the same thing. */
export function rvolLabel(ratio: number): string {
  return ratio >= 10 ? ratio.toFixed(0) : ratio.toFixed(1);
}

const labelWidth = (text: string) => text.length * FONT_SIZE * 0.6;

/**
 * Which columns get a number. Every one that has an RVOL when the columns
 * are wide enough for it; otherwise only the notable ones, thinned from
 * the newest back so no two numbers run into each other.
 */
export function rvolLabelIndices(
  xs: (number | null)[],
  columns: RvolColumn[],
  spacing: number,
): number[] {
  const roomForAll = spacing >= labelWidth("0.0") + GAP;
  const kept: number[] = [];
  let lastX = Infinity;
  for (let i = columns.length - 1; i >= 0; i--) {
    const x = xs[i];
    const ratio = columns[i].ratio;
    if (x == null || ratio == null) continue;
    if (!roomForAll && ratio < RVOL_LABEL_NOTABLE) continue;
    const half = labelWidth(rvolLabel(ratio)) / 2;
    if (lastX - x < half * 2 + GAP) continue;
    kept.push(i);
    lastX = x;
  }
  return kept;
}

/**
 * Each volume column's RVOL as a number on top of it, so the shading need
 * not be read by eye. Attached to the volume series, so the numbers sit on
 * the columns at whatever height the volume scale gives them.
 */
export class RvolLabelsPrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApiBase<Time> | null = null;
  private series: ISeriesApi<SeriesType> | null = null;
  private requestUpdate: (() => void) | null = null;

  private columns: RvolColumn[] = [];
  private upColor = "#089981";
  private downColor = "#F23645";
  private labels: Label[] = [];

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

  setData(columns: RvolColumn[], upColor: string, downColor: string) {
    this.columns = columns;
    this.upColor = upColor;
    this.downColor = downColor;
    this.requestUpdate?.();
  }

  updateAllViews() {
    const labels: Label[] = [];
    const chart = this.chart;
    const series = this.series;
    const range = chart?.timeScale().getVisibleLogicalRange();
    if (chart && series && range && this.columns.length > 0) {
      const timeScale = chart.timeScale();
      const from = Math.max(0, Math.floor(range.from));
      const to = Math.min(this.columns.length - 1, Math.ceil(range.to));
      const visible = this.columns.slice(from, to + 1);
      const xs = visible.map((_, k) => timeScale.logicalToCoordinate((from + k) as Logical));
      for (const k of rvolLabelIndices(xs, visible, timeScale.options().barSpacing)) {
        const col = visible[k];
        const y = series.priceToCoordinate(col.v);
        const x = xs[k];
        if (x == null || y == null || col.ratio == null) continue;
        labels.push({
          x,
          y: y - GAP,
          text: rvolLabel(col.ratio),
          color: col.up ? this.upColor : this.downColor,
          bold: col.ratio >= RVOL_LABEL_NOTABLE,
        });
      }
    }
    this.labels = labels;
  }

  paneViews() {
    return [this.paneView];
  }

  private draw(target: Target) {
    const { labels } = this;
    if (labels.length === 0) return;
    target.useMediaCoordinateSpace(({ context: ctx }) => {
      ctx.save();
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      for (const l of labels) {
        ctx.font = `${l.bold ? "700 " : ""}${FONT_SIZE}px system-ui, sans-serif`;
        ctx.fillStyle = l.color;
        ctx.fillText(l.text, l.x, l.y);
      }
      ctx.restore();
    });
  }
}
