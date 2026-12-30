import { useEffect, useRef } from "react";
import {
  CandlestickSeries,
  createChart,
  createSeriesMarkers,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  type CandlestickData,
  type HistogramData,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type LineData,
  type MouseEventParams,
  type IRange,
  type Time,
  type WhitespaceData,
  type UTCTimestamp,
} from "lightweight-charts";

import { isMarkerSeries, isPointSeries } from "../../types/alpaca";
import { getPalette } from "../../api/settings";
import { useSettings } from "../../hooks/useSettings";
import type { ChartPalette } from "../../api/chartTheme";
import type { Bar, IndicatorResult, IndicatorStyle } from "../../types/alpaca";
import { crosshairTimeFormatter, tickMarkFormatter } from "../../utils/chartTime";
import { SESSION_FILLS, etMinutes, sessionBandData, sessionBandOptions, sessionKind } from "./sessionBands";
import { logicalToTime, type Drawing, type DrawingPoint, type DrawTool, type NewDrawing } from "../../utils/chartDrawings";
import { DrawingsPrimitive } from "./drawingsPrimitive";
import { StratPrimitive } from "./stratPrimitive";
import { NoiseAreaPrimitive } from "./noiseAreaPrimitive";
import { Arrows } from "./Arrows";
import { ReleaseLinesPrimitive } from "./releaseLinesPrimitive";
import type { NoiseArea } from "../../utils/noiseArea";
import type { ReleaseSlot } from "../../utils/releases";
import { StructurePrimitive } from "./structurePrimitive";
import { structureOver } from "../../utils/structure";
import { chartLabel } from "../../utils/chartLabels";
import { DEFAULT_STRUCTURE_SETTINGS, type StructureSettings } from "../../utils/structureSettings";
import { VolumeProfilePrimitive } from "./volumeProfilePrimitive";
import { DEFAULT_VOLUME_PROFILE, type VolumeProfileSettings } from "../../utils/volumeProfileSettings";
import { luxSide, luxStratOver } from "../../utils/luxStrat";
import { DEFAULT_STRAT_SETTINGS, shownSetups, type StratSettings } from "../../utils/stratSettings";
import { formatRvol, rvolAlpha, rvolByBar } from "../../utils/rvol";
import { RvolLabelsPrimitive } from "./rvolLabelsPrimitive";
import { rgba } from "../../api/chartTheme";
import { publishCrosshair, subscribeCrosshair } from "../../utils/crosshairSync";

/** Candles carry open/high/low; a line carries only the close. Both read the
 * same bars -- the line is for seeing the shape of a move without the wicks,
 * which on a thin premarket tape is mostly noise. */
export type ChartType = "candles" | "line";

/** What the mouse does over the chart.
 *
 * "pointer" hides the crosshair entirely -- an ordinary arrow, for when the
 * lines are in the way. "crosshair" follows the mouse freely. "magnet" snaps
 * the horizontal line to the nearest of the bar's open/high/low/close, which
 * is the one that answers "is this level actually where that wick ended" --
 * reading a price off a free crosshair is guesswork at a few pixels per cent.
 *
 * Not an indicator, and could not be: an indicator is a backend file that
 * returns numbers to draw. This is a property of the chart, not of the data. */
export type CursorMode = "pointer" | "crosshair" | "magnet";

const CROSSHAIR_MODES: Record<CursorMode, CrosshairMode> = {
  pointer: CrosshairMode.Hidden,
  crosshair: CrosshairMode.Normal,
  magnet: CrosshairMode.MagnetOHLC,
};

interface CandleChartProps {
  bars: Bar[];
  chartType: ChartType;
  vwap: (number | null)[];
  /** Already filtered down to whatever the Levels dropdown has checked --
   * this component draws exactly what it's given, it doesn't decide what's
   * on. */
  indicators: IndicatorResult[];
  /** Entry/stop/target for the position open on the symbol on screen, if
   * any. Null when there is none; an individual field is null when the
   * Levels dropdown has that one unchecked. */
  positionLevels: PositionLevels | null;
  /** Entry/stop/target from the order ticket currently being built for the
   * symbol on screen -- not a real position, drawn dashed (see
   * INDICATIVE_LINE_STYLE) specifically so it can never be mistaken for one.
   * Same per-field nulling convention as positionLevels. Independent of it:
   * a real position and a draft ticket for the same symbol can both have
   * values, and both draw -- e.g. planning a scale-in the levels line
   * shows next to the position already protecting it. */
  indicativeLevels: PositionLevels | null;
  /** Working orders to draw as dashed lines with their own labels (buy in
   * the entry colour, sell in the target colour). Draggable where the level
   * says how to move it (see OrderLevel.onDrag). */
  orderLevels?: OrderLevel[];
  /** Dragging a real position's Stop or Target line to a new price calls
   * this with the field and the price it was dropped at -- the caller is
   * responsible for actually moving the order (and for what happens if that
   * fails: resolving to false puts the line back where it was). Undefined, or a field
   * whose line has nothing to move (see the position-lines effect), means
   * that line isn't offered as draggable at all -- entry is never included,
   * it's a fill price, not an order. */
  onMovePositionLevel?: (field: "stop" | "target", price: number) => Promise<boolean>;
  /** Same as onMovePositionLevel, for the order ticket's draft Stop/Target
   * lines -- there's no order to move here, so the caller just writes the
   * new price back into the ticket's own input (see IndicativeLevels'
   * onDragStop/onDragTarget, which is what ChartWidget wires this to). */
  onMoveIndicativeLevel?: (field: "stop" | "target", price: number) => void;
  cursorMode: CursorMode;
  /** The colour scheme in force (Settings dialog) and whether rising
   * candles draw hollow; both re-theme the live chart. */
  palette: ChartPalette;
  hollowCandles: boolean;
  /** True on the dark page: the axis text and grid colours are re-read
   * from the CSS variables when it flips. */
  dark: boolean;
  /** Locale for the axis number format (Settings > Display). */
  locale?: string;
  /** TradingView's auto-scroll. On: every new candle snaps the viewport
   * back to the newest bar (own zoom kept), wherever the viewer had
   * dragged it. Off: the chart only follows while already at the right
   * edge, and stays put anywhere else. */
  autoScroll: boolean;
  /** Unix seconds to scroll into view — a backtest pick's entry time, or a
   * journal trade's entry time when focusTrade is set. Null leaves the
   * chart wherever the user left it. */
  focusTime?: number | null;
  /** Set alongside focusTime when the focus is a closed trade
   * (TradeJournalWidget), not a backtest pick -- draws "Entry" (at
   * focusTime) and "Exit" arrows spanning the trade, and scrolls to show
   * the whole trade rather than padding around one point. Null/undefined
   * means focusTime (if any) is a plain backtest pick, drawn as "Pick". */
  focusTrade?: { exitTime: number; won: boolean } | null;
  /** Recent headlines to pin on the timeline, each at the bar nearest its
   * publish time. Same items the info panel lists — the marker answers
   * "when", the panel answers "what". */
  news?: { time: number; headline: string }[];
  /** A bar carrying a 📰 pin was clicked. Receives the publish times of
   * the stories pinned there — the id the info panel can find them by. */
  onNewsClick?: (newsTimes: number[]) => void;
  /** A scheduled release was clicked: its line of text, its line ahead or
   * the candle it landed in. Unix seconds; empty when a click opened news
   * alone. */
  onReleaseClick?: (releaseTimes: number[]) => void;
  /** Tint premarket/after-hours bars TradingView-style. Off on daily and
   * coarser charts, where one bar spans whole sessions and the tint would
   * describe nothing. */
  shadeSessions?: boolean;
  /** Lines drawn by hand on this symbol (utils/chartDrawings.ts), drawn on
   * every timeframe at the times and prices they were placed at. */
  drawings?: Drawing[];
  /** The drawing tool in hand: the next click(s) on the chart place a
   * horizontal line (one click) or a trend line (two). Null: clicks select
   * a drawn line, and Delete removes the selected one. */
  drawTool?: DrawTool | null;
  onAddDrawing?: (drawing: NewDrawing) => void;
  onRemoveDrawing?: (id: string) => void;
  /** A drawing was placed or the tool was cancelled (Esc): the caller puts
   * the tool down, the way TradingView does after each line. */
  onDrawToolDone?: () => void;
  /** The symbol whose charts share this one's crosshair (utils/
   * crosshairSync.ts); null keeps the crosshair to this chart. */
  crosshairSyncSymbol?: string | null;
  /** The Strat (utils/strat.ts): candles coloured by type (1, 2U, 2D, 3),
   * the number under each, and the setups named over their trigger candle. */
  strat?: boolean;
  /** Number the Strat over the regular session only (intraday charts):
   * premarket and after-hours candles stay uncoloured and unnumbered, and
   * the 09:30 candle is typed against the previous day's last one, as on
   * TradingView's RTH chart. */
  stratRthOnly?: boolean;
  /** How the Strat is drawn (utils/stratSettings.ts). */
  stratSettings?: StratSettings;
  /** BOS, CHoCH, order blocks and fair value gaps (utils/structure.ts);
   * intraday with or without extended hours, by its settings. */
  marketStructure?: boolean;
  structureSettings?: StructureSettings;
  /** The noise area and its signals (utils/noiseArea.ts), intraday only. */
  noiseArea?: NoiseArea | null;
  /** The scheduled releases around the chart's moment: a line of text at
   * the top, and those ahead drawn at their time. */
  releases?: ReleaseSlot[];
  /** A time ahead has its place on these candles (intraday). */
  releasesPlaceable?: boolean;
  /** Also draw those already out: this chart has no release markers. */
  releasesPast?: boolean;
  /** Volume columns shaded by relative volume, and the RVOL readout. */
  rvol?: boolean;
  /** RVOL against the same time of day (intraday, 1h, 4h); otherwise
   * against the candles just before (daily and up). */
  rvolByTime?: boolean;
  /** The volume profile (utils/volumeProfile.ts) and how it is drawn. */
  volumeProfile?: VolumeProfileSettings;
  /** The bars the profile reads its volume from -- the minute bars on an
   * intraday chart; the chart's own candles when absent. */
  profileSourceBars?: Bar[];
  /** Whether this chart has sessions to draw a profile per (intraday, 1h,
   * 4h); daily and up draw the visible range's. */
  profileSessions?: boolean;
  /** Count the profile over the regular session only. */
  profileRthOnly?: boolean;
}

/** How many bars of history/future to show either side of a focused pick
 * (or a journal trade's entry/exit) -- bar count rather than a fixed time
 * span so it means the same thing on any timeframe: wide enough to see what
 * led into the entry and what happened after, narrow enough that the bar in
 * question is still identifiable. */
const FOCUS_PADDING_BARS = 12;

/** Same pin the Dash backtest page drops on a clicked pick (see
 * dash_app/assets/lightweight_chart.html's markPick), so the two surfaces
 * mark an entry identically. */
const PICK_MARKER_COLOR = "#2a78d6";

/** Entry/stop/target for whatever position is open on the symbol on screen.
 * Each field is independently nullable -- the caller (ChartWidget) nulls out
 * whichever of the three the Levels dropdown has unchecked, so this is drawn
 * unconditionally: by the time it gets here, null already means "hidden." */
export interface PositionLevels {
  side: "long" | "short";
  entry: number | null;
  stop: number | null;
  target: number | null;
}

/** A working order's price, drawn dashed with its own label -- used by the
 * premium chart for orders resting on the contract. */
export interface OrderLevel {
  price: number;
  title: string;
  side: "buy" | "sell";
  /** Overrides the side colour -- premium triggers use the stop/target
   * colours of a position. */
  color?: string;
  /** Makes the line draggable: called with the price it was dropped at.
   * Resolving to false puts the line back where it was. */
  onDrag?: (price: number) => Promise<boolean>;
}

export const POSITION_ENTRY_COLOR = "#5b8bd6";
// Same up/down pair as the candles -- a position's stop and target reuse
// the chart's own favourable/unfavourable semantic rather than a second
// palette. Read from the settings store at draw time so a scheme change
// in the Settings dialog re-colours them with the candles.
export function positionTargetColor(): string {
  return getPalette().up;
}
export function positionStopColor(): string {
  return getPalette().down;
}
// Solid and a shade wider than a "level" indicator's default (width 1,
// dashed) so a position line reads as distinct at a glance.
const VWAP_COLOR = "#eda100";
const POSITION_LINE_WIDTH = 2 as const;
// Indicative (draft-ticket) lines reuse positionLevels' own colors -- same
// meaning, just not real yet -- but stay dashed at all times, unlike a real
// position's always-solid lines, so the two can never read as the same
// thing even at a glance.
const INDICATIVE_LINE_WIDTH = 2 as const;
const INDICATIVE_LINE_STYLE = LineStyle.Dashed;

/** The bar closest to `time`, since a pick's entry rarely lands exactly on a
 * bar boundary of whatever timeframe is being displayed -- a 5-minute entry
 * viewed on a daily chart has no exact match at all. */
function nearestBarTime(bars: Bar[], time: number): UTCTimestamp | null {
  let nearest: UTCTimestamp | null = null;
  let bestDiff = Infinity;
  for (const bar of bars) {
    const barTime = toUnixSeconds(bar.t);
    const diff = Math.abs(barTime - time);
    if (diff < bestDiff) {
      bestDiff = diff;
      nearest = barTime;
    }
  }
  return nearest;
}

/** The start time of the bar whose span contains `time` -- the last bar
 * starting at or before it -- or null when `time` falls outside the loaded
 * bars. For a marker that stands for a moment (a release, a yield move):
 * nearestBarTime would put a 14:00 FOMC on the *next* day's daily candle,
 * which starts closer to it than its own does. Past the last bar counts as
 * outside unless it is within that bar's own span (taken as the gap to the
 * bar before it), so a release scheduled for later today does not pin
 * itself to the forming candle early. */
function containingBarTime(bars: Bar[], time: number): UTCTimestamp | null {
  if (bars.length === 0) return null;
  const first = toUnixSeconds(bars[0].t);
  if (time < first) return null;
  let lo = 0;
  let hi = bars.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (toUnixSeconds(bars[mid].t) <= time) lo = mid;
    else hi = mid - 1;
  }
  if (lo === bars.length - 1 && bars.length > 1) {
    const last = toUnixSeconds(bars[lo].t);
    const span = last - toUnixSeconds(bars[lo - 1].t);
    if (time >= last + span) return null;
  }
  return toUnixSeconds(bars[lo].t);
}

