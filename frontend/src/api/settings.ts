/** The app's user settings: one object in localStorage, a module-level
 * store with subscribers (the pattern api/tradingMode.ts uses), so every
 * chart instance and widget sees a change made in the Settings dialog
 * without being its descendant. Applying the colour mode and the chart
 * palette to the document (data-theme attribute, CSS variables) happens
 * here too, so the tables and the risk chart follow the same values the
 * charts read. */

import { getStored, setStored, subscribeRemote } from "./prefs";
import {
  chartTheme,
  customPalette,
  DEFAULT_CUSTOM_COLORS,
  isHexColor,
  type ChartPalette,
  type ChartThemeId,
  type CustomColors,
} from "./chartTheme";
import {
  DEFAULT_SHORT_TARGETS,
  SHORT_DELTA_MAX,
  SHORT_DELTA_MIN,
  SHORT_OFFSET_MAX,
  type ShortTarget,
  type ShortTargetGroup,
} from "../types/options";

export type ColorMode = "system" | "light" | "dark";
export type CandleStyle = "filled" | "hollow";
export type NumberFormat = "auto" | "point" | "comma";
export type VwapAnchor = "session" | "premarket";
/** Which zone every clock in the app is shown in: the browser's, or New
 * York's. Display only -- session boundaries and the journal's entry
 * windows are market concepts and stay computed in New York time. */
export type TimeZoneMode = "local" | "market";
/** Which greek the option chain's greek column shows; the header cycles it. */
export type ChainGreek = "delta" | "gamma" | "theta" | "vega";
/** How the option chain sets its numbers: "readable" weights them (the mid
 * first, bid/ask and open interest quieter), marks each mid's spread and
 * guides the eye along the rows; "classic" is every number alike. */
export type ChainLayout = "readable" | "classic";
export const MARKET_TIME_ZONE = "America/New_York";
export type DefaultChartType = "candles" | "line";
export type MovingAverageType = "ema" | "sma";
export type MovingAverageDash = "solid" | "dashed" | "dotted";
export const MA_WIDTHS = [1, 2, 3] as const;
export const MA_DASHES: MovingAverageDash[] = ["solid", "dashed", "dotted"];

/** One of the chart's three moving averages. The chart computes it from
 * the candles on screen (see utils/movingAverages), so a change here
 * applies at every timeframe, live, without asking the server. */
export interface MovingAverageLine {
  enabled: boolean;
  length: number;
  type: MovingAverageType;
  color: string;
  /** Weight and dash, so two lines stay apart where colour alone is not
   * enough (a printout, a colour-blind reader, two lines that cross). */
  width: number;
  dash: MovingAverageDash;
}

export const MA_COUNT = 3;
export const MA_LENGTH_MIN = 2;
export const MA_LENGTH_MAX = 400;
/** The set the chart drew before it was configurable (9/20 EMA), with the
 * 50 SMA they were usually read against. Matches app/indicators/ma.py's
 * own defaults, so an untouched setting draws what the server computes. */
export const DEFAULT_MOVING_AVERAGES: MovingAverageLine[] = [
  // Fast to slow: thin and solid, then heavier, then the trend line dashed
  // -- the weight says which one is the slower without reading the label.
  { enabled: true, length: 9, type: "ema", color: "#2eb872", width: 1, dash: "solid" },
  { enabled: true, length: 20, type: "ema", color: "#d6455a", width: 2, dash: "solid" },
  { enabled: false, length: 50, type: "sma", color: "#7c93b8", width: 2, dash: "dashed" },
];

