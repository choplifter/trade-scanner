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

import { luxSide, type LuxCombo, type LuxNum, type OhlcBar } from "../../utils/luxStrat";
import { DEFAULT_STRAT_SETTINGS, type StratSettings } from "../../utils/stratSettings";

type Target = Parameters<IPrimitivePaneRenderer["draw"]>[0];

/** Below this many pixels per candle the numbers would only be a smear. */
const MIN_SPACING_FOR_NUMBERS = 3;
/** Gap between the candle and the first thing drawn under / over it. */
const GAP = 3;

interface Text {
  x: number;
  y: number;
  text: string;
  color: string;
  above: boolean;
  size: number;
  bold: boolean;
}

interface Outline {
  x: number;
  top: number;
  bottom: number;
  width: number;
  color: string;
}

/**
 * The Strat on the price series as "The Strat [LuxAlgo]" draws it (utils/
 * luxStrat.ts): each 3's full range outlined, each candle's number under it
 * in teal or over it in red, and the pivot combos ("|-2|3|2|") next to the
 * pivot candle, nearer to it than the number. Candle and wick colours are
 * set on the candle data (CandleChart's candlesFor), not here.
 */
export class StratPrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApiBase<Time> | null = null;
  private series: ISeriesApi<SeriesType> | null = null;
  private requestUpdate: (() => void) | null = null;

  private bars: OhlcBar[] = [];
  private nums: LuxNum[] = [];
  private combos: LuxCombo[] = [];
  private settings: StratSettings = DEFAULT_STRAT_SETTINGS;

  private texts: Text[] = [];
  private outlines: Outline[] = [];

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

  setData(bars: OhlcBar[], nums: LuxNum[], combos: LuxCombo[], settings: StratSettings = DEFAULT_STRAT_SETTINGS) {
    this.bars = bars;
    this.nums = nums;
    this.combos = combos;
    this.settings = settings;
    this.requestUpdate?.();
  }

  updateAllViews() {
    const texts: Text[] = [];
    const outlines: Outline[] = [];
    const chart = this.chart;
    const series = this.series;
    const range = chart?.timeScale().getVisibleLogicalRange();
    if (chart && series && range && this.bars.length > 0) {
      const from = Math.max(0, Math.floor(range.from));
      const to = Math.min(this.bars.length - 1, Math.ceil(range.to));
      const timeScale = chart.timeScale();
      const spacing = timeScale.options().barSpacing;
      // About the candle body's width, as TradingView's plotcandle outline.
      const bodyWidth = Math.max(1, Math.floor(spacing * 0.8));
      // plotchar's automatic size: as wide as a candle, within reason.
      const numberSize = Math.round(Math.min(22, Math.max(8, spacing * 0.9)));
      const comboSize = 10;
      const { upColor, downColor, numbers, combos, outlineThrees } = this.settings;

      // How far the pivot combo pushes the number away from the candle.
      const comboAt = new Map<string, LuxCombo>();
      if (combos) for (const c of this.combos) comboAt.set(`${c.index}:${c.low ? "below" : "above"}`, c);

      for (let i = from; i <= to; i++) {
        const bar = this.bars[i];
        const x = timeScale.logicalToCoordinate(i as Logical);
        const yHigh = series.priceToCoordinate(bar.h);
        const yLow = series.priceToCoordinate(bar.l);
        if (x == null || yHigh == null || yLow == null) continue;
        const num = this.nums[i];
        const side = luxSide(num, bar);
        const color = side === "up" ? upColor : downColor;

        if (outlineThrees && num === 3 && side) {
          outlines.push({ x, top: yHigh, bottom: yLow, width: bodyWidth, color });
        }

        const below = comboAt.get(`${i}:below`);
        const above = comboAt.get(`${i}:above`);
        if (below) {
          texts.push({ x, y: yLow + GAP, text: below.text, color: upColor, above: false, size: comboSize, bold: false });
        }
        if (above) {
          texts.push({ x, y: yHigh - GAP, text: above.text, color: downColor, above: true, size: comboSize, bold: false });
        }

        if (numbers && side && spacing >= MIN_SPACING_FOR_NUMBERS) {
          const text = num === -2 ? "2" : String(num);
          if (side === "up") {
            const y = yLow + GAP + (below ? comboSize + GAP : 0);
            texts.push({ x, y, text, color, above: false, size: numberSize, bold: false });
          } else {
            const y = yHigh - GAP - (above ? comboSize + GAP : 0);
            texts.push({ x, y, text, color, above: true, size: numberSize, bold: false });
          }
        }
      }
    }
    this.texts = texts;
    this.outlines = outlines;
  }

  paneViews() {
    return [this.paneView];
  }

  private draw(target: Target) {
    const { texts, outlines } = this;
    if (texts.length === 0 && outlines.length === 0) return;
    target.useMediaCoordinateSpace(({ context: ctx }) => {
      ctx.save();
      ctx.lineWidth = 1;
      for (const o of outlines) {
        ctx.strokeStyle = o.color;
        const left = Math.round(o.x - o.width / 2) + 0.5;
        ctx.strokeRect(left, Math.round(o.top) + 0.5, o.width, Math.max(1, Math.round(o.bottom - o.top)));
      }
      ctx.textAlign = "center";
      for (const t of texts) {
        ctx.font = `${t.bold ? "600 " : ""}${t.size}px system-ui, sans-serif`;
        ctx.textBaseline = t.above ? "bottom" : "top";
        ctx.fillStyle = t.color;
        ctx.fillText(t.text, t.x, t.y);
      }
      ctx.restore();
    });
  }
}