/** The index of the bar closest to `time` -- for setVisibleLogicalRange,
 * which (unlike setVisibleRange) is the mechanism this file's default view
 * and resize handling already rely on. A time-based setVisibleRange call
 * was tried first for the focus-scroll effect below and found to be
 * silently overridden back to the default right-anchored view on this
 * chart (confirmed live: the exact requested {from, to} read back
 * unchanged as the *default* range immediately after the call, with
 * shiftVisibleRangeOnNewBar -- a chart default this file doesn't turn off
 * -- the likely cause). Logical/index-based ranging doesn't hit that path. */
function nearestBarIndex(bars: Bar[], time: number): number | null {
  let nearest: number | null = null;
  let bestDiff = Infinity;
  for (let i = 0; i < bars.length; i++) {
    const diff = Math.abs(toUnixSeconds(bars[i].t) - time);
    if (diff < bestDiff) {
      bestDiff = diff;
      nearest = i;
    }
  }
  return nearest;
}

function toUnixSeconds(iso: string): UTCTimestamp {
  return Math.floor(new Date(iso).getTime() / 1000) as UTCTimestamp;
}

function barToCandle(bar: Bar): CandlestickData {
  return { time: toUnixSeconds(bar.t), open: bar.o, high: bar.h, low: bar.l, close: bar.c };
}

/** The Strat over the chart's bars, LuxAlgo's way (utils/luxStrat.ts),
 * regular session only when asked. */
function stratFor(bars: Bar[], rthOnly: boolean, pivotLength: number) {
  return luxStratOver(
    bars,
    rthOnly ? (i) => sessionKind(toUnixSeconds(bars[i].t)) === "regular" : undefined,
    pivotLength,
  );
}

/** The candles, styled as "The Strat [LuxAlgo]" does when it is on: a 2
 * coloured whole (teal up, red down), a 1 only its wick (teal or red by
 * its close), everything else as it is -- a 3's outline is drawn by the
 * StratPrimitive. A hollow rising candle keeps its empty body. */
function candlesFor(
  bars: Bar[],
  strat: boolean,
  rthOnly: boolean,
  hollow: boolean,
  settings: StratSettings,
): CandlestickData[] {
  if (!strat || !settings.colorCandles) return bars.map(barToCandle);
  const { nums } = stratFor(bars, rthOnly, settings.pivotLength);
  return bars.map((bar, i) => {
    const candle = barToCandle(bar);
    const num = nums[i];
    const side = luxSide(num, bar);
    if (!side) return candle;
    const color = side === "up" ? settings.upColor : settings.downColor;
    if (num === 1) return { ...candle, wickColor: color };
    if (num !== 2 && num !== -2) return candle;
    return {
      ...candle,
      color: hollow && bar.c >= bar.o ? "transparent" : color,
      borderColor: color,
      wickColor: color,
    };
  });
}

/** The Strat outlines and labels for the same candles. */
function feedStratLabels(
  primitive: StratPrimitive | null,
  bars: Bar[],
  strat: boolean,
  rthOnly: boolean,
  settings: StratSettings,
) {
  if (!primitive) return;
  if (!strat) {
    primitive.setData([], [], [], []);
    return;
  }
  const { nums, combos, setups } = stratFor(bars, rthOnly, settings.pivotLength);
  primitive.setData(bars, nums, combos, shownSetups(setups, settings), settings);
}

function barToClose(bar: Bar): LineData {
  return { time: toUnixSeconds(bar.t), value: bar.c };
}

function barToVolume(bar: Bar, palette: ChartPalette, ratio?: number | null): HistogramData {
  const up = bar.c >= bar.o;
  return {
    time: toUnixSeconds(bar.t),
    value: bar.v,
    color:
      ratio === undefined
        ? up ? palette.volumeUp : palette.volumeDown
        : rgba(up ? palette.up : palette.down, rvolAlpha(ratio)),
  };
}

/** The volume columns, shaded by RVOL (utils/rvol.ts) when it is on. */
function volumesFor(bars: Bar[], palette: ChartPalette, ratios: (number | null)[] | null): HistogramData[] {
  return bars.map((bar, i) => barToVolume(bar, palette, ratios ? ratios[i] : undefined));
}

/** The RVOL numbers on the volume columns, in the candles' colours. */
function feedRvolLabels(
  primitive: RvolLabelsPrimitive | null,
  bars: Bar[],
  ratios: (number | null)[] | null,
  palette: ChartPalette,
) {
  if (!primitive) return;
  if (!ratios) {
    primitive.setData([], palette.up, palette.down);
    return;
  }
  primitive.setData(
    bars.map((bar, i) => ({ v: bar.v, ratio: ratios[i] ?? null, up: bar.c >= bar.o })),
    palette.up,
    palette.down,
  );
}

/** Each candle's RVOL: against the same time of day where the chart has
 * one, against the candles just before where it does not (daily and up). */
function rvolFor(bars: Bar[], byTime: boolean): (number | null)[] {
  return rvolByBar(bars, byTime ? (i) => String(etMinutes(toUnixSeconds(bars[i].t))) : () => "");
}

/** The candlestick series' colour options for a palette and style. Hollow
 * rising candles: transparent body with a coloured border (TradingView's
 * "hollow candles"), falling ones stay filled. */
function candleOptions(palette: ChartPalette, hollow: boolean) {
  return {
    upColor: hollow ? "transparent" : palette.up,
    downColor: palette.down,
    borderVisible: hollow,
    borderUpColor: palette.wickUp ?? palette.up,
    borderDownColor: palette.wickDown ?? palette.down,
    wickUpColor: palette.wickUp ?? palette.up,
    wickDownColor: palette.wickDown ?? palette.down,
  };
}

function themeColors() {
  const style = getComputedStyle(document.body);
  return {
    textColor: style.getPropertyValue("--text-secondary").trim() || "#888888",
    gridColor: style.getPropertyValue("--gridline").trim() || "#2c2c2a",
    lineColor: style.getPropertyValue("--text-primary").trim() || "#0b0b0b",
  };
}

// Pixels per bar for the default view. 6 is TradingView's own default bar
// spacing; at 3 (the previous value) a 1400px pane opened on ~470 5-minute
// bars -- two and a half sessions of extended-hours tape -- and the price
// axis, autoscaled over all of it, flattened every candle to a sliver.
// minBarSpacing on the time scale still lets a viewer zoom out past this.
const MIN_SPACING = 6;
const MAX_SPACING = 12;

// Empty chart kept to the right of the newest bar while level lines are
// shown, so their labels have somewhere to sit that is not on top of the
// candles.
//
// Two earlier attempts are worth recording, because both looked plausible:
// padding the visible logical range did nothing (setVisibleLogicalRange
// clamps `to` at the last bar), and widening the price scale via
// minimumWidth shrank the whole pane, which moved the labels left along with
// the chart and so did not separate them. rightOffsetPixels scrolls the
// content within a pane of unchanged width, which is the thing actually
// wanted.
const LEVEL_LABEL_CLEARANCE_PX = 150;

// Wide enough for "1234.56" plus the axis padding at the chart's font, so
// the axis never resizes with the digits of the last price (see the price
// scale options in the series effect).
const PRICE_AXIS_MIN_WIDTH = 72;

// Every place that repositions the viewport has to re-assert the margin,
// because setting a visible range repositions the content and drops it.
// That is what made the first attempts look like the option did nothing: it
// was applied, then immediately cancelled by the next range set -- including
// the one the indicators effect does itself, restoring the range it saved
// before adding the lines.
//
// The converse holds too, and it is the sharper edge: applying
// rightOffsetPixels is itself a scroll. lightweight-charts turns the option
// straight into setRightOffset(px / barSpacing), which puts the newest bar
// that many pixels from the right edge wherever the viewer currently is.
// Called on a chart someone has dragged back into history, it yanks them to
// the newest bar. That was the "chart springs back when I scroll left" bug:
// the indicators effect re-ran on every live tick and re-asserted the margin
// each time. Only call this when the viewport is (about to be) at the right
// edge -- viewportAtRightEdge below -- where the margin is the only thing
// it changes.
function applyLabelClearance(chart: IChartApi, needsClearance: boolean) {
  chart.timeScale().applyOptions({
    rightOffsetPixels: needsClearance ? LEVEL_LABEL_CLEARANCE_PX : 0,
  });
}

// Whether the viewer is following the newest bar (or has never scrolled).
// Slack of 1.5 bars so a viewport that sits a hair short of the last index
// -- as it does after a sub-bar drag, or with the label margin pushing the
// range's `to` past the data -- still counts as "at the edge".
function viewportAtRightEdge(chart: IChartApi, barCount: number): boolean {
  const current = chart.timeScale().getVisibleLogicalRange();
  return !current || current.to >= barCount - 1.5;
}

function hasAnyLevel(levels: PositionLevels | null): boolean {
  return levels != null && (levels.entry != null || levels.stop != null || levels.target != null);
}

/** Whether there's anything the Levels dropdown has actually checked --
 * indicators is already pre-filtered by the caller, and positionLevels'/
 * indicativeLevels' fields are individually nulled out when unchecked, so
 * this is the one place that needs to look at all three to decide if label
 * space is worth reserving. */
function hasAnyVisibleLevel(
  indicators: IndicatorResult[],
  positionLevels: PositionLevels | null,
  indicativeLevels: PositionLevels | null,
): boolean {
  // Oscillators draw no labels at the right edge (their overlay scale has
  // no axis), so they need no clearance -- counting them meant switching
  // RSI on slid every candle sideways.
  return (
    indicators.some((i) => i.kind !== "oscillator") || hasAnyLevel(positionLevels) || hasAnyLevel(indicativeLevels)
  );
}

// Show as many bars as fit at a readable spacing: fit everything when there's
// little data (capped at MAX_SPACING so a handful of bars doesn't stretch into
// oversized candles), or the most recent bars at MIN_SPACING when there's more
// data than the pane can show at once. Shared by the data effect and the
// resize handler so the two can't drift apart -- the pane's width is an input
// either way, so a resize has to recompute this just as a new bar does.
function visibleLogicalRange(width: number, barCount: number) {
  if (barCount <= 0 || width <= 0) return null;
  const spacing = Math.min(MAX_SPACING, Math.max(MIN_SPACING, width / barCount));
  const visibleCount = Math.min(barCount, Math.max(1, Math.ceil(width / spacing)));
  return { from: barCount - visibleCount, to: barCount - 1 };
}

/** One entry per currently-draggable Stop/Target line -- see
 * draggableLinesRef for how this list is kept current. */
type DraggableLine =
  | { line: IPriceLine; source: "position" | "indicative"; field: "stop" | "target" }
  | { line: IPriceLine; source: "order"; onDrag: (price: number) => Promise<boolean> };

// Pixel tolerance for "the cursor is on this line" -- generous enough to
// grab a thin line without pixel-perfect aim, tight enough not to swallow
// clicks meant for the chart just below or above it.
const DRAG_HIT_TOLERANCE_PX = 6;
// A fingertip covers far more than a mouse pointer.
const TOUCH_HIT_TOLERANCE_PX = 18;
// How far a finger moves before its direction decides between moving the
// line and panning the chart -- the library's own threshold for a pan.
const TOUCH_DECIDE_PX = 5;

/** Which draggable line, if any, sits under a given pane-local y coordinate
 * right now -- reads each line's *current* price via IPriceLine.options()
 * rather than a value cached at creation time, so this stays correct as a
 * line's price changes (including mid-drag, when the line being dragged is
 * itself moving). */
function draggableLineAt(
  y: number,
  priceSeries: ISeriesApi<"Candlestick"> | ISeriesApi<"Line">,
  lines: DraggableLine[],
  tolerance = DRAG_HIT_TOLERANCE_PX,
): DraggableLine | null {
  // The nearest, not the first: a finger can cover the stop and the target.
  let best: DraggableLine | null = null;
  let distance = tolerance;
  for (const entry of lines) {
    // A disposed line (its effect removed it a moment ago but hasn't
    // rebuilt draggableLinesRef yet) throws on .options() rather than
    // returning something -- skip it instead of breaking hit-testing, here
    // on every mousemove, for every other line in the list too.
    try {
      const lineY = priceSeries.priceToCoordinate(entry.line.options().price);
      if (lineY != null && Math.abs(lineY - y) <= distance) {
        best = entry;
        distance = Math.abs(lineY - y);
      }
    } catch {
      continue;
    }
  }
  return best;
}

// Chart instance is created once and mutated imperatively via the
// lightweight-charts API rather than re-rendered through React, since it
// owns its own canvas and re-creating it per tick would be far too slow for
// live data.
/** A nullable series as line points, with gaps kept as gaps.
 *
 * lightweight-charts joins consecutive *data* points with a straight line, so
 * dropping the nulls does not leave a hole -- it welds the two sides
 * together. On a session-anchored series that is badly wrong: VWAP is null
 * through premarket and restarts each morning, so filtering produced a
 * diagonal running from one session's closing VWAP straight up to the next
 * session's, drawn across the gap as though it were a price move. On IPST,
 * which went from $2 to $8 overnight, that diagonal was the most prominent
 * line on the chart and described nothing.
 *
 * A whitespace point (time, no value) reserves the slot and breaks the line.
 */
function toLinePoints<T>(
  items: T[],
  time: (item: T, index: number) => UTCTimestamp,
  value: (item: T, index: number) => number | null | undefined,
): (LineData | WhitespaceData)[] {
  return items.map((item, i) => {
    const v = value(item, i);
    return v == null ? { time: time(item, i) } : { time: time(item, i), value: v };
  });
}


/** The dash patterns an indicator may name, mapped to the library's enum.
 * Kept as names on the wire so an indicator file declares intent ("dotted")
 * rather than a number that only means something inside lightweight-charts. */
const DASH_PATTERNS: Record<string, LineStyle> = {
  solid: LineStyle.Solid,
  dotted: LineStyle.Dotted,
  dashed: LineStyle.Dashed,
  "large-dashed": LineStyle.LargeDashed,
  "sparse-dotted": LineStyle.SparseDotted,
};