export interface AppSettings {
  chartTheme: ChartThemeId;
  candleStyle: CandleStyle;
  sessionShading: boolean;
  colorMode: ColorMode;
  defaultTimeframe: string;
  defaultChartType: DefaultChartType;
  autoScroll: boolean;
  vwapAnchor: VwapAnchor;
  numberFormat: NumberFormat;
  /** Height of the risk chart (payoff diagram) in px; dragged in place. */
  riskChartHeight: number;
  /** Width of the Options widget's ticket column in px; dragged at the
   * splitter between the chain and the ticket. */
  optionsTicketWidth: number;
  /** The "Custom" scheme's colours (used when chartTheme is "custom"). */
  customColors: CustomColors;
  /** How far out the options auto-pick puts short legs, per strategy
   * group (condor / credit vertical & writes / strangle). */
  optionsShortTargets: Record<ShortTargetGroup, ShortTarget>;
  /** What the option tickets prefill as the limit: the mid (better price,
   * often rests on paper) or the natural (fills at once). */
  optionsLimitMode: "mid" | "natural";
  timeZone: TimeZoneMode;
  chainGreek: ChainGreek;
  /** The chart's three moving averages: length, kind and colour each. */
  movingAverages: MovingAverageLine[];
  /** The ticket's risk view: the payoff chart, or the date x price table. */
  riskView: "chart" | "table";
  /** A short chime when a position or an option package changes size --
   * a fill. Off makes the app silent. */
  fillSound: boolean;
  /** The |delta| the chart's delta lines mark on the 30-60 day expiry. */
  deltaLines: number;
  chainLayout: ChainLayout;
  /** The day ("2027-01-02") the Trading Journal starts on, per account;
   * null shows everything. */
  journalStart: JournalStart;
}

export type JournalStart = Record<"simulation" | "paper" | "live", string | null>;

export const DEFAULT_SETTINGS: AppSettings = {
  chartTheme: "classic",
  candleStyle: "filled",
  sessionShading: true,
  colorMode: "system",
  defaultTimeframe: "5m",
  defaultChartType: "candles",
  autoScroll: true,
  vwapAnchor: "session",
  numberFormat: "auto",
  riskChartHeight: 200,
  optionsTicketWidth: 360,
  customColors: { ...DEFAULT_CUSTOM_COLORS },
  optionsShortTargets: {
    condor: { ...DEFAULT_SHORT_TARGETS.condor },
    vertical: { ...DEFAULT_SHORT_TARGETS.vertical },
    strangle: { ...DEFAULT_SHORT_TARGETS.strangle },
  },
  optionsLimitMode: "natural",
  timeZone: "local",
  chainGreek: "delta",
  riskView: "chart",
  fillSound: true,
  deltaLines: 0.16,
  chainLayout: "readable",
  journalStart: { simulation: null, paper: null, live: null },
  movingAverages: DEFAULT_MOVING_AVERAGES.map((line) => ({ ...line })),
};

/** Three lines from storage, each clamped to what the pickers allow. A
 * stored value that is short, long or malformed falls back per field
 * rather than dropping the line: a bad colour should not cost the length. */
export function parseMovingAverages(value: unknown): MovingAverageLine[] {
  const stored = Array.isArray(value) ? value : [];
  return DEFAULT_MOVING_AVERAGES.map((fallback, i) => {
    // An object or nothing: a stored string would otherwise hand its own
    // character count to `length` ("nonsense" -> 8).
    const entry = stored[i];
    const raw = (entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {}) as Partial<MovingAverageLine>;
    const length = typeof raw.length === "number" && Number.isFinite(raw.length) ? Math.round(raw.length) : fallback.length;
    return {
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : fallback.enabled,
      length: Math.min(MA_LENGTH_MAX, Math.max(MA_LENGTH_MIN, length)),
      type: raw.type === "sma" || raw.type === "ema" ? raw.type : fallback.type,
      color: typeof raw.color === "string" && isHexColor(raw.color) ? raw.color : fallback.color,
      width: MA_WIDTHS.includes(raw.width as (typeof MA_WIDTHS)[number]) ? (raw.width as number) : fallback.width,
      dash: MA_DASHES.includes(raw.dash as MovingAverageDash) ? (raw.dash as MovingAverageDash) : fallback.dash,
    };
  });
}

/** One short target from storage, clamped to the picker's range. */
export function clampShortTarget(target: ShortTarget): ShortTarget {
  if (target.mode === "offset") {
    return { mode: "offset", value: Math.min(SHORT_OFFSET_MAX, Math.max(0, Math.round(target.value))) };
  }
  const value = Math.round(target.value * 20) / 20;
  return { mode: "delta", value: Math.min(SHORT_DELTA_MAX, Math.max(SHORT_DELTA_MIN, value)) };
}

