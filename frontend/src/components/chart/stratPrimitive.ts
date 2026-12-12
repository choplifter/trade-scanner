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

import { STRAT_INSIDE_COLOR, STRAT_OUTSIDE_COLOR, type StratPattern, type StratType } from "../../utils/strat";

type Target = Parameters<IPrimitivePaneRenderer["draw"]>[0];

/** Below this many pixels per candle the numbers would overlap, so only
 * the setups are labelled. */
const MIN_SPACING_FOR_NUMBERS = 14;

interface Label {
  x: number;
  y: number;
  text: string;
  color: string;
  /** Above the candle (a setup) or below it (the number). */
  above: boolean;
  bold: boolean;
}

/**
 * The Strat's labels on the price series (utils/strat.ts): each candle's
 * number under its low, and each setup's name over the high of the candle
 * that completes it. The candle colours themselves are set on the candle
 * data (CandleChart's data effect), not here.
 */
export class StratPrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApiBase<Time> | null = null;
  private series: ISeriesApi<SeriesType> | null = null;
  private requestUpdate: (() => void) | null = null;

  private bars: { h: number; l: number }[] = [];
  private types: (StratType | null)[] = [];
  private patterns: StratPattern[] = [];
  private up = "#26a69a";
  private down = "#ef5350";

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

  setData(
    bars: { h: number; l: number }[],
    types: (StratType | null)[],
    patterns: StratPattern[],
    colors: { up: string; down: string },
  ) {
    this.bars = bars;
    this.types = types;
    this.patterns = patterns;
    this.up = colors.up;
    this.down = colors.down;
    this.requestUpdate?.();
  }

  updateAllViews() {
    const labels: Label[] = [];
    const chart = this.chart;
    const series = this.series;
    const range = chart?.timeScale().getVisibleLogicalRange();
    if (chart && series && range && this.bars.length > 0) {
      const from = Math.max(0, Math.floor(range.from));
      const to = Math.min(this.bars.length - 1, Math.ceil(range.to));
      const timeScale = chart.timeScale();
      if (timeScale.options().barSpacing >= MIN_SPACING_FOR_NUMBERS) {
        for (let i = from; i <= to; i++) {
          const type = this.types[i];
          if (!type) continue;
          const x = timeScale.logicalToCoordinate(i as Logical);
          const y = series.priceToCoordinate(this.bars[i].l);
          if (x == null || y == null) continue;
          const color =
            type === "1" ? STRAT_INSIDE_COLOR : type === "3" ? STRAT_OUTSIDE_COLOR : type === "2U" ? this.up : this.down;
          labels.push({ x, y: y + 4, text: type, color, above: false, bold: false });
        }
      }
      for (const p of this.patterns) {
        if (p.index < from || p.index > to) continue;
        const x = timeScale.logicalToCoordinate(p.index as Logical);
        const y = series.priceToCoordinate(this.bars[p.index].h);
        if (x == null || y == null) continue;
        labels.push({
          x,
          y: y - 4,
          text: `${p.bullish ? "▲" : "▼"} ${p.name}`,
          color: p.bullish ? this.up : this.down,
          above: true,
          bold: true,
        });
      }
    }
    this.labels = labels;
  }

  paneViews() {
    return [this.paneView];
  }

  private draw(target: Target) {
    const labels = this.labels;
    if (labels.length === 0) return;
    target.useMediaCoordinateSpace(({ context: ctx }) => {
      ctx.save();
      ctx.textAlign = "center";
      for (const l of labels) {
        ctx.font = `${l.bold ? "600 " : ""}10px system-ui, sans-serif`;
        ctx.textBaseline = l.above ? "bottom" : "top";
        ctx.fillStyle = l.color;
        ctx.fillText(l.text, l.x, l.y);
      }
      ctx.restore();
    });
  }
}