/** Defaults per indicator kind, chosen to reproduce exactly what every
 * indicator looked like before STYLE existed -- so a file that declares
 * nothing renders unchanged. */
const DEFAULT_LEVEL_STYLE = { width: 1, dash: LineStyle.Dashed };
const DEFAULT_SERIES_STYLE = { width: 2, dash: LineStyle.Solid };
// An oscillator's reference lines (RSI's 30/70): the chart's own muted
// grey, so they read as scale rather than as another indicator.
const GUIDE_COLOR = "#8a8f99";
// Oscillators (RSI) overlay the bottom fifth of the price pane on a scale
// of their own, rather than getting a pane: a new pane takes its height out
// of the candles', so switching RSI on used to squeeze the whole chart.
// Here the candles' scale is never touched -- its margins already leave
// that fifth free -- and volume, which normally sits there, moves up into
// a half-height band just above it while an oscillator is showing. Half,
// because up there it overlaps the lowest candles, and a full fifth of
// volume bars buried them.
const OSCILLATOR_SCALE_ID = "oscillator";
const OSCILLATOR_MARGINS = { top: 0.82, bottom: 0.02 };
const VOLUME_MARGINS = { top: 0.8, bottom: 0 };
const VOLUME_MARGINS_ABOVE_OSCILLATOR = { top: 0.7, bottom: 0.2 };

function resolveStyle(style: IndicatorStyle | undefined, defaults: { width: number; dash: LineStyle }) {
  return {
    width: style?.width ?? defaults.width,
    // An unrecognised name falls back rather than throwing: a new pattern
    // added backend-side should degrade to the default line, not blank the
    // whole indicator.
    dash: (style?.dash && DASH_PATTERNS[style.dash]) ?? defaults.dash,
  };
}

const NO_DRAWINGS: Drawing[] = [];