function parseShortTargets(value: unknown): Record<ShortTargetGroup, ShortTarget> {
  const out = { ...DEFAULT_SETTINGS.optionsShortTargets };
  if (value && typeof value === "object") {
    for (const group of Object.keys(out) as ShortTargetGroup[]) {
      const t = (value as Record<string, unknown>)[group] as Partial<ShortTarget> | undefined;
      if (t && (t.mode === "delta" || t.mode === "offset") && typeof t.value === "number" && Number.isFinite(t.value)) {
        out[group] = clampShortTarget({ mode: t.mode, value: t.value });
      }
    }
  }
  return out;
}

/** What the delta-lines setting offers: 16 is one standard deviation, the
 * rest the common short-strike distances either side of it. */
export const DELTA_LINE_CHOICES = [0.1, 0.16, 0.2, 0.25, 0.3] as const;

export const TICKET_MIN_WIDTH = 280;
export const TICKET_MAX_WIDTH = 1000;

export const RISK_CHART_MIN_HEIGHT = 120;
export const RISK_CHART_MAX_HEIGHT = 800;

const STORAGE_KEY = "app:settings";
const VERSION = 1;

const THEME_IDS: ChartThemeId[] = ["classic", "tradingview", "monochrome", "colorblind", "muted", "custom"];

function parseCustomColors(value: unknown): CustomColors {
  const out = { ...DEFAULT_CUSTOM_COLORS };
  if (value && typeof value === "object") {
    for (const key of Object.keys(out) as (keyof CustomColors)[]) {
      const candidate = (value as Record<string, unknown>)[key];
      if (isHexColor(candidate)) out[key] = candidate;
    }
  }
  return out;
}

function parseJournalStart(value: unknown): JournalStart {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  return { simulation: day(raw.simulation), paper: day(raw.paper), live: day(raw.live) };
}

type Listener = (settings: AppSettings) => void;
const listeners = new Set<Listener>();

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function load(raw = getStored(STORAGE_KEY)): AppSettings {
  try {
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<AppSettings> & { version?: number };
    // Field by field with the defaults filled in, so an older or foreign
    // value never leaves a setting undefined.
    return {
      chartTheme: oneOf(parsed.chartTheme, THEME_IDS, DEFAULT_SETTINGS.chartTheme),
      candleStyle: oneOf(parsed.candleStyle, ["filled", "hollow"] as const, DEFAULT_SETTINGS.candleStyle),
      sessionShading: typeof parsed.sessionShading === "boolean" ? parsed.sessionShading : DEFAULT_SETTINGS.sessionShading,
      colorMode: oneOf(parsed.colorMode, ["system", "light", "dark"] as const, DEFAULT_SETTINGS.colorMode),
      defaultTimeframe: typeof parsed.defaultTimeframe === "string" ? parsed.defaultTimeframe : DEFAULT_SETTINGS.defaultTimeframe,
      defaultChartType: oneOf(parsed.defaultChartType, ["candles", "line"] as const, DEFAULT_SETTINGS.defaultChartType),
      autoScroll: typeof parsed.autoScroll === "boolean" ? parsed.autoScroll : DEFAULT_SETTINGS.autoScroll,
      vwapAnchor: oneOf(parsed.vwapAnchor, ["session", "premarket"] as const, DEFAULT_SETTINGS.vwapAnchor),
      numberFormat: oneOf(parsed.numberFormat, ["auto", "point", "comma"] as const, DEFAULT_SETTINGS.numberFormat),
      movingAverages: parseMovingAverages(parsed.movingAverages),
      riskChartHeight:
        typeof parsed.riskChartHeight === "number" && Number.isFinite(parsed.riskChartHeight)
          ? Math.min(RISK_CHART_MAX_HEIGHT, Math.max(RISK_CHART_MIN_HEIGHT, Math.round(parsed.riskChartHeight)))
          : DEFAULT_SETTINGS.riskChartHeight,
      optionsTicketWidth:
        typeof parsed.optionsTicketWidth === "number" && Number.isFinite(parsed.optionsTicketWidth)
          ? Math.min(TICKET_MAX_WIDTH, Math.max(TICKET_MIN_WIDTH, Math.round(parsed.optionsTicketWidth)))
          : DEFAULT_SETTINGS.optionsTicketWidth,
      customColors: parseCustomColors(parsed.customColors),
      optionsShortTargets: parseShortTargets(parsed.optionsShortTargets),
      optionsLimitMode: oneOf(parsed.optionsLimitMode, ["mid", "natural"] as const, DEFAULT_SETTINGS.optionsLimitMode),
      timeZone: oneOf(parsed.timeZone, ["local", "market"] as const, DEFAULT_SETTINGS.timeZone),
      chainGreek: oneOf(parsed.chainGreek, ["delta", "gamma", "theta", "vega"] as const, DEFAULT_SETTINGS.chainGreek),
      riskView: oneOf(parsed.riskView, ["chart", "table"] as const, DEFAULT_SETTINGS.riskView),
      fillSound: typeof parsed.fillSound === "boolean" ? parsed.fillSound : DEFAULT_SETTINGS.fillSound,
      chainLayout: oneOf(parsed.chainLayout, ["readable", "classic"] as const, DEFAULT_SETTINGS.chainLayout),
      journalStart: parseJournalStart(parsed.journalStart),
      deltaLines: (DELTA_LINE_CHOICES as readonly number[]).includes(parsed.deltaLines as number)
        ? (parsed.deltaLines as number)
        : DEFAULT_SETTINGS.deltaLines,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

let settings: AppSettings = load();

const darkQuery = typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

export function getSettings(): AppSettings {
  return settings;
}

/** Whether the page is dark right now: the override, else the OS. */
export function isDark(): boolean {
  if (settings.colorMode === "dark") return true;
  if (settings.colorMode === "light") return false;
  return darkQuery?.matches ?? false;
}

export function getPalette(): ChartPalette {
  if (settings.chartTheme === "custom") return customPalette(settings.customColors);
  const theme = chartTheme(settings.chartTheme);
  return isDark() ? theme.dark : theme.light;
}

/** The custom colours as a palette regardless of the selected scheme --
 * the Custom tile's preview. */
export function getCustomPalette(): ChartPalette {
  return customPalette(settings.customColors);
}

/** Whether rising candles draw hollow: the style setting, or the theme's
 * own rule (monochrome). */
export function hollowCandles(): boolean {
  return settings.candleStyle === "hollow" || getPalette().forceHollow === true;
}

/** The IANA zone clocks are shown in; undefined = the browser's. Read at
 * call time by utils/time.ts and utils/chartTime.ts. */
export function displayTimeZone(): string | undefined {
  return settings.timeZone === "market" ? MARKET_TIME_ZONE : undefined;
}

/** The locale numbers are formatted in; undefined = the browser's. */
export function numberLocale(): string | undefined {
  if (settings.numberFormat === "point") return "en-US";
  if (settings.numberFormat === "comma") return "de-DE";
  return undefined;
}

/** Writes the colour mode and the palette into the document: the theme
 * attribute styles.css keys its variables on, and the CSS variables the
 * tables, the risk chart and the delta classes read. */
export function applyDocumentTheme(): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (settings.colorMode === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", settings.colorMode);
  const p = getPalette();
  root.style.setProperty("--chart-up", p.up);
  root.style.setProperty("--chart-down", p.down);
  root.style.setProperty("--chart-up-soft", p.upSoft);
  root.style.setProperty("--chart-down-soft", p.downSoft);
  root.style.setProperty("--delta-up", p.deltaUp);
  root.style.setProperty("--delta-down", p.deltaDown);
}

function notify(): void {
  applyDocumentTheme();
  listeners.forEach((fn) => fn(settings));
}

export function updateSettings(patch: Partial<AppSettings>): void {
  const next = { ...settings, ...patch };
  const changed = (Object.keys(next) as (keyof AppSettings)[]).some((k) => next[k] !== settings[k]);
  if (!changed) return;
  settings = next;
  // Cached locally and handed to the server for this user (api/prefs.ts).
  setStored(STORAGE_KEY, JSON.stringify({ version: VERSION, ...settings }));
  notify();
}

export function resetSettings(): void {
  updateSettings({ ...DEFAULT_SETTINGS });
}

export function subscribeSettings(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// "System" follows a live OS change: the palette variant and the dockview
// theme re-derive from isDark(), so subscribers re-render.
darkQuery?.addEventListener("change", () => {
  if (settings.colorMode === "system") notify();
});

applyDocumentTheme();

// The server's copy arrives after the first paint (the user is only known
// once /auth/me has answered). Adopting it here is what makes a setting
// changed on another machine show up on this one.
subscribeRemote(STORAGE_KEY, (raw) => {
  settings = load(raw);
  notify();
});