export function CandleChart({
  bars,
  chartType,
  vwap,
  indicators,
  positionLevels,
  indicativeLevels,
  orderLevels,
  onMovePositionLevel,
  onMoveIndicativeLevel,
  cursorMode,
  palette,
  hollowCandles,
  dark,
  locale,
  autoScroll,
  focusTime,
  focusTrade,
  news = [],
  onNewsClick,
  onReleaseClick,
  shadeSessions = false,
  drawings = NO_DRAWINGS,
  drawTool = null,
  onAddDrawing,
  onRemoveDrawing,
  onDrawToolDone,
  crosshairSyncSymbol = null,
  strat = false,
  stratRthOnly = false,
  stratSettings = DEFAULT_STRAT_SETTINGS,
  marketStructure = false,
  structureSettings = DEFAULT_STRUCTURE_SETTINGS,
  noiseArea = null,
  releases,
  releasesPlaceable = false,
  releasesPast = false,
  rvol = false,
  rvolByTime = false,
  volumeProfile = DEFAULT_VOLUME_PROFILE,
  profileSourceBars,
  profileSessions = false,
  profileRthOnly = false,
}: CandleChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  // Hand-drawn lines: the primitive that paints them on the price series,
  // and what the click handlers (subscribed once, at mount) read.
  const drawingsPrimitiveRef = useRef<DrawingsPrimitive | null>(null);
  const drawingsRef = useRef<Drawing[]>(drawings);
  drawingsRef.current = drawings;
  const barTimesRef = useRef<number[]>([]);
  const drawToolRef = useRef<DrawTool | null>(drawTool);
  drawToolRef.current = drawTool;
  // A trend line's first point, between its two clicks.
  const pendingPointRef = useRef<DrawingPoint | null>(null);
  const selectedDrawingRef = useRef<string | null>(null);
  const onAddDrawingRef = useRef(onAddDrawing);
  onAddDrawingRef.current = onAddDrawing;
  const onRemoveDrawingRef = useRef(onRemoveDrawing);
  onRemoveDrawingRef.current = onRemoveDrawing;
  const onDrawToolDoneRef = useRef(onDrawToolDone);
  onDrawToolDoneRef.current = onDrawToolDone;
  // The bars of this render, always. barsRef (below) is only written at
  // the end of the data effect, which can return before it.
  const latestBarsRef = useRef(bars);
  latestBarsRef.current = bars;
  const stratPrimitiveRef = useRef<StratPrimitive | null>(null);
  const structurePrimitiveRef = useRef<StructurePrimitive | null>(null);
  const noisePrimitiveRef = useRef<NoiseAreaPrimitive | null>(null);
  const releaseLinesRef = useRef<ReleaseLinesPrimitive | null>(null);
  const profilePrimitiveRef = useRef<VolumeProfilePrimitive | null>(null);
  const crosshairSyncSymbolRef = useRef(crosshairSyncSymbol);
  crosshairSyncSymbolRef.current = crosshairSyncSymbol;
  const chartRef = useRef<IChartApi | null>(null);
  // Whichever series is currently drawing price. Held as one ref rather than
  // two because everything else on the chart -- the markers primitive, the
  // indicator price lines -- attaches to "the price series" and should not
  // care which shape it is.
  const priceSeriesRef = useRef<ISeriesApi<"Candlestick"> | ISeriesApi<"Line"> | null>(null);
  // Viewport captured just before a candle/line swap, for the data effect to
  // put back. Held in a ref rather than restored on the spot because the new
  // series has no data yet at that point.
  const pendingRangeRef = useRef<IRange<Time> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const vwapSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  // The premarket/after-hours background washes -- see sessionBands.ts.
  const sessionBandsRef = useRef<{ pre: ISeriesApi<"Histogram">; post: ISeriesApi<"Histogram"> } | null>(null);
  // Full-height columns on the candles a "band" marker indicator marks (the
  // macro releases): same overlay scale as the session washes, drawn over
  // them, under everything that carries a price.
  const eventBandsRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  // The palette/style/locale as of the last render, for effects that
  // create series without depending on them (the mount and chart-type
  // effects); the theme effect keeps them current.
  const paletteRef = useRef<ChartPalette>(palette);
  const hollowRef = useRef<boolean>(hollowCandles);
  const localeRef = useRef<string | undefined>(locale);
  // The time zone the axis is labelled in (Settings -> Display). Only its
  // change matters here: the formatters read the zone themselves.
  const [appSettings] = useSettings();
  const timeZone = appSettings.timeZone;
  const barsRef = useRef<Bar[]>(bars);
  const positionLinesRef = useRef<IPriceLine[]>([]);
  const orderLinesRef = useRef<IPriceLine[]>([]);
  const indicativeLinesRef = useRef<IPriceLine[]>([]);
  const indicatorSeriesRef = useRef<ISeriesApi<"Line">[]>([]);
  // The oscillator on show, for its readout: an overlay scale has no axis,
  // so the value is printed at the top of its strip instead (see the
  // crosshair effect below).
  const oscillatorRef = useRef<{
    title: string;
    color: string;
    series: ISeriesApi<"Line">;
    last: number | null;
  } | null>(null);
  const oscillatorReadoutRef = useRef<HTMLDivElement | null>(null);
  // RVOL per bar of the current render (null: RVOL off), and its readout
  // at the top of the volume columns -- written straight to the DOM like
  // the oscillator's.
  const rvolRef = useRef<(number | null)[] | null>(null);
  const rvolLabelsRef = useRef<RvolLabelsPrimitive | null>(null);
  const rvolReadoutRef = useRef<HTMLDivElement | null>(null);
  function showRvolReadout(index: number | null) {
    const el = rvolReadoutRef.current;
    if (!el) return;
    const ratios = rvolRef.current;
    if (!ratios || ratios.length === 0) {
      el.hidden = true;
      return;
    }
    const i = index != null && index >= 0 && index < ratios.length ? index : ratios.length - 1;
    el.hidden = false;
    el.style.top = `calc((100% - 28px) * ${oscillatorRef.current ? VOLUME_MARGINS_ABOVE_OSCILLATOR.top : VOLUME_MARGINS.top} + 2px)`;
    el.textContent = formatRvol(ratios[i]);
  }
  // Written straight to the DOM rather than through state: it follows the
  // crosshair, and a re-render per mouse move would rebuild the chart's
  // effects for a line of text. `hovered` is the crosshair's value; null
  // means the latest one.
  function showOscillatorReadout(hovered: number | null) {
    const el = oscillatorReadoutRef.current;
    if (!el) return;
    const osc = oscillatorRef.current;
    if (!osc) {
      el.hidden = true;
      return;
    }
    const v = hovered ?? osc.last;
    el.hidden = false;
    el.style.color = osc.color;
    el.textContent = v == null ? osc.title : `${osc.title}  ${v.toFixed(1)}`;
  }
  // The markers primitive, kept so the pick pin is updated in place rather
  // than layered again on every focus change.
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  // Read by the resize handler, which is subscribed once at mount and so
  // can't close over the current bars. A ref rather than a dep of the mount
  // effect, which would rebuild the whole chart on every tick.
  const barCountRef = useRef(0);
  // The resize handler is built once in the mount effect and can't close
  // over per-render props.
  const positionLevelsRef = useRef(positionLevels);
  positionLevelsRef.current = positionLevels;
  // Same reason as positionLevelsRef -- read by the resize handler.
  const hasLevelsRef = useRef(false);
  hasLevelsRef.current = hasAnyVisibleLevel(indicators, positionLevels, indicativeLevels);
  // The clearance last handed to applyLabelClearance. Applying it is a
  // scroll (see that function), so it must only happen when the value
  // changes or when the viewport is being (re)set anyway -- never as a
  // per-render or per-tick reassert. Someone who drags the newest bar
  // leftward to look at the empty space beside it is "at the right edge"
  // by every test, and a reassert there scrolls them straight back to the
  // default margin, on every tick. That was the remaining spring-back.
  const appliedClearanceRef = useRef<boolean | null>(null);
  // Set whenever an effect in the current commit asks the time scale for a
  // new viewport. setVisibleLogicalRange is deferred to the next frame while
  // getVisibleLogicalRange reads the current state -- so an effect that runs
  // later in the same commit and "preserves and restores" the range it
  // reads (the indicators effect) would queue the *old* range behind the
  // requested one and silently cancel it. The data effect clears this at
  // the top of each run; the indicators effect skips its restore while it is
  // set.
  const rangeRequestedRef = useRef(false);
  // Read via a ref inside the data effect so toggling it doesn't re-run
  // that effect's setData calls; the toggle has its own effect below.
  const autoScrollRef = useRef(autoScroll);
  autoScrollRef.current = autoScroll;

  /** Newest bar back at the right edge with the default label margin,
   * keeping the viewer's own zoom (the logical width of the current
   * view). What TradingView's "go to realtime" does, and what auto-scroll
   * does on every new candle. */
  function snapToNewestBar(chart: IChartApi, barCount: number) {
    if (barCount <= 0) return;
    const ts = chart.timeScale();
    // One scroll, zoom untouched. The earlier version rebuilt the viewport
    // from getVisibleLogicalRange() -- but a logical range does not round
    // trip through setVisibleLogicalRange exactly (the library derives the
    // bar spacing from `to - from + 1`, not from the width it reported),
    // and the margin was re-applied in a second step. Net effect: on every
    // new candle the bar spacing changed by a fraction of a pixel and the
    // chart drew one frame with the newest bar hard against the right edge
    // -- the "zooms in and out on some ticks" flicker. scrollToPosition
    // sets the right offset in bars for the current spacing and nothing
    // else, which is what "go to realtime" means.
    const clearance = hasLevelsRef.current ? LEVEL_LABEL_CLEARANCE_PX : 0;
    const barSpacing = ts.options().barSpacing || 1;
    rangeRequestedRef.current = true;
    ts.scrollToPosition(clearance / barSpacing, false);
    // Keeps the option in step for later range sets; same offset, so this
    // is not a second scroll.
    applyLabelClearance(chart, hasLevelsRef.current);
    appliedClearanceRef.current = hasLevelsRef.current;
  }
  // Applying a range can itself change the time scale's width (different
  // visible bars -> different price labels -> a wider/narrower price scale),
  // which fires subscribeSizeChange again. This swallows that echo.
  const applyingRangeRef = useRef(false);
  // Pending setTimeout id from the focus-scroll effect's reassert loop (see
  // that effect) -- cancelled and restarted on every run so a stale chain
  // from a previous focus (an old trade/pick, or the same one before bars
  // changed again) can't fire a late setVisibleLogicalRange for a viewport
  // that's no longer current.
  const reassertTimeoutRef = useRef<number | null>(null);
  function stopFocusReassert() {
    if (reassertTimeoutRef.current != null) {
      window.clearTimeout(reassertTimeoutRef.current);
      reassertTimeoutRef.current = null;
    }
    applyingRangeRef.current = false;
  }
  // The logical range the focus-scroll effect below last asked for, or null
  // when no focus is active. Read by the resize handler, which is built once
  // at mount and (like every other resize-handler ref here) can't close over
  // per-render props -- without this, a live tick's own layout reflow (the
  // price/order-ticket panel's numbers changing width, nudging the chart
  // container by a pixel) fires subscribeSizeChange, and the handler's
  // unconditional default-range computation stomped a focused pick/trade
  // right back to the unfocused right-anchored view, over and over as long
  // as the symbol kept ticking -- the flicker this ref exists to stop.
  const focusRangeRef = useRef<{ from: number; to: number } | null>(null);
  // Which focus the viewport was last scrolled to -- focus target plus the
  // identity of the bar set it was resolved against. The focus effect runs
  // on every bars change (its markers have to), but scrolling is only for a
  // *new* focus: re-scrolling on each change is what pinned a focused chart
  // to its window against every drag, once a minute before trade ticks
  // and several times a second after.
  const appliedFocusKeyRef = useRef<string | null>(null);
  // The container width the resize handler last acted on. The same
  // labels-resize-the-axis mechanism fires on the user's own horizontal
  // scroll (new visible bars -> new price labels -> the axis gains or loses
  // a few pixels), and without this check the handler read that as a pane
  // resize and stomped the scrolled-to viewport back to the default
  // right-anchored window -- the "zoom snaps while panning" bug. A real
  // pane resize changes the *container's* width; axis jitter does not.
  const lastContainerWidthRef = useRef(0);
  // First bar's time as of the last data effect run -- how an append (live
  // tick) is told apart from a replacement (symbol/timeframe change). See
  // the data effect for what each means for viewport ownership.
  const firstBarTimeRef = useRef<number | null>(null);
  // Bar time -> publish times of the stories pinned there. Written by the
  // markers effect, read by the click handler -- which is subscribed once
  // at mount and cannot close over per-render props, the same reason
  // barCountRef exists.
  const newsPinsRef = useRef<Map<number, number[]>>(new Map());
  const onNewsClickRef = useRef(onNewsClick);
  onNewsClickRef.current = onNewsClick;
  // Per candle, the moments of the releases marked on it.
  const releasePinsRef = useRef<Map<number, number[]>>(new Map());
  const onReleaseClickRef = useRef(onReleaseClick);
  onReleaseClickRef.current = onReleaseClick;
  // Read by the mousedown/mousemove/mouseup handlers below, which are
  // subscribed once in the mount effect and can't close over per-render
  // props -- same reason onNewsClickRef exists.
  const onMovePositionLevelRef = useRef(onMovePositionLevel);
  onMovePositionLevelRef.current = onMovePositionLevel;
  const onMoveIndicativeLevelRef = useRef(onMoveIndicativeLevel);
  onMoveIndicativeLevelRef.current = onMoveIndicativeLevel;
  // Which of the currently-drawn Stop/Target lines can be dragged, rebuilt
  // by the position-lines and indicative-lines effects below whenever they
  // rebuild their own lines -- each effect only touches its own `source`
  // entries here, since the two run independently of each other. Read by
  // the drag handlers to hit-test a mousedown/hover against every
  // draggable line's *current* on-screen position, not just the ones that
  // existed when the listener was attached.
  const draggableLinesRef = useRef<DraggableLine[]>([]);
  // The line currently being dragged, and the price it started at (to tell
  // a real drag apart from a click that never moved -- see the mouseup
  // handler). Null when nothing is being dragged.
  const draggingRef = useRef<(DraggableLine & { startPrice: number }) | null>(null);

  // Re-enables the chart's own pan/zoom after a drag -- see handleMouseDown
  // for why it's disabled at all. Always restores to the enabled shape
  // outright, rather than snapshotting whatever handleScroll/handleScale
  // were right before the drag and restoring *that*: this app never sets
  // them to anything else, so the snapshot was never protecting against a
  // real customization, and it made a stuck-disabled state self-
  // perpetuating -- if a drag anywhere ever ended without its restore
  // running (a mouseup lightweight-charts itself swallowed, a dev-tools
  // interruption, anything), the *next* drag would snapshot that already-
  // disabled state as "correct" and restore back to disabled again,
  // forever. Hardcoding the target means every drag heals it instead.
  function reenableChartInteraction() {
    chartRef.current?.applyOptions({ handleScroll: true, handleScale: true });
  }

  // Aborts an in-progress drag on `source`'s lines -- called by the
  // position-lines/indicative-lines effects just before they dispose and
  // recreate their own lines, so draggingRef is never left pointing at a
  // now-disposed IPriceLine. Left unguarded, an edit landing mid-drag (e.g.
  // typing a new Limit/Target price, whose async preview republishes
  // indicativeLevels a moment later and rebuilds every indicative line,
  // including whichever one is being dragged right then) leaves the next
  // mousemove calling .applyOptions() on a disposed line, which
  // lightweight-charts throws for -- on every remaining mousemove of the
  // drag, which is frequent enough to read as the chart freezing.
  function cancelActiveDrag(source: DraggableLine["source"]) {
    if (draggingRef.current?.source !== source) return;
    draggingRef.current = null;
    reenableChartInteraction();
    if (containerRef.current) delete containerRef.current.dataset.hover;
  }

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const { textColor, gridColor } = themeColors();

    const chart = createChart(container, {
      layout: { background: { color: "transparent" }, textColor },
      grid: {
        vertLines: { color: gridColor },
        horzLines: { color: gridColor },
      },
      // Bar spacing is computed and applied explicitly on every data change
      // (see below) instead of left to fitContent()/scrollToRealTime(),
      // which both have failure modes: fitContent() stretches a handful of
      // bars to fill the whole pane (huge candles), while a fixed spacing
      // always shows the same candle count regardless of how much history
      // is loaded (chart looks equally "empty" whether 150 or 3000 bars are
      // available). minBarSpacing still bounds how far a user can manually
      // zoom in.
      timeScale: {
        timeVisible: true,
        secondsVisible: false,
        minBarSpacing: 3,
        tickMarkFormatter,
        // Off: the library's own default here unconditionally snaps the
        // view to the newest bar on every live tick, wherever the viewer
        // currently is -- fighting both a focused pick/trade (whose whole
        // point is to stay put on a historical window while new bars keep
        // arriving elsewhere) and this file's own hand-rolled "follow only
        // if already at the right edge" logic a few lines down (the
        // atRightEdge check), which is the one actual mechanism meant to
        // own that decision.
        shiftVisibleRangeOnNewBar: false,
      },
      localization: { timeFormatter: crosshairTimeFormatter, locale: localeRef.current },
      autoSize: true,
    });

    // First series in, so every price-bearing series added later -- volume,
    // VWAP, the candles from their own effect -- draws over the washes.
    const sessionBands = {
      pre: chart.addSeries(HistogramSeries, sessionBandOptions(SESSION_FILLS.pre)),
      post: chart.addSeries(HistogramSeries, sessionBandOptions(SESSION_FILLS.post)),
    };
    // Zero margins on the bands' own overlay scale: with the fixed 0..1
    // range from their options, value 1 is the pane's top edge and the fill
    // reaches the bottom -- a full-height wash rather than a half-pane one.
    sessionBands.pre.priceScale().applyOptions({ scaleMargins: { top: 0, bottom: 0 } });
    // Per-bar colour, so one series serves every band indicator.
    const eventBands = chart.addSeries(HistogramSeries, sessionBandOptions("transparent"));

    // The price series itself is created by its own effect below, so
    // switching between candles and a line swaps one series instead of
    // tearing down the chart (which would lose the user's zoom on every
    // toggle).
    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceScaleId: "volume",
      priceFormat: { type: "volume" },
    });
    // Bottom fifth of the pane, as an overlay under the candles -- the
    // TradingView proportion. It was a quarter, with the candles stopping
    // at 70% of the height; together with the 3px bar spacing that made
    // intraday candles read as far flatter than the same bars elsewhere.
    chart.priceScale("volume").applyOptions({ scaleMargins: VOLUME_MARGINS });
    const rvolLabels = new RvolLabelsPrimitive();
    volumeSeries.attachPrimitive(rvolLabels);
    rvolLabelsRef.current = rvolLabels;

    // VWAP overlays the same right-hand price scale as the candles -- it
    // is the day-trading reference line, not a secondary measure.
    const vwapSeries = chart.addSeries(LineSeries, {
      color: VWAP_COLOR,
      lineWidth: 2,
      crosshairMarkerVisible: false,
      lastValueVisible: false,
    });

    chartRef.current = chart;
    volumeSeriesRef.current = volumeSeries;
    vwapSeriesRef.current = vwapSeries;
    sessionBandsRef.current = sessionBands;
    eventBandsRef.current = eventBands;

    // autoSize above already has lightweight-charts observing the container,
    // so hook its own size event rather than adding a second ResizeObserver
    // on the same element -- see .heatmap-container in styles.css for what a
    // redundant observer feeding back into a layout can cost. Without this,
    // resizing the pane keeps the old logical range and just stretches the
    // same bars past MAX_SPACING; a live tick would fix it eventually, but
    // outside market hours nothing re-runs the data effect at all.
    const handleSizeChange = () => {
      if (applyingRangeRef.current) return;
      const container = containerRef.current;
      if (!container) return;
      // Only a real pane resize -- splitter drag, window resize -- changes
      // the container's width. The time scale also reports size changes
      // when the price axis re-labels itself during a horizontal scroll;
      // acting on those reset the user's viewport mid-pan (see
      // lastContainerWidthRef above).
      const width = container.clientWidth || 1;
      if (width === lastContainerWidthRef.current) return;
      lastContainerWidthRef.current = width;
      // A focused pick/trade owns the viewport the same way it does in the
      // data effect above -- recompute its own window rather than the
      // default one, so a resize (real or reflow-triggered) can't undo it.
      const range = focusRangeRef.current ?? visibleLogicalRange(width, barCountRef.current);
      if (!range) return;
      applyingRangeRef.current = true;
      chart.timeScale().setVisibleLogicalRange(range);
      applyLabelClearance(chart, hasLevelsRef.current);
      appliedClearanceRef.current = hasLevelsRef.current;
      requestAnimationFrame(() => {
        applyingRangeRef.current = false;
      });
    };
    lastContainerWidthRef.current = container.clientWidth || 1;
    chart.timeScale().subscribeSizeChange(handleSizeChange);

    // A click on a bar carrying a 📰 pin surfaces its stories (the info
    // panel scrolls to and highlights them). Bar-level rather than
    // glyph-level on purpose: the markers plugin has no hit-testing of its
    // own, and the whole column is a far easier click target than an emoji.
    const handleClick = (param: { time?: Time; point?: { x: number; y: number } }) => {
      // With a drawing tool in hand the click places a line (see the
      // drawing effect below), it does not open the news under it.
      if (drawToolRef.current) return;
      const ahead = param.point ? (releaseLinesRef.current?.releaseAt(param.point.x, param.point.y) ?? null) : null;
      if (ahead !== null) {
        onReleaseClickRef.current?.([ahead]);
        return;
      }
      if (param.time == null) return;
      const released = releasePinsRef.current.get(param.time as number) ?? [];
      const hit = newsPinsRef.current.get(param.time as number) ?? [];
      if (released.length > 0 || hit.length > 0) onReleaseClickRef.current?.(released);
      if (hit.length > 0) onNewsClickRef.current?.(hit);
    };
    chart.subscribeClick(handleClick);

    // Dragging a Stop/Target line. lightweight-charts has no price-line drag
    // API, so this is native mouse events on the container, hit-testing
    // against draggableLinesRef (kept current by the position-lines and
    // indicative-lines effects further down).
    const dragTo = (y: number) => {
      const priceSeries = priceSeriesRef.current;
      const dragging = draggingRef.current;
      if (!priceSeries || !dragging) return;
      const price = priceSeries.coordinateToPrice(y);
      // `!= null` alone isn't enough: NaN is neither null nor undefined,
      // so a NaN result -- coordinateToPrice can return one while the
      // price scale is mid-recompute, which is exactly what's happening
      // right as indicativeLevels/positionLevels changes and the
      // line-drawing effects tear down and rebuild every line -- would
      // otherwise sail through and get handed to a real chart price line.
      // A price line pinned to NaN (or a wild, non-positive value from an
      // out-of-bounds coordinate) can send the library's own axis/scale
      // math into a pathological loop with nothing to throw or catch,
      // which reads as the chart hanging with no console error at all.
      if (price != null && Number.isFinite(price) && price > 0) {
        try {
          dragging.line.applyOptions({ price });
        } catch {
          // The line was disposed out from under this drag -- cancelActiveDrag
          // is meant to catch that before it happens (see its own comment),
          // this is only a backstop against a case it doesn't. Ending the
          // drag cleanly beats leaving every remaining mousemove throwing.
          cancelActiveDrag(dragging.source);
        }
      }
    };

    // Whether a click here would open something -- the same places
    // handleClick answers to, the axes excluded.
    const opensOnClick = (x: number, y: number): boolean => {
      const timeScale = chart.timeScale();
      if (x > timeScale.width() || y > container.clientHeight - timeScale.height()) return false;
      if ((releaseLinesRef.current?.releaseAt(x, y) ?? null) !== null) return true;
      const time = timeScale.coordinateToTime(x) as number | null;
      if (time === null) return false;
      return (
        (releasePinsRef.current.get(time)?.length ?? 0) > 0 || (newsPinsRef.current.get(time)?.length ?? 0) > 0
      );
    };

    const handleMouseMove = (event: MouseEvent) => {
      const priceSeries = priceSeriesRef.current;
      if (!priceSeries) return;
      const rect = container.getBoundingClientRect();
      const y = event.clientY - rect.top;

      if (draggingRef.current) {
        dragTo(y);
        return;
      }

      // Not dragging: just update the cursor affordance for whatever's
      // under the pointer. An attribute the stylesheet reads, not an inline
      // cursor: the cursor-${cursorMode} class styles the canvases
      // themselves, so a cursor set on their container never showed.
      if (drawToolRef.current) delete container.dataset.hover;
      else if (draggableLineAt(y, priceSeries, draggableLinesRef.current)) container.dataset.hover = "drag";
      else if (opensOnClick(event.clientX - rect.left, y)) container.dataset.hover = "click";
      else delete container.dataset.hover;
    };

    const handleMouseDown = (event: MouseEvent) => {
      const priceSeries = priceSeriesRef.current;
      if (!priceSeries) return;
      const rect = container.getBoundingClientRect();
      const y = event.clientY - rect.top;
      const hit = draggableLineAt(y, priceSeries, draggableLinesRef.current);
      if (!hit) return;
      // Keeps this from also being read as the start of a chart pan, and
      // the eventual mouseup from being read as a click on whatever bar it
      // lands over (which would wrongly open a news pin under the cursor).
      event.stopPropagation();
      // The chart's own pan/zoom has no per-gesture opt-out, only a
      // whole-chart on/off -- switched off for exactly the duration of the
      // drag and restored in handleMouseUp, so a fast drag doesn't also pan
      // the chart underneath the line.
      chart.applyOptions({ handleScroll: false, handleScale: false });
      draggingRef.current = { ...hit, startPrice: hit.line.options().price };
    };

    // On window, not the container: releasing past the chart's edge (an
    // overshot drag) must still end it, or it would stay "stuck" dragging
    // until the next mousedown inside the chart.
    const handleMouseUp = () => {
      const dragging = draggingRef.current;
      draggingRef.current = null;
      reenableChartInteraction();
      if (!dragging) return;
      try {
        // A click that never actually moved the line commits nothing.
        const price = dragging.line.options().price;
        if (price === dragging.startPrice) return;
        // A refused move goes back to where the order really is, instead of
        // staying drawn where it is not.
        const settle = (moved: Promise<boolean> | undefined) =>
          void moved?.then((ok) => {
            if (ok) return;
            try {
              dragging.line.applyOptions({ price: dragging.startPrice });
            } catch {
              // Rebuilt from the current levels in the meantime.
            }
          });
        if (dragging.source === "position") {
          settle(onMovePositionLevelRef.current?.(dragging.field, price));
        } else if (dragging.source === "order") {
          settle(dragging.onDrag(price));
        } else {
          onMoveIndicativeLevelRef.current?.(dragging.field, price);
        }
      } catch {
        // The line was disposed out from under this drag -- see the
        // identical catch in handleMouseMove. Nothing to commit from a line
        // that no longer exists.
      }
    };

    container.addEventListener("mousemove", handleMouseMove);
    container.addEventListener("mousedown", handleMouseDown);
    // Capture phase: a mouseup that lightweight-charts' own internal
    // handling (or anything else between the event target and window)
    // stops propagation on must still reach this, or the drag it ended
    // never gets its pan/zoom re-enabled -- see reenableChartInteraction.
    window.addEventListener("mouseup", handleMouseUp, true);

    // The same with a finger. Touching a line only marks it: the first few
    // pixels decide, up or down moves the line, sideways stays a pan of the
    // chart. These run before the library's own touchmove handler (it sits
    // on the document), so switching its scrolling off here is in time.
    // `offset`: from the finger to the line, kept so the line does not jump.
    let touched: { line: DraggableLine; x: number; y: number; offset: number; moving: boolean } | null = null;
    const revertTouchDrag = () => {
      touched = null;
      const dragging = draggingRef.current;
      if (!dragging) return;
      draggingRef.current = null;
      reenableChartInteraction();
      try {
        dragging.line.applyOptions({ price: dragging.startPrice });
      } catch {
        // Rebuilt from the current levels in the meantime.
      }
    };
    const handleTouchStart = (event: TouchEvent) => {
      // A second finger is a pinch, not a move of the line.
      if (event.touches.length !== 1) return revertTouchDrag();
      const priceSeries = priceSeriesRef.current;
      if (!priceSeries) return;
      const { clientX: x, clientY } = event.touches[0];
      const y = clientY - container.getBoundingClientRect().top;
      const line = draggableLineAt(y, priceSeries, draggableLinesRef.current, TOUCH_HIT_TOLERANCE_PX);
      if (!line) {
        touched = null;
        return;
      }
      const lineY = priceSeries.priceToCoordinate(line.line.options().price) ?? y;
      touched = { line, x, y: clientY, offset: lineY - y, moving: false };
    };
    const handleTouchMove = (event: TouchEvent) => {
      if (!touched || event.touches.length !== 1) return;
      const { clientX, clientY } = event.touches[0];
      if (touched.moving && !draggingRef.current) {
        // Cancelled under the finger (cancelActiveDrag): not taken up again.
        touched = null;
        return;
      }
      if (!touched.moving) {
        const [dx, dy] = [Math.abs(clientX - touched.x), Math.abs(clientY - touched.y)];
        if (dx + dy >= TOUCH_DECIDE_PX) {
          if (dx > dy) {
            touched = null;
            return;
          }
          try {
            draggingRef.current = { ...touched.line, startPrice: touched.line.line.options().price };
            touched.moving = true;
          } catch {
            // Rebuilt since it was touched.
            touched = null;
            return;
          }
          chart.applyOptions({ handleScroll: false, handleScale: false });
        }
      }
      // Safari scrolls the page unless the first move is already claimed.
      if (event.cancelable) event.preventDefault();
      if (touched.moving) dragTo(clientY - container.getBoundingClientRect().top + touched.offset);
    };
    const handleTouchEnd = () => {
      if (!touched) return;
      touched = null;
      handleMouseUp();
    };
    container.addEventListener("touchstart", handleTouchStart, { passive: true });
    container.addEventListener("touchmove", handleTouchMove, { passive: false });
    container.addEventListener("touchend", handleTouchEnd);
    container.addEventListener("touchcancel", revertTouchDrag);

    return () => {
      // Before remove(), which disposes the time scale -- reaching for
      // timeScale() afterwards throws.
      chart.unsubscribeClick(handleClick);
      chart.timeScale().unsubscribeSizeChange(handleSizeChange);
      container.removeEventListener("mousemove", handleMouseMove);
      container.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("mouseup", handleMouseUp, true);
      container.removeEventListener("touchstart", handleTouchStart);
      container.removeEventListener("touchmove", handleTouchMove);
      container.removeEventListener("touchend", handleTouchEnd);
      container.removeEventListener("touchcancel", revertTouchDrag);
      chart.remove();
      chartRef.current = null;
      priceSeriesRef.current = null;
      volumeSeriesRef.current = null;
      rvolLabelsRef.current = null;
      // Belonged to the series just disposed -- left set, the focus effect
      // would call setMarkers on a dead primitive after a remount.
      markersRef.current = null;
      vwapSeriesRef.current = null;
      // Disposed by chart.remove() along with every other series.
      sessionBandsRef.current = null;
      eventBandsRef.current = null;
      // chart.remove() above already disposed every series/price-line that
      // was attached to it, including whatever the indicators effect added
      // -- without this, those refs would still point at now-disposed
      // objects, and the indicators effect's next run (against a new chart,
      // e.g. after a StrictMode dev remount) would call removeSeries on a
      // series that was never added to it, which lightweight-charts throws
      // on ("Value is undefined" from its internal ensureDefined check).
      priceLinesRef.current = [];
      positionLinesRef.current = [];
      indicativeLinesRef.current = [];
      indicatorSeriesRef.current = [];
      oscillatorRef.current = null;
      draggableLinesRef.current = [];
      draggingRef.current = null;
    };
  }, []);

  // Creating the price series separately from the chart is what makes the
  // candle/line toggle cheap: only this series is torn down and rebuilt, so
  // the chart, its volume pane and the user's zoom all survive the switch.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    const series =
      chartType === "line"
        ? chart.addSeries(LineSeries, {
            // The palette's foreground rather than a colour of its own: a
            // close-only line is the price itself, not one more overlay
            // competing with VWAP and the level lines.
            color: themeColors().lineColor,
            lineWidth: 2,
            lastValueVisible: true,
          })
        : chart.addSeries(CandlestickSeries, candleOptions(paletteRef.current, hollowRef.current));
    // Leaves the bottom fifth to the volume histogram (see the volume
    // scale's own margins above). minimumWidth pins the axis: the library
    // sizes it to its widest label, and the last-price label changes width
    // with every tick ("769.11" is narrower than "769.88" in a proportional
    // font), so without it the pane grew and shrank by a few pixels per
    // print. The right offset is kept in bars, so that showed as the left
    // edge revealing and hiding a bar and the autoscale re-fitting to it --
    // the "zooms in and out on some ticks" flicker.
    series.priceScale().applyOptions({
      scaleMargins: { top: 0.05, bottom: 0.2 },
      minimumWidth: PRICE_AXIS_MIN_WIDTH,
    });
    priceSeriesRef.current = series;

    return () => {
      // Guarded on the chart still being live: on unmount the mount effect's
      // chart.remove() has already disposed every series, and removeSeries on
      // a disposed chart throws.
      const liveChart = chartRef.current;
      if (liveChart) {
        // Before the series goes. Without this the toggle snaps back to the
        // default right-anchored window, throwing away whatever the user had
        // scrolled to -- which makes comparing the two renderings of the same
        // stretch of chart impossible.
        pendingRangeRef.current = liveChart.timeScale().getVisibleRange();
      }
      if (liveChart && priceSeriesRef.current) {
        liveChart.removeSeries(priceSeriesRef.current);
      }
      priceSeriesRef.current = null;
      // Both belonged to the series just removed. Left set, the effects that
      // own them would act on a dead object after the swap.
      markersRef.current = null;
      priceLinesRef.current = [];
      positionLinesRef.current = [];
      indicativeLinesRef.current = [];
      draggableLinesRef.current = [];
      draggingRef.current = null;
    };
  }, [chartType]);

  // The hand-drawn lines ride on the price series, so they are re-attached
  // whenever the candle/line toggle swaps it (declared after that effect,
  // so the new series exists by the time this runs).
  useEffect(() => {
    const series = priceSeriesRef.current;
    if (!series) return;
    const primitive = new DrawingsPrimitive();
    series.attachPrimitive(primitive);
    primitive.setData(drawingsRef.current, barTimesRef.current);
    primitive.setSelected(selectedDrawingRef.current);
    drawingsPrimitiveRef.current = primitive;
    return () => {
      drawingsPrimitiveRef.current = null;
      try {
        series.detachPrimitive(primitive);
      } catch {
        // The series (or the whole chart) is already gone: the toggle's or
        // the unmount's cleanup ran first and took the primitive with it.
      }
    };
  }, [chartType]);

  // The volume profile rides on the price series too, under the candles.
  useEffect(() => {
    const series = priceSeriesRef.current;
    if (!series) return;
    const primitive = new VolumeProfilePrimitive();
    series.attachPrimitive(primitive);
    profilePrimitiveRef.current = primitive;
    return () => {
      profilePrimitiveRef.current = null;
      try {
        series.detachPrimitive(primitive);
      } catch {
        // Already gone with the series or the chart.
      }
    };
  }, [chartType]);

  // Fed apart from the data effect: the profile draws over the candles'
  // times and prices but sets no series data, so it need not re-set them.
  useEffect(() => {
    const primitive = profilePrimitiveRef.current;
    if (!primitive) return;
    if (!volumeProfile.on || bars.length === 0) {
      primitive.setData(null);
      return;
    }
    const keep = (t: number) => !profileRthOnly || sessionKind(t) === "regular";
    const chartTimes = bars.map((b) => toUnixSeconds(b.t) as number);
    const source = (profileSourceBars ?? bars)
      .map((b) => ({ t: toUnixSeconds(b.t) as number, h: b.h, l: b.l, v: b.v }))
      .filter((b) => keep(b.t));
    primitive.setData({
      chartTimes,
      chartIncluded: chartTimes.map(keep),
      source,
      sessionCapable: profileSessions,
      settings: volumeProfile,
    });
  }, [bars, profileSourceBars, volumeProfile, profileSessions, profileRthOnly, chartType]);

  // The Strat labels ride on the price series like the drawings, and are
  // re-attached with it.
  useEffect(() => {
    const series = priceSeriesRef.current;
    if (!series) return;
    const primitive = new StratPrimitive();
    series.attachPrimitive(primitive);
    stratPrimitiveRef.current = primitive;
    return () => {
      stratPrimitiveRef.current = null;
      try {
        series.detachPrimitive(primitive);
      } catch {
        // Already gone with the series or the chart.
      }
    };
  }, [chartType]);

  useEffect(() => {
    const series = priceSeriesRef.current;
    if (!series) return;
    const primitive = new StructurePrimitive();
    series.attachPrimitive(primitive);
    structurePrimitiveRef.current = primitive;
    return () => {
      structurePrimitiveRef.current = null;
      try {
        series.detachPrimitive(primitive);
      } catch {
        // Already gone with the series or the chart.
      }
    };
  }, [chartType]);

  // Drawn beside the candles rather than in them, so it needs no part in
  // the data effect below. Prices only: it reads on the line chart too.
  useEffect(() => {
    structurePrimitiveRef.current?.setData(
      marketStructure
        ? structureOver(
            bars,
            // Intraday, the overnight session never counts (20:00-04:00).
            stratRthOnly
              ? (i) => {
                  const kind = sessionKind(toUnixSeconds(bars[i].t));
                  return structureSettings.extendedHours ? kind !== "night" : kind === "regular";
                }
              : undefined,
            structureSettings.swingLength,
          )
        : null,
      structureSettings,
      dark,
    );
  }, [bars, marketStructure, structureSettings, stratRthOnly, chartType, dark]);

  useEffect(() => {
    const series = priceSeriesRef.current;
    if (!series) return;
    const primitive = new NoiseAreaPrimitive();
    series.attachPrimitive(primitive);
    noisePrimitiveRef.current = primitive;
    return () => {
      noisePrimitiveRef.current = null;
      try {
        series.detachPrimitive(primitive);
      } catch {
        // Already gone with the series or the chart.
      }
    };
  }, [chartType]);

  useEffect(() => {
    noisePrimitiveRef.current?.setData(
      noiseArea,
      noiseArea ? bars.map((b) => toUnixSeconds(b.t)) : [],
      bars[bars.length - 1]?.c ?? 0,
      dark,
    );
  }, [bars, noiseArea, chartType, dark]);

  useEffect(() => {
    const series = priceSeriesRef.current;
    if (!series) return;
    const primitive = new ReleaseLinesPrimitive();
    series.attachPrimitive(primitive);
    releaseLinesRef.current = primitive;
    return () => {
      releaseLinesRef.current = null;
      try {
        series.detachPrimitive(primitive);
      } catch {
        // Already gone with the series or the chart.
      }
    };
  }, [chartType]);

  useEffect(() => {
    releaseLinesRef.current?.setData(
      releases && releases.length > 0
        ? { slots: releases, times: bars.map((b) => toUnixSeconds(b.t)), placeable: releasesPlaceable, past: releasesPast, dark }
        : null,
    );
  }, [bars, releases, releasesPlaceable, releasesPast, chartType, dark]);

  // Switching the Strat on or off goes through the data effect below, the
  // same path as a live tick: every series set again, the price series
  // first. Setting the price series alone on the toggle blanked the chart
  // the first time after a load -- lightweight-charts 5.2 had the time
  // points mapped to the price series only, so replacing its data dropped
  // every point and left the time scale empty until the volume and VWAP
  // series put theirs back.

  useEffect(() => {
    barTimesRef.current = bars.map((b) => toUnixSeconds(b.t));
    drawingsPrimitiveRef.current?.setData(drawings, barTimesRef.current);
  }, [drawings, bars]);

  // Putting a tool down (or switching tools) drops a half-drawn trend line.
  useEffect(() => {
    if (drawTool === "trend") return;
    pendingPointRef.current = null;
    drawingsPrimitiveRef.current?.setPreview(null);
  }, [drawTool]);

  // Placing, selecting and deleting hand-drawn lines. Subscribed once, like
  // the other chart handlers; everything per-render is read through refs.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    // The time and price under a pane position. The time comes from the
    // logical (bar-index) coordinate, so a click in the empty space right of
    // the newest candle still lands at a definite moment.
    const pointAt = (point: { x: number; y: number } | undefined): DrawingPoint | null => {
      const series = priceSeriesRef.current;
      if (!series || !point) return null;
      const price = series.coordinateToPrice(point.y);
      const logical = chart.timeScale().coordinateToLogical(point.x);
      if (price == null || !Number.isFinite(price) || logical == null) return null;
      const time = logicalToTime(barTimesRef.current, logical);
      return time == null ? null : { time: Math.round(time), price };
    };

    const select = (id: string | null) => {
      selectedDrawingRef.current = id;
      drawingsPrimitiveRef.current?.setSelected(id);
    };

    const handleDrawClick = (point: { x: number; y: number }) => {
      const tool = drawToolRef.current;
      const primitive = drawingsPrimitiveRef.current;
      if (tool === "hline") {
        const p = pointAt(point);
        if (p) onAddDrawingRef.current?.({ kind: "hline", price: p.price });
        onDrawToolDoneRef.current?.();
        return;
      }
      if (tool === "trend") {
        const p = pointAt(point);
        if (!p) return;
        const first = pendingPointRef.current;
        if (!first) {
          pendingPointRef.current = p;
          primitive?.setPreview({ a: p, b: p });
          return;
        }
        pendingPointRef.current = null;
        primitive?.setPreview(null);
        if (first.time !== p.time || first.price !== p.price) {
          onAddDrawingRef.current?.({ kind: "trend", a: first, b: p });
        }
        onDrawToolDoneRef.current?.();
        return;
      }
      select(primitive ? primitive.drawingAt(point.x, point.y) : null);
    };

    // Native clicks rather than chart.subscribeClick: the library swallows a
    // second click that follows the first within its double-click window
    // but lands elsewhere -- neither click nor double click is reported --
    // which is exactly a trend line's second point placed briskly. A press
    // that moved is a pan, not a click, and the price axis is not the pane.
    let downAt: { x: number; y: number } | null = null;
    const handleDrawMouseDown = (event: MouseEvent) => {
      downAt = event.button === 0 ? { x: event.clientX, y: event.clientY } : null;
    };
    const handleDrawNativeClick = (event: MouseEvent) => {
      const start = downAt;
      downAt = null;
      if (!start || Math.abs(event.clientX - start.x) + Math.abs(event.clientY - start.y) > 4) return;
      const container = containerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      if (x < 0 || x > chart.timeScale().width() || y < 0 || y > chart.paneSize(0).height) return;
      handleDrawClick({ x, y });
    };

    const handleDrawMove = (param: MouseEventParams<Time>) => {
      const first = pendingPointRef.current;
      if (!first || drawToolRef.current !== "trend") return;
      const p = pointAt(param.point);
      if (p) drawingsPrimitiveRef.current?.setPreview({ a: first, b: p });
    };

    const handleKey = (event: KeyboardEvent) => {
      const el = event.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
      if (event.key === "Escape") {
        if (pendingPointRef.current || drawToolRef.current) {
          pendingPointRef.current = null;
          drawingsPrimitiveRef.current?.setPreview(null);
          onDrawToolDoneRef.current?.();
        }
        if (selectedDrawingRef.current) select(null);
        return;
      }
      if ((event.key === "Delete" || event.key === "Backspace") && selectedDrawingRef.current) {
        event.preventDefault();
        onRemoveDrawingRef.current?.(selectedDrawingRef.current);
        select(null);
      }
    };

    const container = containerRef.current;
    container?.addEventListener("mousedown", handleDrawMouseDown, true);
    container?.addEventListener("click", handleDrawNativeClick);
    chart.subscribeCrosshairMove(handleDrawMove);
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("keydown", handleKey);
      container?.removeEventListener("mousedown", handleDrawMouseDown, true);
      container?.removeEventListener("click", handleDrawNativeClick);
      // The chart may already be removed (the mount effect's cleanup runs
      // first on unmount), and its api throws once it is.
      try {
        chart.unsubscribeCrosshairMove(handleDrawMove);
      } catch {
        // Gone with the chart.
      }
    };
  }, []);

  useEffect(() => {
    const priceSeries = priceSeriesRef.current;
    const volumeSeries = volumeSeriesRef.current;
    const vwapSeries = vwapSeriesRef.current;
    if (!priceSeries || !volumeSeries || !vwapSeries) return;

    // Narrowed rather than unioned: setData is the one method whose argument
    // genuinely differs between the two series shapes.
    if (chartType === "line") {
      (priceSeries as ISeriesApi<"Line">).setData(bars.map(barToClose));
    } else {
      (priceSeries as ISeriesApi<"Candlestick">).setData(
        candlesFor(bars, strat, stratRthOnly, hollowRef.current, stratSettings),
      );
    }
    feedStratLabels(stratPrimitiveRef.current, bars, strat && chartType !== "line", stratRthOnly, stratSettings);
    rvolRef.current = rvol ? rvolFor(bars, rvolByTime) : null;
    volumeSeries.setData(volumesFor(bars, paletteRef.current, rvolRef.current));
    feedRvolLabels(rvolLabelsRef.current, bars, rvolRef.current, paletteRef.current);
    showRvolReadout(null);

    vwapSeries.setData(
      toLinePoints(
        bars,
        (bar) => toUnixSeconds(bar.t),
        (_bar, i) => vwap[i],
      ),
    );

    // An empty list on daily+ charts draws nothing rather than tinting bars
    // that each span whole sessions.
    const bandTimes = shadeSessions ? bars.map((bar) => toUnixSeconds(bar.t)) : [];
    sessionBandsRef.current?.pre.setData(sessionBandData(bandTimes, "pre"));
    sessionBandsRef.current?.post.setData(sessionBandData(bandTimes, "post"));

    const previousBarCount = barCountRef.current;
    barCountRef.current = bars.length;
    // Anything requested by an earlier run has long been applied (commits
    // are frames apart); only a request made in *this* run should make the
    // indicators effect stand back.
    rangeRequestedRef.current = false;

    // Appended-to or replaced? A live tick appends (or updates the last
    // bar) and leaves the first bar alone; a symbol or timeframe change
    // replaces the whole array, and a logical index then means something
    // new. The distinction decides who owns the viewport below.
    const firstBarTime = bars[0] ? toUnixSeconds(bars[0].t) : null;
    const dataReplaced = firstBarTime !== firstBarTimeRef.current;
    firstBarTimeRef.current = firstBarTime;

    const pendingRange = pendingRangeRef.current;
    pendingRangeRef.current = null;

    // A focused pick owns the viewport: re-applying the default
    // right-anchored range here would immediately scroll away from the bar
    // the user just clicked, on this render and again on every live tick.
    if (focusTime != null) return;

    if (pendingRange) {
      // Same stretch of chart, drawn the other way.
      const chart = chartRef.current;
      if (chart) {
        rangeRequestedRef.current = true;
        chart.timeScale().setVisibleRange(pendingRange);
        applyLabelClearance(chart, hasLevelsRef.current);
        appliedClearanceRef.current = hasLevelsRef.current;
      }
      return;
    }

    // On a pure append, someone scrolled back keeps their viewport: the
    // existing bars keep their logical indices, so doing nothing is what
    // holds the view still -- while re-applying the default range here
    // yanked them back to the right edge on every live tick, the same
    // stomp the resize handler had. Following the newest bar is only for
    // viewers already at (or near) the right edge.
    if (!dataReplaced && previousBarCount > 0) {
      const liveChart = chartRef.current;
      const current = liveChart?.timeScale().getVisibleLogicalRange();
      const atRightEdge = !liveChart || viewportAtRightEdge(liveChart, previousBarCount);
      const newBars = bars.length - previousBarCount;
      // Auto-scroll: a new candle brings the viewport back to the newest
      // bar no matter where the viewer dragged it -- the one deliberate
      // "spring back", and only on a new bar, never on a tick that merely
      // reshapes the forming one (that would be several times a second).
      if (newBars > 0 && autoScrollRef.current && liveChart) {
        snapToNewestBar(liveChart, bars.length);
        return;
      }
      if (!atRightEdge) return;

      // At the edge with new bars to follow: slide the *current* window
      // forward by exactly how many bars just arrived, rather than falling
      // through to the "fit everything to the pane" recompute below. That
      // recompute picks its own spacing from the total bar count, which
      // drifts as the session goes on and rarely matches whatever zoom the
      // viewer actually has -- so scrolling right, close enough to the edge
      // to count as "following," could still land somewhere else entirely
      // the moment the next tick's effect run reasserted it. A translation
      // keeps the viewer's own zoom and just advances it, which is what
      // "still following" should look like.
      // Same bar count, new shape: a trade tick reshaping the forming
      // candle, a 1-minute bar folded into a 5-minute bucket that already
      // existed, or a chart-type/session-shading toggle. The bars' indices
      // are what they were, so the viewport stays what it was -- falling
      // through to the default-range recompute below would reset the
      // viewer's zoom, and with trade ticks that would be several times a
      // second.
      if (newBars === 0) return;
      // A pure translation keeps whatever right-hand margin the viewer
      // has -- the default clearance, or the empty space they dragged into
      // -- so no clearance reassert here: that would put the newest bar
      // back at exactly the default margin on every new bar.
      if (current && newBars > 0) {
        const chart = chartRef.current;
        if (chart) {
          rangeRequestedRef.current = true;
          chart.timeScale().setVisibleLogicalRange({ from: current.from + newBars, to: current.to + newBars });
        }
        return;
      }
    }

    const container = containerRef.current;
    if (container) {
      const range = visibleLogicalRange(container.clientWidth || 1, bars.length);
      const chart = chartRef.current;
      if (range && chart) {
        rangeRequestedRef.current = true;
        chart.timeScale().setVisibleLogicalRange(range);
        applyLabelClearance(chart, hasLevelsRef.current);
        appliedClearanceRef.current = hasLevelsRef.current;
      }
    }
    // Deliberately NOT dependent on `indicators`: that array gets a fresh
    // identity on every ChartWidget render (it's filtered inline there), so
    // depending on it here would re-run this effect -- and its unconditional
    // setData() calls above -- on renders that carry no new bars at all,
    // fighting the atRightEdge check below and stomping a scrolled-back
    // viewport the same way a live tick could before that check existed.
    // hasLevelsRef (read via applyLabelClearance above) stays current every
    // render regardless. positionLevels is a dependency because it's already
    // stable (memoized upstream on primitives) and the margin has to be
    // re-asserted when it changes for real. chartType is one because the
    // swap above leaves a brand-new, empty series behind -- without it,
    // toggling would blank the price until the next tick.
    barsRef.current = bars;
    barsRef.current = bars;
  }, [bars, vwap, focusTime, positionLevels, chartType, shadeSessions, strat, stratRthOnly, stratSettings, rvol, rvolByTime]);

  // Scroll a clicked backtest pick into view and pin it with an arrow. Runs
  // after the data effect above, so the bars it needs are already on the
  // series.
  useEffect(() => {
    const chart = chartRef.current;
    const priceSeries = priceSeriesRef.current;
    if (!chart || !priceSeries) return;

    // Created once and reused, because createSeriesMarkers stacks a fresh
    // primitive layer on the series every call -- so calling it per focus
    // change would pile up layers instead of replacing the marker. The
    // series swap clears this ref, so a toggle re-attaches it to the new
    // series rather than to the disposed one.
    if (!markersRef.current) {
      markersRef.current = createSeriesMarkers(priceSeries, []);
    }
    // One call owns the whole set, so the backtest pick and any "marker"-kind
    // indicator have to be assembled together here rather than each calling
    // setMarkers and wiping the other out.
    //
    // Markers are what a *moment* needs. A price line answers "at what
    // price" and spans the chart; an entry also has to answer "at which bar",
    // and a horizontal line through the entry price cannot say that -- it
    // crosses the chart at every time the price was ever touched.
    const markers: SeriesMarker<Time>[] = [];

    const markerTime = focusTime == null ? null : nearestBarTime(bars, focusTime);
    if (markerTime != null) {
      if (focusTrade) {
        // Entry reuses the same blue positionLevels already uses for a real
        // position's entry line -- same meaning, "this is where it started".
        markers.push({
          time: markerTime,
          position: "belowBar",
          color: POSITION_ENTRY_COLOR,
          shape: "arrowUp",
          text: "Entry",
        });
        const exitTime = nearestBarTime(bars, focusTrade.exitTime);
        if (exitTime != null) {
          markers.push({
            time: exitTime,
            position: "aboveBar",
            color: focusTrade.won ? positionTargetColor() : positionStopColor(),
            shape: "arrowDown",
            text: "Exit",
          });
        }
      } else {
        markers.push({
          time: markerTime,
          position: "aboveBar",
          color: PICK_MARKER_COLOR,
          shape: "arrowDown",
          text: "Pick",
        });
      }
    }

    // indicators is already filtered down to whatever the Levels dropdown
    // has checked, so no separate on/off gate is needed here.
    //
    // Each lands on the candle containing its moment: an indicator's time is
    // when something happened, and on a 15m or daily chart that is rarely a
    // candle's own start -- unsnapped, the library has no bar to hang it on.
    const bandColors = new Map<number, string>();
    const releasePins = new Map<number, number[]>();
    indicators.forEach((indicator) => {
      if (indicator.kind !== "marker") return;
      Object.entries(indicator.series).forEach(([subName, value]) => {
        if (!isMarkerSeries(value)) return;
        const color = indicator.colors[subName] ?? "#898781";
        value.forEach((marker) => {
          const time = containingBarTime(bars, marker.time);
          if (time == null) return;
          markers.push({
            time,
            position: marker.position,
            shape: marker.shape,
            color,
            text: marker.text,
          });
          if (indicator.band) bandColors.set(time, indicator.band);
          if (indicator.name === "Macro Releases") {
            releasePins.set(time as number, [...(releasePins.get(time as number) ?? []), marker.time]);
          }
        });
      });
    });
    releasePinsRef.current = releasePins;
    eventBandsRef.current?.setData(
      bandColors.size === 0
        ? []
        : bars.map((bar) => {
            const time = toUnixSeconds(bar.t);
            const color = bandColors.get(time);
            return color ? { time, value: 1, color } : { time };
          }),
    );

    // News pins: one 📰 per bar, at the bar nearest each headline's publish
    // time. size 0 keeps the emoji as the whole glyph rather than stacking
    // it on a drawn circle. Guarded against stories older than the loaded
    // window -- nearestBarTime would otherwise pin them all to the first
    // bar, which reads as "something happened here" about a moment the
    // chart does not even show. Newer than the last bar (a headline after
    // the close) clamps to the last bar, which is where its session
    // context is.
    const pins = new Map<number, number[]>();
    if (bars.length > 0 && news.length > 0) {
      const firstBarTime = toUnixSeconds(bars[0].t);
      news.forEach((item) => {
        if (item.time < firstBarTime) return;
        const time = nearestBarTime(bars, item.time);
        if (time == null) return;
        const existing = pins.get(time);
        if (existing) {
          // Same bar, second story: no second glyph, but the click still
          // has to surface both.
          existing.push(item.time);
          return;
        }
        pins.set(time as number, [item.time]);
        markers.push({
          time,
          position: "aboveBar",
          shape: "circle",
          size: 0,
          color: "#898781",
          text: "📰",
        });
      });
    }
    newsPinsRef.current = pins;

    // Sorted because the library requires markers in time order and rejects
    // the set otherwise -- the pick and the indicators arrive independently,
    // so nothing else guarantees it.
    markers.sort((a, b) => (a.time as number) - (b.time as number));
    markersRef.current.setMarkers(markers);

    if (focusTime == null || bars.length === 0) {
      focusRangeRef.current = null;
      appliedFocusKeyRef.current = null;
      stopFocusReassert();
      return;
    }

    // Index-based, not time-based -- see nearestBarIndex's own comment for
    // why setVisibleRange (time-based) doesn't reliably stick on this chart.
    const lastIndex = bars.length - 1;
    const clamp = (index: number) => Math.min(Math.max(index, 0), lastIndex);
    const entryIndex = clamp(nearestBarIndex(bars, focusTime) ?? 0);
    // Without a trade, this collapses to entryIndex on both ends -- same
    // single-point-plus-padding window a backtest pick always got.
    const exitIndex = focusTrade ? clamp(nearestBarIndex(bars, focusTrade.exitTime) ?? entryIndex) : entryIndex;
    const rangeStart = Math.min(entryIndex, exitIndex);
    const rangeEnd = Math.max(entryIndex, exitIndex);

    const req = {
      from: Math.max(0, rangeStart - FOCUS_PADDING_BARS),
      to: Math.min(lastIndex, rangeEnd + FOCUS_PADDING_BARS),
    };
    focusRangeRef.current = req;

    // Scroll only for a focus the viewport hasn't been taken to yet: a new
    // pick/trade, the same one on a different symbol's or timeframe's bars
    // (first bar time changes), or a fresh series after a chart-type swap.
    // A live tick reshaping the newest bar changes none of these, so the
    // viewer's own scrolling survives it -- the whole "chart springs back
    // when I scroll left" problem in the focused case. (The earlier
    // per-tick re-scroll also made the timeframe buttons drop the focus as
    // a workaround; that stays, it is still the right call for a viewer
    // who changes resolution.)
    const focusKey = [focusTime, focusTrade?.exitTime ?? "", chartType, toUnixSeconds(bars[0].t)].join("|");
    if (appliedFocusKeyRef.current === focusKey) return;
    appliedFocusKeyRef.current = focusKey;
    const ts = chart.timeScale();

    // Reasserted a few times over the next second rather than once. This
    // was first added against a snap-back that turned out to be the label
    // margin being re-applied on every tick (see applyLabelClearance) and
    // is fixed at the source, but a call is idempotent once the range is
    // current, so the retries cost nothing and cover any late range reset
    // the library itself does while data is still settling.
    stopFocusReassert();
    applyingRangeRef.current = true;
    let attempt = 0;
    const reassert = () => {
      // The chart may have been torn down (symbol change, unmount) between
      // two attempts; the disposed instance would throw.
      if (chartRef.current !== chart) {
        reassertTimeoutRef.current = null;
        applyingRangeRef.current = false;
        return;
      }
      ts.setVisibleLogicalRange(req);
      attempt += 1;
      if (attempt < 6) {
        reassertTimeoutRef.current = window.setTimeout(reassert, attempt * 80);
      } else {
        reassertTimeoutRef.current = null;
        applyingRangeRef.current = false;
      }
    };
    reassert();
    // No cleanup: this effect re-runs on every bars change for the markers,
    // and a cleanup here would cancel the retry chain (and leave
    // applyingRangeRef stuck true) on the very next tick. The chain guards
    // itself against a disposed chart above and is stopped explicitly when
    // the focus is cleared or replaced.
  }, [focusTime, focusTrade, bars, chartType, indicators, news]);

  // Separate from the bars/vwap effect above: indicators only change when
  // the symbol changes or the toggle flips, not on every live tick, and
  // price lines/series have to be explicitly removed -- unlike
  // series.setData, there's no bulk "replace" for createPriceLine, and a
  // "series"-kind indicator (e.g. an EMA) is its own chart series, not
  // just a value on the existing candle series.
  useEffect(() => {
    const chart = chartRef.current;
    const priceSeries = priceSeriesRef.current;
    if (!chart || !priceSeries) return;

    // Logical (bar-index) range, not time-based: this effect never touches
    // `bars` itself, only price lines and indicator series, so the bar count
    // is provably unchanged between the capture below and the restore at the
    // end -- capturing by index is exact, with no time-to-index resolution
    // for the library to redo.
    //
    // A time-based range was used here previously, on the theory that a
    // "series"-kind indicator (e.g. an EMA, sourced from 1-minute bars
    // regardless of the displayed timeframe) could be a different
    // resolution than the candles, making a logical index mean something
    // different by the time it was restored. That doesn't hold up against
    // aggregateBars, which already rebuckets every "series" sub-series to
    // match `bars` one-for-one before either reaches this component -- so
    // logical and time-based describe the same window here, and logical is
    // the one with no round-trip to get wrong. On a multi-day GDXD session
    // with overnight/weekend gaps, the time-based restore was occasionally
    // resolving to the wrong bar and snapping the view to the right edge --
    // this effect reruns on every live tick even when `indicators` is
    // unchanged content-wise (ChartWidget filters it inline into a fresh
    // array each render), so that resolution ran far more often than a
    // toggle in the Levels dropdown alone would suggest.
    //
    // And not at all when the data effect has just asked for a viewport in
    // this same commit (rangeRequestedRef): that request is still queued
    // for the next frame, so what getVisibleLogicalRange returns here is
    // the range it is about to replace -- restoring it would queue the old
    // range behind the new one and cancel the snap/follow the viewer was
    // meant to get.
    const preservedRange = rangeRequestedRef.current ? null : chart.timeScale().getVisibleLogicalRange();

    priceLinesRef.current.forEach((line) => priceSeries.removePriceLine(line));
    priceLinesRef.current = [];
    indicatorSeriesRef.current.forEach((series) => chart.removeSeries(series));
    indicatorSeriesRef.current = [];
    oscillatorRef.current = null;

    // indicators is already filtered down to whatever the Levels dropdown
    // has checked, so no separate on/off gate is needed here.
    indicators.forEach((indicator) => {
      Object.entries(indicator.series).forEach(([subName, value]) => {
        const color = indicator.colors[subName] ?? "#898781";
        const title = chartLabel(indicator.name, subName);

        if (indicator.kind === "level") {
          if (typeof value !== "number") return;
          const style = resolveStyle(indicator.style, DEFAULT_LEVEL_STYLE);
          const line = priceSeries.createPriceLine({
            price: value,
            color,
            lineWidth: style.width as 1 | 2 | 3 | 4,
            lineStyle: style.dash,
            axisLabelVisible: true,
            title,
          });
          priceLinesRef.current.push(line);
        } else if (indicator.kind === "oscillator" && isPointSeries(value)) {
          // The bottom strip of the price pane, on its own scale (see
          // OSCILLATOR_SCALE_ID). An overlay scale draws no axis, so no
          // axis labels either -- the value goes in the readout instead.
          const style = resolveStyle(indicator.styles?.[subName] ?? indicator.style, DEFAULT_SERIES_STYLE);
          const series = chart.addSeries(LineSeries, {
            color,
            lineWidth: style.width as 1 | 2 | 3 | 4,
            lineStyle: style.dash,
            crosshairMarkerVisible: false,
            lastValueVisible: false,
            priceLineVisible: false,
            priceScaleId: OSCILLATOR_SCALE_ID,
            autoscaleInfoProvider: indicator.range
              ? () => ({ priceRange: { minValue: indicator.range!.min, maxValue: indicator.range!.max } })
              : undefined,
          });
          series.priceScale().applyOptions({ scaleMargins: OSCILLATOR_MARGINS });
          const points = toLinePoints(
            value,
            (p) => toUnixSeconds(p.t),
            (p) => p.value,
          );
          series.setData(points);
          (indicator.guides ?? []).forEach((guide) => {
            series.createPriceLine({
              price: guide.value,
              color: GUIDE_COLOR,
              lineWidth: 1,
              lineStyle: LineStyle.Dotted,
              axisLabelVisible: false,
              title: "",
            });
          });
          indicatorSeriesRef.current.push(series);
          let last: number | null = null;
          for (let i = points.length - 1; i >= 0; i--) {
            const pt = points[i];
            if ("value" in pt) {
              last = pt.value;
              break;
            }
          }
          oscillatorRef.current = { title, color, series, last };
        } else if (indicator.kind === "series" && isPointSeries(value)) {
          const style = resolveStyle(indicator.styles?.[subName] ?? indicator.style, DEFAULT_SERIES_STYLE);
          const series = chart.addSeries(LineSeries, {
            color,
            lineWidth: style.width as 1 | 2 | 3 | 4,
            lineStyle: style.dash,
            crosshairMarkerVisible: false,
            lastValueVisible: true,
            title,
          });
          series.setData(
            toLinePoints(
              value,
              (p) => toUnixSeconds(p.t),
              (p) => p.value,
            ),
          );
          indicatorSeriesRef.current.push(series);
        }
      });
    });

    // Volume steps up out of the bottom strip while an oscillator has it,
    // and back down after -- the candles' own scale is not involved.
    chart
      .priceScale("volume")
      .applyOptions({ scaleMargins: oscillatorRef.current ? VOLUME_MARGINS_ABOVE_OSCILLATOR : VOLUME_MARGINS });
    showOscillatorReadout(null);

    // Skipped while a focus (backtest pick or journal trade) is driving the
    // viewport: capturing right after the focus effect's own setVisibleRange
    // (same commit, effects run in declaration order, this one after that
    // one) can read back a logical range the library hasn't finished
    // recomputing yet for the new time-based range -- restoring that stale
    // read would silently undo the scroll-to-focus the user just triggered.
    // The unfocused case (this guard's normal path) is unaffected: nothing
    // upstream just moved the viewport, so the preserved/restored range is
    // always a faithful echo of wherever the user actually left it.
    if (preservedRange && focusTime == null) {
      // Only when rebuilding the lines actually moved the viewport. The
      // restore is not free: a logical range does not round trip through
      // setVisibleLogicalRange exactly (see snapToNewestBar), and this
      // effect runs on every trade tick, so an unconditional restore
      // re-derived the zoom several times a second and let it drift.
      const after = chart.timeScale().getVisibleLogicalRange();
      const moved =
        !after || Math.abs(after.from - preservedRange.from) > 0.01 || Math.abs(after.to - preservedRange.to) > 0.01;
      if (moved) chart.timeScale().setVisibleLogicalRange(preservedRange);
    }
    // After the restore, never before: setVisibleLogicalRange repositions
    // the content and drops the margin. Only when the need for clearance
    // actually flips (a Levels toggle, a position opening or closing) --
    // this effect also runs whenever the draft entry line follows the last
    // price, i.e. on every trade tick, and applying the option is a scroll
    // (see applyLabelClearance), so an unconditional call here pinned the
    // newest bar to the default margin several times a second. And only for
    // a viewer following the right edge; anyone scrolled into history picks
    // the new margin up the next time the viewport is set from scratch.
    const needsClearance = hasAnyVisibleLevel(indicators, positionLevels, indicativeLevels);
    if (needsClearance !== appliedClearanceRef.current && focusTime == null) {
      if (viewportAtRightEdge(chart, barCountRef.current)) {
        applyLabelClearance(chart, needsClearance);
        appliedClearanceRef.current = needsClearance;
      }
    }
    // chartType, because the price lines live on the price series and the
    // swap disposes them along with it. positionLevels/indicativeLevels,
    // because they also feed the margin call above.
  }, [indicators, positionLevels, indicativeLevels, chartType]);

  // Its own effect rather than folded into the indicators effect above: that
  // one's clear-and-rebuild lifecycle is specifically about the `indicators`
  // prop, and sharing it would mean a position line flickers/rebuilds on
  // every indicator toggle for no reason, and vice versa.
  // Working-order lines: their own effect and ref, same reasoning as the
  // position lines below -- an order appearing or filling must not rebuild
  // the position or indicator lines. Keyed on a string of the levels so a
  // poll tick that changes nothing does not tear the lines down.
  // The titles apart: an estimate in one moves with the market, and swapping
  // the lines for it would drop the one being dragged.
  const orderTitlesKey = (orderLevels ?? []).map((o) => o.title).join("|");
  const orderLevelsKey = (orderLevels ?? []).map((o) => `${o.side}:${o.price}:${o.color ?? ""}:${o.onDrag ? "drag" : ""}`).join("|");
  useEffect(() => {
    const priceSeries = priceSeriesRef.current;
    if (!priceSeries) return;
    // Before disposing anything below -- see cancelActiveDrag's own comment.
    cancelActiveDrag("order");
    orderLinesRef.current.forEach((line) => priceSeries.removePriceLine(line));
    orderLinesRef.current = [];
    draggableLinesRef.current = draggableLinesRef.current.filter((l) => l.source !== "order");
    for (const level of orderLevels ?? []) {
      const line = priceSeries.createPriceLine({
        price: level.price,
        color: level.color ?? (level.side === "buy" ? POSITION_ENTRY_COLOR : positionTargetColor()),
        lineWidth: level.onDrag ? INDICATIVE_LINE_WIDTH : 1,
        lineStyle: INDICATIVE_LINE_STYLE,
        axisLabelVisible: true,
        title: level.title,
      });
      orderLinesRef.current.push(line);
      if (level.onDrag) draggableLinesRef.current.push({ line, source: "order", onDrag: level.onDrag });
    }
    // orderLevelsKey stands in for orderLevels (see above); chartType because
    // a series swap disposes the lines with the old series.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderLevelsKey, chartType]);
  useEffect(() => {
    (orderLevels ?? []).forEach((level, i) => orderLinesRef.current[i]?.applyOptions({ title: level.title }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderTitlesKey]);

  useEffect(() => {
    const priceSeries = priceSeriesRef.current;
    if (!priceSeries) return;

    // Before disposing anything below -- see cancelActiveDrag's own comment.
    cancelActiveDrag("position");

    positionLinesRef.current.forEach((line) => priceSeries.removePriceLine(line));
    positionLinesRef.current = [];
    // Only this source's entries -- the indicative-lines effect owns the
    // rest of the list and runs independently.
    draggableLinesRef.current = draggableLinesRef.current.filter((l) => l.source !== "position");

    if (positionLevels) {
      const { entry, stop, target } = positionLevels;
      if (entry != null) {
        positionLinesRef.current.push(
          priceSeries.createPriceLine({
            price: entry,
            color: POSITION_ENTRY_COLOR,
            lineWidth: POSITION_LINE_WIDTH,
            lineStyle: LineStyle.Solid,
            axisLabelVisible: true,
            title: "Entry",
          }),
        );
      }
      // Draggable only when the caller can actually do something about the
      // drop -- onMovePositionLevelRef.current undefined means nothing
      // wired it up; stop/targetOrderId null (checked upstream, before this
      // prop is even built) means there's no order there to move. Either
      // way, a line that can't be moved shouldn't invite the attempt. Read
      // via the ref, not the prop itself, so this effect isn't also forced
      // to rerun (tearing down and rebuilding every line) on every poll
      // tick just because the callback ChartWidget passes is rebuilt from
      // moveStop/moveTarget, which are fresh functions every render of
      // useTrading() -- the same non-memoizable-action-callback problem
      // `indicators` had before it was pulled out of this effect's deps.
      if (stop != null) {
        const line = priceSeries.createPriceLine({
          price: stop,
          color: positionStopColor(),
          lineWidth: POSITION_LINE_WIDTH,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title: "Stop",
        });
        positionLinesRef.current.push(line);
        if (onMovePositionLevelRef.current) {
          draggableLinesRef.current.push({ line, source: "position", field: "stop" });
        }
      }
      if (target != null) {
        const line = priceSeries.createPriceLine({
          price: target,
          color: positionTargetColor(),
          lineWidth: POSITION_LINE_WIDTH,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title: "Target",
        });
        positionLinesRef.current.push(line);
        if (onMovePositionLevelRef.current) {
          draggableLinesRef.current.push({ line, source: "position", field: "target" });
        }
      }
    }
    // chartType, because the position lines live on the price series and the
    // candle/line swap disposes them along with it.
  }, [positionLevels, chartType]);

  // Same shape as the positionLevels effect just above, own effect for the
  // same reason -- but dashed (INDICATIVE_LINE_STYLE) and titled "(draft)"
  // so these can never be mistaken for a real position's lines even where
  // both are showing at once (see indicativeLevels' own doc comment).
  useEffect(() => {
    const priceSeries = priceSeriesRef.current;
    if (!priceSeries) return;

    // Before disposing anything below -- see cancelActiveDrag's own comment.
    cancelActiveDrag("indicative");

    indicativeLinesRef.current.forEach((line) => priceSeries.removePriceLine(line));
    indicativeLinesRef.current = [];
    // Only this source's entries -- see the equivalent line in the
    // positionLevels effect above.
    draggableLinesRef.current = draggableLinesRef.current.filter((l) => l.source !== "indicative");

    if (indicativeLevels) {
      const { entry, stop, target } = indicativeLevels;
      if (entry != null) {
        indicativeLinesRef.current.push(
          priceSeries.createPriceLine({
            price: entry,
            color: POSITION_ENTRY_COLOR,
            lineWidth: INDICATIVE_LINE_WIDTH,
            lineStyle: INDICATIVE_LINE_STYLE,
            axisLabelVisible: true,
            title: "Entry (draft)",
          }),
        );
      }
      // Read via the ref, not the prop -- see the equivalent comment in the
      // positionLevels effect above for why.
      if (stop != null) {
        const line = priceSeries.createPriceLine({
          price: stop,
          color: positionStopColor(),
          lineWidth: INDICATIVE_LINE_WIDTH,
          lineStyle: INDICATIVE_LINE_STYLE,
          axisLabelVisible: true,
          title: "Stop (draft)",
        });
        indicativeLinesRef.current.push(line);
        if (onMoveIndicativeLevelRef.current) {
          draggableLinesRef.current.push({ line, source: "indicative", field: "stop" });
        }
      }
      if (target != null) {
        const line = priceSeries.createPriceLine({
          price: target,
          color: positionTargetColor(),
          lineWidth: INDICATIVE_LINE_WIDTH,
          lineStyle: INDICATIVE_LINE_STYLE,
          axisLabelVisible: true,
          title: "Target (draft)",
        });
        indicativeLinesRef.current.push(line);
        if (onMoveIndicativeLevelRef.current) {
          draggableLinesRef.current.push({ line, source: "indicative", field: "target" });
        }
      }
    }
    // chartType, same reason as the positionLevels effect.
  }, [indicativeLevels, chartType]);

  // Its own effect, so switching the cursor does not tear the chart down and
  // lose the zoom -- the same reason the series swap has one.
  useEffect(() => {
    chartRef.current?.applyOptions({ crosshair: { mode: CROSSHAIR_MODES[cursorMode] } });
  }, [cursorMode]);

  // Re-theme the live chart when the Settings dialog changes the scheme,
  // the candle style, the colour mode or the number locale: series
  // options in place, the volume columns re-coloured, the axis text and
  // grid re-read from the CSS variables (which the settings store has
  // just rewritten). No series is recreated, so zoom and scroll survive.
  useEffect(() => {
    paletteRef.current = palette;
    hollowRef.current = hollowCandles;
    localeRef.current = locale;
    const chart = chartRef.current;
    if (!chart) return;
    const { textColor, gridColor, lineColor } = themeColors();
    chart.applyOptions({
      layout: { textColor },
      grid: { vertLines: { color: gridColor }, horzLines: { color: gridColor } },
      // Fresh function references: the formatters read the zone on every
      // call, but the library only relabels when an option actually
      // changed, and a same-reference function does not count.
      localization: { locale, timeFormatter: crosshairTimeFormatter.bind(null) },
      timeScale: { tickMarkFormatter: tickMarkFormatter.bind(null) },
    });
    const priceSeries = priceSeriesRef.current;
    if (priceSeries) {
      if (chartType === "line") (priceSeries as ISeriesApi<"Line">).applyOptions({ color: lineColor });
      else (priceSeries as ISeriesApi<"Candlestick">).applyOptions(candleOptions(palette, hollowCandles));
    }
    volumeSeriesRef.current?.setData(volumesFor(barsRef.current, palette, rvolRef.current));
    feedRvolLabels(rvolLabelsRef.current, barsRef.current, rvolRef.current, palette);
    // The position/order/indicative lines carry the palette's colours;
    // rebuild them by nudging their effects' inputs is overkill -- they
    // read positionTargetColor()/positionStopColor() on their next run,
    // and a re-render of the parent (the settings hook) triggers one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [palette, hollowCandles, dark, locale, chartType, timeZone]);

  useEffect(() => {
    void 0;
  }, [cursorMode]);

  // Re-theme the live chart when the Settings dialog changes the scheme,
  // the candle style, the colour mode or the number locale: series
  // options in place, the volume columns re-coloured, the axis text and
  // grid re-read from the CSS variables (which the settings store has
  // just rewritten). No series is recreated, so zoom and scroll survive.
  useEffect(() => {
    paletteRef.current = palette;
    hollowRef.current = hollowCandles;
    localeRef.current = locale;
    const chart = chartRef.current;
    if (!chart) return;
    const { textColor, gridColor, lineColor } = themeColors();
    chart.applyOptions({
      layout: { textColor },
      grid: { vertLines: { color: gridColor }, horzLines: { color: gridColor } },
      // Fresh function references: the formatters read the zone on every
      // call, but the library only relabels when an option actually
      // changed, and a same-reference function does not count.
      localization: { locale, timeFormatter: crosshairTimeFormatter.bind(null) },
      timeScale: { tickMarkFormatter: tickMarkFormatter.bind(null) },
    });
    const priceSeries = priceSeriesRef.current;
    if (priceSeries) {
      if (chartType === "line") (priceSeries as ISeriesApi<"Line">).applyOptions({ color: lineColor });
      else (priceSeries as ISeriesApi<"Candlestick">).applyOptions(candleOptions(palette, hollowCandles));
    }
    volumeSeriesRef.current?.setData(volumesFor(barsRef.current, palette, rvolRef.current));
    feedRvolLabels(rvolLabelsRef.current, barsRef.current, rvolRef.current, palette);
    // The position/order/indicative lines carry the palette's colours;
    // rebuild them by nudging their effects' inputs is overkill -- they
    // read positionTargetColor()/positionStopColor() on their next run,
    // and a re-render of the parent (the settings hook) triggers one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [palette, hollowCandles, dark, locale, chartType, timeZone]);

  useEffect(() => {
    void 0;
  }, [cursorMode]);

  // Switching auto-scroll on jumps to the newest bar straight away, the way
  // TradingView's realtime button does -- someone who turns it on while
  // scrolled into history wants to be back at the live edge now, not at
  // the next candle. A focus keeps owning the viewport either way.
  useEffect(() => {
    const chart = chartRef.current;
    if (!autoScroll || !chart || focusTime != null) return;
    snapToNewestBar(chart, barCountRef.current);
    // Only the toggle should trigger this; focusTime and the bar count
    // are read for the snap itself, not watched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoScroll]);

  // The crosshair shared with the other charts of this symbol: the moment
  // and price under the mouse go out, and a crosshair hovering elsewhere is
  // put on this chart's candle containing its moment.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const self = Symbol("chart");
    // Set while this chart is the one being hovered, so leaving it clears
    // the others -- and only then: a crosshair placed here from elsewhere
    // never sends anything back.
    let hovering = false;
    let showingRemote = false;

    const handleMove = (param: MouseEventParams<Time>) => {
      const symbol = crosshairSyncSymbolRef.current;
      if (!param.point) {
        if (hovering && symbol) publishCrosshair({ source: self, symbol, point: null });
        hovering = false;
        return;
      }
      // Programmatic moves (setCrosshairPosition below) carry no source event.
      if (!param.sourceEvent || !symbol) return;
      const series = priceSeriesRef.current;
      const logical = chart.timeScale().coordinateToLogical(param.point.x);
      const price = series?.coordinateToPrice(param.point.y);
      if (logical == null || price == null || !Number.isFinite(price)) return;
      const time = logicalToTime(barTimesRef.current, logical);
      if (time == null) return;
      hovering = true;
      showingRemote = false;
      publishCrosshair({ source: self, symbol, point: { time, price } });
    };

    const unsubscribe = subscribeCrosshair((msg) => {
      if (msg.source === self || hovering) return;
      const series = priceSeriesRef.current;
      if (!series || msg.symbol !== crosshairSyncSymbolRef.current) return;
      const barTime = msg.point ? containingBarTime(latestBarsRef.current, msg.point.time) : null;
      try {
        if (msg.point && barTime != null) {
          chart.setCrosshairPosition(msg.point.price, barTime, series);
          showingRemote = true;
        } else if (showingRemote) {
          chart.clearCrosshairPosition();
          showingRemote = false;
        }
      } catch {
        // The chart is being torn down.
      }
    });

    chart.subscribeCrosshairMove(handleMove);
    return () => {
      unsubscribe();
      try {
        chart.unsubscribeCrosshairMove(handleMove);
      } catch {
        // Gone with the chart.
      }
    };
  }, []);

  // Switching the sync off (or to another symbol) takes down a crosshair
  // that another chart put here.
  useEffect(() => {
    if (crosshairSyncSymbol) return;
    try {
      chartRef.current?.clearCrosshairPosition();
    } catch {
      // No chart yet, or already gone.
    }
  }, [crosshairSyncSymbol]);

  // The oscillator readout follows the crosshair, and falls back to the
  // latest value when the mouse leaves. Subscribed once: the chart itself is
  // created once, at mount, above.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const handler = (param: MouseEventParams<Time>) => {
      showRvolReadout(param.logical != null ? Math.round(param.logical) : null);
      const osc = oscillatorRef.current;
      if (!osc) return;
      const point = param.time != null ? param.seriesData.get(osc.series) : undefined;
      showOscillatorReadout(point && "value" in point ? (point as LineData).value : null);
    };
    chart.subscribeCrosshairMove(handler);
    return () => chart.unsubscribeCrosshairMove(handler);
    // showOscillatorReadout reads refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The class drives the CSS cursor. Hiding the crosshair does not change the
  // pointer the library draws, so the two have to be set together or
  // "pointer" would hide the lines and still show a crosshair cursor.
  return (
    <div className="chart-frame">
      <div
        ref={containerRef}
        className={`chart-container cursor-${cursorMode}${drawTool ? " chart-drawing" : ""}`}
      />
      {releases && releases.length > 0 && (
        // Under the noise area's own line, which the canvas draws at the top.
        <div className={`chart-releases${noiseArea ? " below-note" : ""}`}>
          {releases.map((r) => (
            <button
              key={r.t}
              type="button"
              className={r.out ? "out" : undefined}
              title="Forecast, result and what it did before"
              onClick={() => onReleaseClick?.([r.t])}
            >
              <strong>{r.clock}</strong> <Arrows text={r.text} />
            </button>
          ))}
        </div>
      )}
      {/* Top of the oscillator strip -- see OSCILLATOR_MARGINS. */}
      <div ref={oscillatorReadoutRef} className="chart-oscillator-readout" hidden />
      <div ref={rvolReadoutRef} className="chart-rvol-readout" hidden />
    </div>
  );
}
