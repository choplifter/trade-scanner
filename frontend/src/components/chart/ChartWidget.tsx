import type { FormEvent, DragEvent } from "react";
import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { createPortal } from "react-dom";

import { useSymbolInfoContext } from "../../context/SymbolInfoContext";
import { netGexRankSentence } from "../gex/netGexRank";
import { TICKER_RE, isSymbolDrag, readDroppedSymbol } from "../../utils/dragSymbol";
import { formatLeg, isIndex, parseOcc } from "../../utils/occ";
import { ContractTicket } from "./ContractTicket";
import { ToolbarSelect } from "./ToolbarSelect";
import { deriveMarkers } from "../../utils/moveMarkers";
import { labelLegend } from "../../utils/chartLabels";
import { applyMovingAverages, renamedIndicators } from "../../utils/movingAverages";
import { useTradingContext } from "../../context/TradingContext";
import { useSpreadLevels } from "../../hooks/useSpreadLevels";
import { DELTA_LINES_NAME, useDeltaLevels } from "../../hooks/useDeltaLevels";
import { useTradingMode } from "../../hooks/useTradingMode";
import { useChartFeed } from "../../hooks/useChartFeed";
import {
  expectedMoveLevelsFrom,
  gexLevelsFrom,
  nearGexLevelsFrom,
  useGexReading,
  EXPECTED_MOVE_COLOR,
  FLIP_COLOR,
} from "../../hooks/useGexLevels";
import { useSpreadLevelsContext } from "../../context/SpreadLevelsContext";
import type { ChartFocus } from "../../types/screener";
import { useHistoricalBars } from "../../hooks/useHistoricalBars";
import { useReplayBars } from "../../hooks/useReplayBars";
import { useReplayHistory } from "../../hooks/useReplayHistory";
import { useReplayIndicators } from "../../hooks/useReplayIndicators";
import { useReplaySession } from "../../hooks/useReplaySession";
import { exitsForPosition, num } from "../../types/trading";
import { aggregateBars, TIMEFRAME_OPTIONS } from "../../utils/aggregateBars";
import { withLiveCandles } from "../../utils/liveCandles";
import { PREMIUM_LEVEL_NAMES, usePremiumLevels, usePremiumSeries } from "../../hooks/usePremiumLevels";
import { formatPrice, newsAge } from "../../utils/format";
import { ReleasePopover } from "./ReleasePopover";
import { CandleChart, POSITION_ENTRY_COLOR, positionStopColor, positionTargetColor, type OrderLevel } from "./CandleChart";
import { getSettings } from "../../api/settings";
import { formatClock, formatDateTime } from "../../utils/time";
import { useChartPalette, useSettings } from "../../hooks/useSettings";
import type { ChartType, CursorMode, PositionLevels } from "./CandleChart";

import { getStored, setStored } from "../../api/prefs";
import { addDrawing, clearDrawings, removeDrawing, useDrawings, type DrawTool, type NewDrawing } from "../../utils/chartDrawings";
import { setCrosshairSync, useCrosshairSync } from "../../utils/crosshairSync";
import { setStrat, useStrat } from "../../utils/stratSwitch";
import { useStratSettings } from "../../utils/stratSettings";
import { setRvol, useRvol } from "../../utils/rvolSwitch";
import { RVOL_LOOKBACK } from "../../utils/rvol";
import { setVolumeProfileSettings, useVolumeProfileSettings } from "../../utils/volumeProfileSettings";
import { VolumeProfileDialog } from "./VolumeProfileDialog";
import { StratSettingsDialog } from "./StratSettingsDialog";
import { StructureSettingsDialog } from "./StructureSettingsDialog";
import { useReleases } from "../../hooks/useReleases";
import { noiseAreaSwitch } from "../../utils/noiseArea";
import { useNoiseArea } from "../../hooks/useNoiseArea";
import { structureSwitch, useStructureSettings } from "../../utils/structureSettings";

interface ChartWidgetProps {
  symbol: string | null;
  /** Set when a backtest pick or a journal trade is clicked: jump to this
   * entry (and exit, for a trade) and show it at a resolution where it's
   * visible. */
  focus?: ChartFocus | null;
  /** Called when the user takes manual control of the timeframe while a
   * focus is active -- see the timeframe buttons' onClick for why. */
  onClearFocus?: () => void;
  /** Lets the premium chart of an option contract jump to its underlying. */
  onSelectSymbol?: (symbol: string) => void;
  /** A copy opened from the dock's tab menu: pinned to its own symbol
   * (typed into the header or dropped from a scanner row) instead of
   * following the scanner's selection. */
  pinned?: boolean;
  /** The timeframe to open on instead of Settings' default chart timeframe
   * (the analysis screen's charts each start on their own). */
  initialTimeframe?: string;
  /** Told whenever this chart's timeframe changes, so a caller can keep it. */
  onTimeframeChange?: (key: string) => void;
  /** This chart's own id for its per-chart switches (the Strat, see
   * utils/stratSwitch.ts): "chart" for the main chart, the dock panel id
   * for the others. */
  chartId?: string;
}

const DEFAULT_TIMEFRAME_KEY = "5m";

// Which indicators the reader has checked on in the Levels dropdown, by
// name. Persisted because "show me only the strategy" is a way of working,
// not a property of the symbol on screen -- it should survive a reload and a
// symbol change the way the timeframe and chart type already do. Stored as
// the *visible* set, not a hidden one: the control is a checklist, so each
// row's checked state has to read directly off this.
const VISIBLE_INDICATORS_KEY = "chart:visibleIndicators";
/** What a reader who never touched the checklist starts with. */
const DEFAULT_VISIBLE_INDICATORS = ["Market Structure", "Monthly Range", "Premarket Range", "Macro Releases"];
const PREMIUM_LEVELS_SEEDED_KEY = "chart:premiumLevelsSeeded";
// The option-derived level sets that arrived after the checklist existed.
// Same seeding as the premium levels: a name the reader has never seen is
// switched on once, then it is theirs to turn off -- an unseeded name would
// simply never draw, and nothing on screen would say why.
const GEX_LEVELS_SEEDED_KEY = "chart:gexLevelsSeeded";
const GEX_LEVEL_NAMES = ["Near GEX", "EM band", DELTA_LINES_NAME, "Macro Releases"] as const;

type TradeLevelKey = "entry" | "stop" | "target";
const ALL_TRADE_LEVEL_KEYS: TradeLevelKey[] = ["entry", "stop", "target"];
const VISIBLE_TRADE_LEVELS_KEY = "chart:visibleTradeLevels";

function tradeLevelItems(): { key: TradeLevelKey; label: string; color: string }[] {
  return [
    { key: "entry", label: "Entry", color: POSITION_ENTRY_COLOR },
    { key: "stop", label: "Stop", color: positionStopColor() },
    { key: "target", label: "Target", color: positionTargetColor() },
  ];
}

function loadVisibleIndicators(): Set<string> {
  try {
    const raw = getStored(VISIBLE_INDICATORS_KEY);
    // A toggle stored under a name since changed keeps its state.
    return renamedIndicators(raw ? (JSON.parse(raw) as string[]) : DEFAULT_VISIBLE_INDICATORS);
  } catch {
    // Private browsing, storage disabled, or a value from an older shape --
    // none of which is worth failing a chart over.
    return new Set<string>();
  }
}

// Trade levels default to all-visible -- before this control existed, an
// open position's entry/stop/target always drew unconditionally.
function loadVisibleTradeLevels(): Set<TradeLevelKey> {
  try {
    const raw = getStored(VISIBLE_TRADE_LEVELS_KEY);
    if (!raw) return new Set(ALL_TRADE_LEVEL_KEYS);
    const parsed = JSON.parse(raw) as unknown[];
    return new Set(parsed.filter((k): k is TradeLevelKey => ALL_TRADE_LEVEL_KEYS.includes(k as TradeLevelKey)));
  } catch {
    return new Set(ALL_TRADE_LEVEL_KEYS);
  }
}

function persistLevelSet(key: string, values: Set<string>) {
  setStored(key, JSON.stringify([...values]));
}

// How long one candle of each fetched timeframe covers, in session minutes
// (a day is the 390 of a regular session) -- the scale the 10Y move
// threshold is set against. The intraday ones carry their own `minutes`.
const CANDLE_MINUTES: Record<string, number> = {
  "1Hour": 60,
  "4Hour": 240,
  "1Day": 390,
  "1Week": 5 * 390,
  "1Month": 21 * 390,
};

const CURSOR_KEY = "chart:cursorMode";

const CURSOR_MODES: { key: CursorMode; label: string; title: string }[] = [
  {
    key: "pointer",
    label: "Pointer",
    title: "No crosshair -- an ordinary arrow, for when the lines are in the way",
  },
  {
    key: "crosshair",
    label: "Crosshair",
    title: "Crosshair follows the mouse freely",
  },
  {
    key: "magnet",
    label: "Magnet",
    title:
      "Crosshair snaps to the nearest open/high/low/close -- the one that reads an exact price off a candle instead of guessing at a few pixels per cent",
  },
];

function loadCursorMode(): CursorMode {
  try {
    const saved = getStored(CURSOR_KEY);
    return CURSOR_MODES.some((m) => m.key === saved) ? (saved as CursorMode) : "crosshair";
  } catch {
    return "crosshair";
  }
}

const CHART_TYPES: { key: ChartType; label: string; title: string }[] = [
  { key: "candles", label: "Candles", title: "Open/high/low/close candles" },
  {
    key: "line",
    label: "Line",
    title: "Closing price only -- the shape of the move without the wicks",
  },
];

export function ChartWidget({
  symbol,
  focus,
  onClearFocus,
  onSelectSymbol,
  pinned = false,
  initialTimeframe,
  onTimeframeChange,
  chartId = "chart",
}: ChartWidgetProps) {
  // An OCC symbol: the chart shows the contract's premium, not a stock.
  // Memoized on the symbol: a fresh object per render would give the
  // premium levels (and so CandleChart's price lines) a new identity on
  // every trade tick.
  const contract = useMemo(() => (symbol ? parseOcc(symbol) : null), [symbol]);
  // A symbol (or option contract) dragged from a scanner, watchlist, order
  // or option-chain row and dropped on the chart loads it -- for the main
  // chart that is the dashboard's selection, for a pinned copy its own.
  const [dropActive, setDropActive] = useState(false);
  const dropProps = onSelectSymbol
    ? {
        onDragOver: (e: DragEvent<HTMLDivElement>) => {
          if (!isSymbolDrag(e)) return;
          e.preventDefault();
          // Not while shift is held: the browser derives "move" from that
          // modifier, and forcing "copy" against it leaves some builds with
          // no allowed operation at all, which drops the drag on the floor.
          // Shift is how a package drags its contract instead of its stock
          // (utils/dragSymbol), so that gesture has to survive the trip.
          if (!e.shiftKey) e.dataTransfer.dropEffect = "copy";
          if (!dropActive) setDropActive(true);
        },
        onDragLeave: (e: DragEvent<HTMLDivElement>) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropActive(false);
        },
        onDrop: (e: DragEvent<HTMLDivElement>) => {
          setDropActive(false);
          const dropped = readDroppedSymbol(e);
          if (!dropped) return;
          e.preventDefault();
          onSelectSymbol(dropped);
        },
      }
    : {};
  // The pinned chart's own symbol field.
  const [symbolDraft, setSymbolDraft] = useState(symbol ?? "");
  useEffect(() => setSymbolDraft(symbol ?? ""), [symbol]);
  const submitSymbol = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const next = symbolDraft.trim().toUpperCase();
    if (!next || !(TICKER_RE.test(next) || parseOcc(next))) return;
    onSelectSymbol?.(next);
  };
  // The Settings dialog's chart defaults seed a chart's own state; the
  // buttons in the chart change only this chart from then on.
  const [timeframeKey, setTimeframeKey] = useState(() => {
    const wanted = initialTimeframe ?? getSettings().defaultTimeframe;
    return TIMEFRAME_OPTIONS.some((o) => o.key === wanted) ? wanted : DEFAULT_TIMEFRAME_KEY;
  });
  const onTimeframeChangeRef = useRef(onTimeframeChange);
  onTimeframeChangeRef.current = onTimeframeChange;
  useEffect(() => {
    onTimeframeChangeRef.current?.(timeframeKey);
  }, [timeframeKey]);

  // Lines drawn by hand belong to the symbol, so every chart of it -- any
  // timeframe, any panel -- shows the same ones (utils/chartDrawings.ts).
  const drawings = useDrawings(symbol);
  const [drawTool, setDrawTool] = useState<DrawTool | null>(null);
  const onAddDrawing = useCallback(
    (drawing: NewDrawing) => {
      if (symbol) addDrawing(symbol, drawing);
    },
    [symbol],
  );
  const onRemoveDrawing = useCallback(
    (id: string) => {
      if (symbol) removeDrawing(symbol, id);
    },
    [symbol],
  );
  const onDrawToolDone = useCallback(() => setDrawTool(null), []);
  // One switch for every chart: whether the crosshair follows across the
  // charts of a symbol (utils/crosshairSync.ts).
  const crosshairSync = useCrosshairSync();
  const strat = useStrat(chartId);
  const stratSettings = useStratSettings();
  const marketStructure = structureSwitch.use(chartId);
  const structureSettings = useStructureSettings();
  const noiseAreaOn = noiseAreaSwitch.use(chartId);
  const [structureSettingsOpen, setStructureSettingsOpen] = useState(false);
  const rvol = useRvol();
  const volumeProfile = useVolumeProfileSettings();
  const [profileSettingsOpen, setProfileSettingsOpen] = useState(false);
  const [stratSettingsOpen, setStratSettingsOpen] = useState(false);

  // A pick carries the resolution that makes it legible -- a 10:35 intraday
  // entry means nothing on a daily chart, and a daily pick is a sliver on a
  // 5m one. Switching here rather than in the panel keeps the timeframe
  // control the single owner of that state, so the user can still change it
  // afterwards and stay changed.
  useEffect(() => {
    if (focus) setTimeframeKey(focus.timeframeKey);
  }, [focus]);
  const [visibleIndicators, setVisibleIndicators] = useState<Set<string>>(loadVisibleIndicators);
  const [visibleTradeLevels, setVisibleTradeLevels] = useState<Set<TradeLevelKey>>(loadVisibleTradeLevels);
  // The Levels button just opens/closes this checklist -- there's no
  // separate master on/off any more, each row owns its own visibility.
  const [levelsMenuOpen, setLevelsMenuOpen] = useState(false);
  const levelsButtonRef = useRef<HTMLDivElement | null>(null);
  // The menu itself is rendered through a portal (see below for why) and so
  // needs its own ref for the outside-click check -- it's no longer a DOM
  // descendant of levelsButtonRef.
  const levelsMenuRef = useRef<HTMLDivElement | null>(null);
  // Screen position for the portaled menu, measured off the trigger button
  // when it opens.
  const [levelsMenuPos, setLevelsMenuPos] = useState<{ top: number; left: number } | null>(null);

  function toggleIndicatorVisible(name: string) {
    setVisibleIndicators((current) => {
      const next = new Set(current);
      if (!next.delete(name)) next.add(name);
      persistLevelSet(VISIBLE_INDICATORS_KEY, next);
      return next;
    });
  }

  function toggleTradeLevel(key: TradeLevelKey) {
    setVisibleTradeLevels((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      persistLevelSet(VISIBLE_TRADE_LEVELS_KEY, next);
      return next;
    });
  }

  // Measures where to portal the menu, and closes it on an outside click or
  // Escape -- there's no other affordance to dismiss it once open.
  useEffect(() => {
    if (!levelsMenuOpen) return;
    const button = levelsButtonRef.current;
    if (button) {
      const rect = button.getBoundingClientRect();
      setLevelsMenuPos({ top: rect.bottom + 4, left: rect.left });
    }
    function handlePointerDown(e: MouseEvent) {
      const target = e.target as Node;
      if (levelsButtonRef.current?.contains(target)) return;
      if (levelsMenuRef.current?.contains(target)) return;
      setLevelsMenuOpen(false);
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setLevelsMenuOpen(false);
    }
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [levelsMenuOpen]);
  const option =
    TIMEFRAME_OPTIONS.find((o) => o.key === timeframeKey) ??
    TIMEFRAME_OPTIONS.find((o) => o.key === DEFAULT_TIMEFRAME_KEY)!;

  // Always kept live regardless of the selected timeframe: it's the source
  // for the intraday buckets below, and also drives the header's last-price
  // (which should track real trades even while looking at a Daily chart).
  // Which VWAP anchor the chart draws. Session (09:30) is the day-trading
  // convention and the default; premarket-anchored is what TradingView shows.
  // On a gapper these are genuinely different lines -- IPST 2026-08-17 closed
  // at 7.39 with the session line at 7.81 and the premarket one near 7.18.
  const [vwapFromPremarket, setVwapFromPremarket] = useState(() => getSettings().vwapAnchor === "premarket");
  // Kept across symbol and timeframe changes: how someone wants price drawn
  // is a preference, not a property of what they are looking at.
  const [chartType, setChartType] = useState<ChartType>(() => getSettings().defaultChartType);
  // Portals the whole widget to document.body and sizes it to the viewport
  // (see the return statement below) rather than rendering a second chart
  // instance in an overlay -- one CandleChart, one WS subscription, just
  // relocated in the DOM. Not persisted: fullscreen is a per-session action,
  // not a layout preference.
  const [isFullscreen, setIsFullscreen] = useState(false);
  useEffect(() => {
    if (!isFullscreen) return;
    function handleFullscreenKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setIsFullscreen(false);
    }
    document.addEventListener("keydown", handleFullscreenKeyDown);
    return () => document.removeEventListener("keydown", handleFullscreenKeyDown);
  }, [isFullscreen]);
  // Magnet by default: the chart's main job here is checking whether a
  // strategy's line sits on the level it claims, and that needs an exact
  // read rather than a free-floating one.
  const [cursorMode, setCursorModeState] = useState<CursorMode>(loadCursorMode);
  // TradingView's auto-scroll: on, every new candle snaps the chart back to
  // the newest bar; off, the chart stays wherever it was dragged.
  const [autoScroll, setAutoScroll] = useState<boolean>(() => getSettings().autoScroll);
  const [appSettings] = useSettings();
  const { palette, hollow, dark } = useChartPalette();
  const numberLocale = appSettings.numberFormat === "point" ? "en-US" : appSettings.numberFormat === "comma" ? "de-DE" : undefined;

  function setCursorMode(mode: CursorMode) {
    setCursorModeState(mode);
    try {
      setStored(CURSOR_KEY, mode);
    } catch {
      // Works for this session, just not remembered next time.
    }
  }
  // While the logged-in user has a replay session, the chart switches its
  // bars (1m/3m/5m/15m -- a 3m chart shows the 5m bars, see the
  // aggregateBars call below; the others are clean multiples of replay's native
  // 5-minute resolution via aggregateBars below) to the clipped-to-as_of
  // replay source instead of live data -- see routers/replay.py's
  // /bars/{symbol} (ReplayEngine.bars_up_to). Any symbol, not just the
  // session's own: the backend fetches a symbol outside the session on
  // first request (ReplayEngine.ensure_bars), so SPY from the watchlist
  // replays without having been named at start. Only the ranked scanner
  // rows keep the session's universe. Historical-kind timeframes (1h and up)
  // show the candles complete at the replay clock (useReplayHistory), 1h and
  // 4h with the forming one built from the 5-minute bars. They used to stay
  // live, which put today's price and levels beside the replayed day's.
  //
  // An option contract replays whenever a session is active at all: its
  // 1-minute premium bars for the replayed day come from the same
  // endpoint (app.replay.options_engine), and neither the live option
  // stream nor the live weekly/hourly bars are touched -- both would leak
  // the future into the chart.
  //
  // Trading against what's on screen needs no separate wiring here --
  // positions/orders (below) already come from Simulation Mode, whose own
  // price seam (see routers/trading_sim.py's _replay_seam) already fills
  // sim orders against this same replayed price. The chart just has to
  // show the same data the fill priced against.
  const replaySession = useReplaySession();
  const isReplaySymbol = !!symbol && !!replaySession;
  const usingReplayBars = isReplaySymbol;
  const intraday = useChartFeed(usingReplayBars ? null : symbol, option.kind === "intraday");
  // The structure as TradingView draws it with extended hours shown needs an
  // 1h or 4h chart's premarket candles too; the Strat needs them gone.
  const extendedCandles =
    (option.key === "1h" || option.key === "4h") && marketStructure && structureSettings.extendedHours && !strat && !contract;
  const historical = useHistoricalBars(
    symbol,
    option.kind === "historical" && !usingReplayBars ? (option.alpacaTimeframe ?? null) : null,
    extendedCandles,
  );
  const replay = useReplayBars(usingReplayBars ? symbol : null, replaySession?.as_of ?? null);
  const replayHistory = useReplayHistory(
    usingReplayBars && !contract ? symbol : null,
    option.kind === "historical" ? (option.alpacaTimeframe ?? null) : null,
    replaySession?.as_of ?? null,
    extendedCandles,
  );
  const replayIndicators = useReplayIndicators(
    usingReplayBars && !contract ? symbol : null,
    replaySession?.as_of ?? null,
    option.alpacaTimeframe ?? "1Min",
    extendedCandles,
  );
  // The schedule goes with the Macro Releases markers: those can only sit on
  // candles that exist, this says and draws what is still ahead.
  const releases = useReleases(
    (option.kind === "intraday" || option.key === "1h" || option.key === "4h") && visibleIndicators.has("Macro Releases"),
    replaySession?.as_of ?? null,
  );
  const noiseArea = useNoiseArea(
    noiseAreaOn && option.kind === "intraday" && !contract ? symbol : null,
    replaySession?.as_of ?? null,
  );
  // Any optionable underlying has a GEX reading now -- the backend computes
  // one on request rather than only for a fixed list. Skipped while the
  // chart shows a contract's premium: the walls belong to the underlying's
  // price axis, and asking for an OCC symbol would only buy a failed fetch.
  // Same conditional-fetch shape as isReplaySymbol/usingReplayBars above.
  const { reading: gexReading } = useGexReading(contract ? null : symbol);
  // One reading, both consumers: the chart levels and the net-GEX badge
  // below. Two hooks here would mean two round trips per symbol change.
  const gexLevels = gexLevelsFrom(gexReading);
  // The nearest expiry's own walls and the straddle-implied expected move,
  // from the same reading -- each its own entry in the Levels checklist.
  const nearGexLevels = nearGexLevelsFrom(gexReading);
  const expectedMoveLevels = expectedMoveLevelsFrom(gexReading);
  // Where the chosen delta sits on the 30-60 day expiry (Settings → Chart),
  // to hold a condor's short strikes against the walls above.
  const deltaLevels = useDeltaLevels(contract ? null : symbol, appSettings.deltaLines);
  // The Options widget's strikes and armed underlying bounds, drawn like
  // the GEX walls (see useSpreadLevels).
  const spreadLevels = useSpreadLevels(symbol);
  // Shared with SymbolInfoWidget via context rather than a second
  // useSymbolInfo(symbol) call here -- the chart marks the same news on its
  // timeline (newsMarkers below), and two hook callers would double-fetch.
  // See SymbolInfoContext for why this can't just be threaded through
  // App.tsx's memoized `widgets` object instead.
  const { symbolInfo, setHighlightedNews } = useSymbolInfoContext();
  // The name behind the ticker, next to it in the header the way a charting
  // package writes it. Only when the fetched info is for the symbol on this
  // chart: a pinned copy follows its own symbol while the context follows
  // the dashboard's, and a wrong company name is worse than none. On a
  // premium chart the name belongs to the contract's underlying.
  const companyName = useMemo(() => {
    const info = symbolInfo.info;
    const want = contract ? contract.underlying : symbol;
    if (!info || !want || info.symbol !== want) return null;
    return info.company_name;
  }, [symbolInfo.info, contract, symbol]);
  const companyTitle = useMemo(() => {
    const info = symbolInfo.info;
    if (!companyName || !info) return null;
    return [info.company_name, info.sector, info.industry].filter(Boolean).join(" · ");
  }, [companyName, symbolInfo.info]);
  // A rejected drag (wrong side of market, order already filled, trading
  // switched off, ...) needs somewhere to surface without switching to the
  // Positions tab -- same .order-rejection + Dismiss pattern TradingWidget's
  // own instantError uses. A draft (indicative) line's drag never reaches
  // here: there's no order to reject, just a ticket field to overwrite.
  // Cleared on symbol change for the same reason as highlightedNews above.
  const [dragError, setDragError] = useState<string | null>(null);
  const tradingMode = useTradingMode();
  useEffect(() => setDragError(null), [symbol]);

  // Entry/stop/target lines for whatever position is open on the symbol on
  // screen -- via context rather than a second useTrading() call, which
  // would be an independent, out-of-sync poll loop (see TradingContext).
  const {
    positions,
    orders,
    indicativeLevels: rawIndicativeLevels,
    moveStop,
    moveTarget,
    refresh: refreshTrading,
  } = useTradingContext();
  const position = positions.find((p) => p.symbol === symbol) ?? null;
  const entry = position ? num(position.avg_entry_price) : null;
  // Levels on the premium axis (option contracts only): bid/ask, the
  // session's high/low and previous close, entry multiples, intrinsic
  // value, plus the premium's own session VWAP.
  const premium = usePremiumLevels(
    contract,
    usingReplayBars ? replay.bars : intraday.bars,
    usingReplayBars ? null : intraday.quote,
    entry,
    option.kind === "intraday",
    usingReplayBars ? (replaySession?.as_of ?? null) : null,
  );
  // First time a premium chart shows, its levels start visible; after that
  // the Levels menu's own choices (persisted like every other indicator)
  // apply.
  useEffect(() => {
    if (!contract) return;
    // Remembered per name, so a level added (or renamed) later gets the
    // same first showing.
    let seeded: string[] = [];
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(PREMIUM_LEVELS_SEEDED_KEY) ?? "[]");
      // An older build stored a bare flag here; anything but a list of
      // names means "nothing seeded yet".
      seeded = Array.isArray(parsed) ? [...renamedIndicators(parsed.filter((n): n is string => typeof n === "string"))] : [];
    } catch {
      seeded = [];
    }
    const fresh = PREMIUM_LEVEL_NAMES.filter((name) => !seeded.includes(name));
    if (fresh.length === 0) return;
    try {
      localStorage.setItem(PREMIUM_LEVELS_SEEDED_KEY, JSON.stringify([...seeded, ...fresh]));
    } catch {
      return;
    }
    setVisibleIndicators((current) => {
      const next = new Set(current);
      for (const name of fresh) next.add(name);
      persistLevelSet(VISIBLE_INDICATORS_KEY, next);
      return next;
    });
  }, [contract]);
  useEffect(() => {
    let seeded: string[];
    try {
      seeded = JSON.parse(localStorage.getItem(GEX_LEVELS_SEEDED_KEY) ?? "[]") as string[];
    } catch {
      seeded = [];
    }
    const fresh = GEX_LEVEL_NAMES.filter((name) => !seeded.includes(name));
    if (fresh.length === 0) return;
    try {
      localStorage.setItem(GEX_LEVELS_SEEDED_KEY, JSON.stringify([...seeded, ...fresh]));
    } catch {
      return;
    }
    // Only for a checklist from before these existed; without one,
    // DEFAULT_VISIBLE_INDICATORS decides.
    if (getStored(VISIBLE_INDICATORS_KEY) === null) return;
    setVisibleIndicators((current) => {
      const next = new Set(current);
      for (const name of fresh) next.add(name);
      persistLevelSet(VISIBLE_INDICATORS_KEY, next);
      return next;
    });
  }, []);
  const exits = position ? exitsForPosition(position, orders) : null;
  const positionSide: "long" | "short" = position?.side === "short" ? "short" : "long";
  // Memoized on the extracted primitives, not on `positions`/`orders`
  // directly: those get new array/object identities on every poll tick even
  // when nothing for this symbol changed, and an unstable identity here would
  // make CandleChart tear down and rebuild its price lines just as often.
  const positionLevels = useMemo<PositionLevels | null>(() => {
    if (!position || entry == null) return null;
    return { side: positionSide, entry, stop: exits?.stopLoss ?? null, target: exits?.takeProfit ?? null };
  }, [position, entry, positionSide, exits?.stopLoss, exits?.takeProfit]);

  // Working orders on the contract shown by the premium chart, as dashed
  // lines at their limits. Equity charts draw their exits via
  // positionLevels instead; a stock's resting entry orders stay off the
  // chart as before.
  const contractOrders = useMemo(
    () => (contract ? orders.filter((o) => o.symbol === symbol) : []),
    [contract, orders, symbol],
  );
  const orderLevelsKey = contractOrders.map((o) => `${o.id}:${o.side}:${o.qty}:${o.limit_price}`).join("|");
  // Premium-trigger bounds on the contract, reported by the ContractTicket
  // (which owns the trigger poll); reset with the symbol.
  const [triggerLevels, setTriggerLevels] = useState<OrderLevel[]>([]);
  useEffect(() => setTriggerLevels([]), [symbol]);
  // Stops and targets of option positions on this symbol's price, armed or
  // still on the ticket (see ExitLine).
  const { exits: optionExits } = useSpreadLevelsContext();
  const exitLevels = useMemo<OrderLevel[]>(
    () =>
      optionExits
        .filter((line) => line.symbol === symbol)
        .map((line) => ({
          price: line.price,
          side: "sell",
          title: line.title,
          color: line.role === "stop" ? positionStopColor() : line.role === "target" ? positionTargetColor() : FLIP_COLOR,
          onDrag: async (price) => {
            const refusal = await line.onDrag(price);
            setDragError(refusal);
            return refusal === null;
          },
        })),
    [optionExits, symbol],
  );
  const orderLevels = useMemo<OrderLevel[]>(
    () => [
      ...contractOrders.flatMap((o) => {
        const price = Number(o.limit_price);
        if (!Number.isFinite(price) || price <= 0) return [];
        const side: "buy" | "sell" = o.side === "sell" ? "sell" : "buy";
        return [{ price, side, title: `${side === "buy" ? "Buy" : "Sell"} ${o.qty ?? ""}`.trim() }];
      }),
      ...triggerLevels,
      ...exitLevels,
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [orderLevelsKey, triggerLevels, exitLevels],
  );

  // What the chart actually draws -- each field nulled out when its Levels
  // checkbox is unchecked, independent of whether the position itself has
  // that value.
  const visiblePositionLevels = useMemo<PositionLevels | null>(() => {
    if (!positionLevels) return null;
    return {
      side: positionLevels.side,
      entry: visibleTradeLevels.has("entry") ? positionLevels.entry : null,
      stop: visibleTradeLevels.has("stop") ? positionLevels.stop : null,
      target: visibleTradeLevels.has("target") ? positionLevels.target : null,
    };
  }, [positionLevels, visibleTradeLevels]);

  // The order ticket's own draft entry/stop/target, for the same symbol on
  // screen -- refused (not just filtered) when the symbol doesn't match, so
  // switching charts never leaves a stale draft floating over an unrelated
  // stock while OrderTicket's own effects catch up. Reuses the Levels
  // dropdown's own entry/stop/target checkboxes -- one mental model for
  // "is this level showing," real or draft.
  const visibleIndicativeLevels = useMemo<PositionLevels | null>(() => {
    if (!rawIndicativeLevels || rawIndicativeLevels.symbol !== symbol) return null;
    return {
      side: rawIndicativeLevels.side,
      entry: visibleTradeLevels.has("entry") ? rawIndicativeLevels.entry : null,
      stop: visibleTradeLevels.has("stop") ? rawIndicativeLevels.stop : null,
      target: visibleTradeLevels.has("target") ? rawIndicativeLevels.target : null,
    };
  }, [rawIndicativeLevels, symbol, visibleTradeLevels]);

  // Committed on drop, not memoized: CandleChart reads these through a ref
  // it keeps current every render (see onMovePositionLevelRef there), not
  // through its effect dependency arrays, specifically so a fresh function
  // identity here -- unavoidable anyway, since moveStop/moveTarget are new
  // functions on every render of useTrading() -- doesn't tear down and
  // rebuild the chart's price lines on every poll tick.
  const onMovePositionLevel = symbol
    ? async (field: "stop" | "target", price: number): Promise<boolean> => {
        // A drag is a one-gesture write. Real money asks for the typed
        // confirmation instead -- the Positions tab has it.
        if (tradingMode.mode === "live") {
          setDragError("Live mode: move stops and targets from the Positions tab, with confirmation.");
          return false;
        }
        const orderId = field === "stop" ? exits?.stopOrderId : exits?.targetOrderId;
        if (!orderId) return false;
        const move = field === "stop" ? moveStop : moveTarget;
        try {
          await move(orderId, symbol, price);
          return true;
        } catch (err: unknown) {
          setDragError(err instanceof Error ? err.message : String(err));
          return false;
        }
      }
    : undefined;

  // No order to reject here -- just writes the new price into the ticket
  // that published these levels (see IndicativeLevels.onDragStop/
  // onDragTarget). Guarded on the symbol match even though a mismatched
  // draft never has a line to drag in the first place (visibleIndicativeLevels
  // is null then), for the same belt-and-suspenders reason that memo is.
  const onMoveIndicativeLevel =
    rawIndicativeLevels && rawIndicativeLevels.symbol === symbol
      ? (field: "stop" | "target", price: number) => {
          if (field === "stop") rawIndicativeLevels.onDragStop?.(price);
          else rawIndicativeLevels.onDragTarget?.(price);
        }
      : undefined;

  // Stories behind the 📰 pin the user clicked, shown in a popover over the
  // chart -- the Symbol Info widget also highlights them, but in the dock
  // it may be a background tab or closed, so the chart shows them itself.
  const [openNews, setOpenNews] = useState<number[] | null>(null);
  useEffect(() => setOpenNews(null), [symbol]);
  useEffect(() => {
    if (!openNews) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenNews(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [openNews]);
  // The scheduled releases clicked in the chart (unix seconds).
  const [openReleases, setOpenReleases] = useState<number[]>([]);
  useEffect(() => setOpenReleases([]), [symbol]);
  const closeReleases = useCallback(() => setOpenReleases([]), []);
  const onReleaseClick = useCallback((times: number[]) => {
    setOpenNews(null);
    setOpenReleases(times);
  }, []);
  const onNewsClick = useCallback(
    (times: number[]) => {
      setHighlightedNews(times);
      setOpenNews(times);
    },
    [setHighlightedNews],
  );
  const openStories = useMemo(() => {
    if (!openNews || !symbolInfo.info || symbolInfo.info.symbol !== symbol) return [];
    const wanted = new Set(openNews);
    return symbolInfo.info.news.filter((item) => wanted.has(Math.floor(Date.parse(item.published_at) / 1000)));
  }, [openNews, symbolInfo.info, symbol]);

  // The shared symbol info is the dashboard's selected symbol's; a pinned
  // copy showing something else must not pin that symbol's stories.
  const newsMarkers = useMemo(
    () =>
      symbolInfo.info && symbolInfo.info.symbol === symbol
        ? symbolInfo.info.news
            .map((item) => ({
              time: Math.floor(Date.parse(item.published_at) / 1000),
              headline: item.headline,
            }))
            .filter((item) => Number.isFinite(item.time))
        : [],
    [symbolInfo.info, symbol],
  );

  // An hour chart's newest candles, kept up by the minute feed (by the
  // replayed bars in a replay). A premium chart polls its own.
  const historyHeld = usingReplayBars ? replayHistory.bars : historical.bars;
  const newestBars = usingReplayBars ? replay.bars : intraday.bars;
  const historicalBars = useMemo(
    () =>
      contract || option.kind !== "historical"
        ? historyHeld
        : withLiveCandles(historyHeld, newestBars, option.alpacaTimeframe ?? "", extendedCandles),
    [historyHeld, newestBars, contract, option, extendedCandles],
  );
  const historicalVwap = useMemo(() => historicalBars.map(() => null), [historicalBars]);
  // Its own memo: a new list has CandleChart redraw every price line, and
  // the candles above change with every trade.
  const historyIndicators = usingReplayBars ? replayIndicators.indicators : historical.indicators;
  const historicalIndicators = useMemo(
    () =>
      historyIndicators.filter(
        (i) => i.kind === "level" || i.kind === "series" || i.kind === "oscillator" || i.kind === "marker",
      ),
    [historyIndicators],
  );

  const aggregated = useMemo(() => {
    if (option.kind === "intraday") {
      if (usingReplayBars) {
        // VWAP/indicators come from a separate fetch (useReplayIndicators)
        // rather than replay.bars itself -- see
        // routers/replay.py's /indicators/{symbol}. They're computed at
        // 5-minute resolution (replay's native bar size, not live's
        // 1-minute), so an EMA here reads slower than its live counterpart
        // at the same nominal length; still no historical NBBO quotes, so
        // spread-derived indicators remain unavailable either way.
        // A stock replays from 5-minute bars, so a candle size that does not
        // divide into them (3m) shows them as they are rather than cutting
        // each one into a misdated 3-minute bucket. A contract replays from
        // 1-minute bars and takes any size.
        const minutes = option.minutes ?? 1;
        return aggregateBars(
          replay.bars,
          contract ? premium.vwap : vwapFromPremarket ? replayIndicators.vwapPremarket : replayIndicators.vwap,
          contract || minutes === 1 || minutes % 5 === 0 ? minutes : 5,
          contract ? [] : replayIndicators.indicators,
        );
      }
      return aggregateBars(
        intraday.bars,
        // A contract's VWAP is computed here from its bars (the option
        // stream carries none); it has no premarket, so one anchor only.
        contract ? premium.vwap : vwapFromPremarket ? intraday.vwapPremarket : intraday.vwap,
        option.minutes ?? 1,
        intraday.indicators,
      );
    }
    // This timeframe's *own* indicators, not the intraday feed's. Reusing
    // the minute feed's list here meant the backend's per-timeframe gating
    // never reached the chart at all: a weekly view still drew the daily
    // range, because those lines came from the 1Min request rather than
    // from the weekly one that had already dropped them.
    //
    // Lines and oscillators come through too: the backend computes them from
    // this timeframe's own bars (ctx.chart_bars), one point per candle, so
    // they line up with what is drawn -- no resolution mismatch for
    // aggregateBars to paper over. The minute-only ones (VWAP) are gated off
    // server-side by their MAX_TIMEFRAME. Markers come through too: the chart
    // pins each to the candle containing its moment (see CandleChart), so a
    // release or an entry lands on the right hour or day.
    //
    // aggregateBars at one minute leaves the candles alone and works out
    // the lines with a formula (Bollinger, RSI) from them, live one included.
    return aggregateBars(historicalBars, historicalVwap, 1, historicalIndicators);
  }, [
    option,
    usingReplayBars,
    replay.bars,
    replayIndicators.vwap,
    replayIndicators.vwapPremarket,
    replayIndicators.indicators,
    intraday.bars,
    intraday.vwap,
    intraday.vwapPremarket,
    vwapFromPremarket,
    intraday.indicators,
    contract,
    premium.vwap,
    historicalBars,
    historicalVwap,
    historicalIndicators,
  ]);

  // Markers that are a rule over an outside series (the 10-year's sharp
  // moves) are worked out here, against whatever candles ended up on
  // screen: a 2 bp move is news on a 15m candle and noise on a daily one.
  const candleMinutes = option.minutes ?? CANDLE_MINUTES[option.alpacaTimeframe ?? ""] ?? 1;
  // The three moving averages are the reader's, not the server's: lengths,
  // kind and colours from Settings, computed over the candles on screen so
  // a 20 is twenty of *these* candles at any timeframe.
  const maLines = appSettings.movingAverages;
  const displayed = useMemo(
    () => ({
      ...aggregated,
      indicators: applyMovingAverages(
        deriveMarkers(aggregated.indicators, aggregated.bars, candleMinutes),
        aggregated.bars,
        maLines,
      ),
    }),
    [aggregated, candleMinutes, maLines],
  );

  // gexLevels folded in here, not just at the CandleChart prop, so the
  // Levels-checklist below (which also maps over this same list) can offer
  // it as a toggle -- both call sites have to see one consistent array.
  // EMA of the premium over the displayed (aggregated) bars, so it lines
  // up with the candles at any timeframe.
  const premiumSeries = usePremiumSeries(contract, displayed.bars);
  const indicatorsWithGex = useMemo(() => {
    const extra = [
      gexLevels,
      nearGexLevels,
      expectedMoveLevels,
      deltaLevels,
      spreadLevels,
      ...premium.levels,
      premiumSeries,
    ].filter(
      (i): i is NonNullable<typeof i> => i !== null,
    );
    return extra.length > 0 ? [...displayed.indicators, ...extra] : displayed.indicators;
  }, [
    displayed.indicators,
    gexLevels,
    nearGexLevels,
    expectedMoveLevels,
    deltaLevels,
    spreadLevels,
    premium.levels,
    premiumSeries,
  ]);
  // Memoized rather than filtered inline at the prop: CandleChart's
  // indicators effect tears down and rebuilds every price line whenever
  // this reference changes, and this component re-renders on every trade
  // tick -- several times a second -- so an inline filter had it rebuilding
  // the lines that often, with a drag in progress liable to be interrupted
  // by the rebuild.
  const chartIndicators = useMemo(
    () => indicatorsWithGex.filter((i) => visibleIndicators.has(i.name)),
    [indicatorsWithGex, visibleIndicators],
  );

  // Prefers the finer-grained live feed's own latest tick over the
  // (possibly coarser-aggregated) displayed series, same as before replay
  // existed. While replaying, the finest source is the 5-minute bars.
  const lastPrice =
    newestBars[newestBars.length - 1]?.c ??
    displayed.bars[displayed.bars.length - 1]?.c ??
    null;

  const activeFeed = option.kind === "intraday" ? (usingReplayBars ? replay : intraday) : usingReplayBars ? replayHistory : historical;
  const noBarsYet =
    option.kind === "intraday" && !activeFeed.loading && activeFeed.bars.length === 0 && !activeFeed.error;
  const noHistoricalData =
    option.kind === "historical" &&
    !activeFeed.loading &&
    activeFeed.bars.length === 0 &&
    !activeFeed.error;

  // Built as a value rather than returned directly, so fullscreen can
  // portal this exact tree to document.body instead of mounting a second
  // copy of it (see the return statement below) -- one CandleChart, one WS
  // subscription, regardless of where in the DOM it currently renders.
  const content = (
    <div
      className={`widget chart-widget${isFullscreen ? " chart-widget-fullscreen" : ""}${dropActive ? " drop-target" : ""}`}
      {...dropProps}
    >
      <div className="widget-header">
        <div className="chart-toolbar">
          {/* Ticker above, the name it stands for beneath -- two lines so a
              long company name is readable in a narrow panel instead of
              being cut to "Oracle Co…" beside the symbol. */}
          <div className="chart-identity">
            {pinned ? (
              <form className="chart-symbol-form" onSubmit={submitSymbol}>
                <input
                  type="text"
                  value={symbolDraft}
                  placeholder="Symbol"
                  spellCheck={false}
                  autoCapitalize="characters"
                  onChange={(e) => setSymbolDraft(e.target.value.toUpperCase())}
                  title="This chart is pinned: type a symbol (or an option contract) and press Enter, or drop a row from a scanner. It does not follow the scanner's selection."
                />
                <span className="chart-pinned-badge">pinned</span>
                {contract && symbol && <span className="symbol">{formatLeg(symbol)}</span>}
              </form>
            ) : (
              <span className="symbol" title={contract ? `${symbol} -- option premium` : undefined}>
                {contract && symbol ? formatLeg(symbol) : (symbol ?? "Select a symbol")}
              </span>
            )}
            {companyName && (
              <span className="chart-company" title={companyTitle ?? undefined}>
                {companyName}
              </span>
            )}
          </div>
          {contract && (
            <span className="chart-premium-badge" title="This chart shows the option's premium per share; the underlying's levels are not drawn here">
              premium
            </span>
          )}
          {contract && onSelectSymbol && (
            <button
              type="button"
              className="timeframe-button"
              onClick={() => onSelectSymbol(contract.underlying)}
              title={`Back to the ${contract.underlying} stock chart`}
            >
              {contract.underlying} ↗
            </button>
          )}
          {lastPrice != null && <span className="last-price">{formatPrice(lastPrice)}</span>}
          {contract && intraday.quote && (
            <span
              className="chart-quote"
              title={`Bid ${intraday.quote.bid ?? "—"} × ${intraday.quote.bid_size ?? "—"} · Ask ${intraday.quote.ask ?? "—"} × ${intraday.quote.ask_size ?? "—"} (live)`}
            >
              {intraday.quote.bid?.toFixed(2) ?? "—"} / {intraday.quote.ask?.toFixed(2) ?? "—"}
            </span>
          )}
          {usingReplayBars && replaySession && (
            <span
              className="replay-chart-badge"
              title={`Showing replayed bars as of ${formatDateTime(replaySession.as_of)} -- not live`}
            >
              REPLAY
            </span>
          )}
        </div>
        <div className="chart-toolbar">
          <ToolbarSelect
            ariaLabel="Chart timeframe"
            title="Chart timeframe"
            value={timeframeKey}
            // Grouped by kind: the intraday ones are built live from the
            // minute feed and carry VWAP, the rest are fetched history.
            options={TIMEFRAME_OPTIONS.map((opt) => ({ key: opt.key, label: opt.label, group: opt.kind }))}
            onChange={(key) => {
              setTimeframeKey(key);
              // A focused pick/trade otherwise keeps re-scrolling back to
              // itself on every live tick once the new timeframe's bars
              // start arriving (see CandleChart's focus-scroll effect) --
              // picking a timeframe here is manual control the same way
              // selectSymbol's own comment already treats picking a
              // symbol another way, so it lets go of the focus too.
              onClearFocus?.();
            }}
          />
          <div className="timeframe-selector" role="group" aria-label="Chart type">
            {CHART_TYPES.map((type) => (
              <button
                key={type.key}
                type="button"
                className="timeframe-button"
                aria-pressed={chartType === type.key}
                onClick={() => setChartType(type.key)}
                title={type.title}
              >
                {type.label}
              </button>
            ))}
          </div>
          <ToolbarSelect
            ariaLabel="Cursor"
            value={cursorMode}
            options={CURSOR_MODES}
            onChange={setCursorMode}
          />
          <button
            type="button"
            className="timeframe-button"
            aria-pressed={crosshairSync}
            onClick={() => setCrosshairSync(!crosshairSync)}
            title={
              crosshairSync
                ? "Crosshair sync on: hovering this chart shows the same moment and price on every other chart of this symbol, on any timeframe. Click to switch off (for every chart)."
                : "Crosshair sync off: each chart keeps its crosshair to itself. Click to show it on every chart of the same symbol."
            }
          >
            ⌖ Sync
          </button>
          <div className="chart-type-toggle">
            <button
              type="button"
              className="timeframe-button"
              aria-pressed={autoScroll}
              onClick={() => setAutoScroll(!autoScroll)}
              title={
                autoScroll
                  ? "Auto-scroll on: every new candle brings the chart back to the newest bar. Click to switch off and scroll freely."
                  : "Auto-scroll off: the chart stays wherever you drag it. Click to jump back to the newest bar and follow it again."
              }
            >
              Auto
            </button>
          </div>
          {option.kind === "intraday" && (
            <button
              type="button"
              className="vwap-legend"
              aria-pressed={!contract && vwapFromPremarket}
              onClick={() => {
                if (!contract) setVwapFromPremarket((v) => !v);
              }}
              title={
                contract
                  ? "Session VWAP of the premium, from the contract's own bars (options have no premarket)."
                  : vwapFromPremarket
                    ? "VWAP anchored at the premarket open, counting every print (what TradingView draws). Click for the 09:30 session anchor."
                    : "VWAP anchored at the 09:30 session open, premarket excluded. Click to anchor at the premarket open instead."
              }
            >
              <span className="vwap-swatch" /> VWAP {!contract && vwapFromPremarket ? "(pre)" : "(session)"}
            </button>
          )}
          {gexReading && (
            <span
              className="gex-net-badge"
              style={{ color: gexReading.net_gex >= 0 ? palette.up : palette.down }}
              title={`Net dealer gamma exposure -- see the GEX Plan widget for what this regime tends to mean. ${netGexRankSentence(gexReading.net_gex_rank)}`}
            >
              Net GEX {gexReading.net_gex >= 0 ? "+" : "-"}${(Math.abs(gexReading.net_gex) / 1e9).toFixed(2)}B
              {gexReading.net_gex_rank?.rank && ` · ${gexReading.net_gex_rank.rank.percent.toFixed(0)} %`}
            </span>
          )}
          {gexReading?.expected_move && (
            <span
              className="gex-net-badge"
              style={{ color: EXPECTED_MOVE_COLOR }}
              title={`Expected move to ${gexReading.expected_move.expiry}: the at-the-money straddle's mid (${gexReading.expected_move.straddle_mid.toFixed(2)} at the ${gexReading.expected_move.strike} strike) -- what the option market prices as the average absolute move. One sigma (68% of outcomes) is ±${gexReading.expected_move.one_sigma.toFixed(2)}. Drawn as the EM lines.`}
            >
              EM {gexReading.expected_move.dte === 0 ? "0DTE" : `${gexReading.expected_move.dte}d`} ±
              {gexReading.expected_move.move.toFixed(2)}
            </span>
          )}
          <div className="timeframe-selector" role="group" aria-label="Drawing tools">
            <button
              type="button"
              className="timeframe-button"
              aria-pressed={drawTool === "hline"}
              disabled={!symbol}
              onClick={() => setDrawTool((t) => (t === "hline" ? null : "hline"))}
              title="Horizontal line: click the chart at the price. It shows on every timeframe of this symbol. Click a line to select it, Delete removes it, Esc puts the tool down."
            >
              ―
            </button>
            <button
              type="button"
              className="timeframe-button"
              aria-pressed={drawTool === "trend"}
              disabled={!symbol}
              onClick={() => setDrawTool((t) => (t === "trend" ? null : "trend"))}
              title="Trend line: click its start, then its end. It shows on every timeframe of this symbol, at the same times and prices. Click a line to select it, Delete removes it, Esc cancels."
            >
              ╱
            </button>
            {drawings.length > 0 && (
              <button
                type="button"
                className="timeframe-button"
                onClick={() => {
                  if (symbol && window.confirm(`Remove all ${drawings.length} drawn line(s) on ${symbol}, on every timeframe?`)) {
                    clearDrawings(symbol);
                  }
                }}
                title={`Remove every line drawn on ${symbol ?? "this symbol"} (${drawings.length})`}
              >
                ✕ {drawings.length}
              </button>
            )}
          </div>
          <div className="levels-dropdown" ref={levelsButtonRef}>
            <button
              type="button"
              className="timeframe-button"
              aria-expanded={levelsMenuOpen}
              onClick={() => setLevelsMenuOpen((v) => !v)}
              title="Choose which indicator and trade levels are drawn on the chart"
            >
              Levels ▾
            </button>
          </div>
          {levelsMenuOpen &&
            levelsMenuPos &&
            createPortal(
              // Portalled to <body> rather than positioned relative to
              // .levels-dropdown: react-grid-layout positions every widget
              // with a CSS transform, which makes the widget the containing
              // block for anything positioned inside it, and .widget itself
              // clips overflow -- so an absolutely-positioned menu renders
              // but gets cut off at the widget's own edge (see Modal.tsx,
              // which hit the identical bug).
              <div
                className="levels-menu"
                role="menu"
                ref={levelsMenuRef}
                // Down to the bottom of the screen at most, scrolling beyond:
                // the indicator list is taller than an iPad held landscape.
                style={{ top: levelsMenuPos.top, left: levelsMenuPos.left, maxHeight: `calc(100dvh - ${levelsMenuPos.top + 8}px)` }}
              >
                <div className="levels-menu-row">
                  <label
                    className="levels-menu-item"
                    title={
                      "The Strat on this chart, drawn as The Strat [LuxAlgo] on TradingView: a 2 coloured up / down, a 1 its wick, a 3 its range outlined, the number under a candle that closed up or over one that closed down, and at each pivot low / high the numbers around it (|-2|3|2|). Intraday: regular session only." +
                      (chartType === "line" ? " Not drawn on the line chart." : "")
                    }
                  >
                    <input type="checkbox" checked={strat} onChange={() => setStrat(chartId, !strat)} />
                    <span
                      className="indicator-swatch"
                      style={{ background: `linear-gradient(90deg, ${stratSettings.upColor} 50%, ${stratSettings.downColor} 50%)` }}
                    />
                    The Strat
                  </label>
                  <button
                    type="button"
                    className="levels-menu-gear"
                    title="The Strat's settings: pivot length, what is drawn, colours"
                    aria-label="The Strat settings"
                    onClick={() => {
                      setLevelsMenuOpen(false);
                      setStratSettingsOpen(true);
                    }}
                  >
                    ⚙
                  </button>
                </div>
                <div className="levels-menu-row">
                  <label
                    className="levels-menu-item"
                    title="Market structure on this chart, by the rules of Smart Money Concepts [LuxAlgo]: a close through the last swing high or low with the trend (BOS) or against it (CHoCH), solid for the large swings and dashed for the small ones, with the order blocks and fair value gaps not yet traded through, equal highs and lows, and the strong and weak high and low. On a candle still forming a break can vanish again until it closes."
                  >
                    <input
                      type="checkbox"
                      checked={marketStructure}
                      onChange={() => structureSwitch.set(chartId, !marketStructure)}
                    />
                    <span className="indicator-swatch" style={{ background: "#3179f5" }} />
                    Structure (BOS, CHoCH)
                  </label>
                  <button
                    type="button"
                    className="levels-menu-gear"
                    title="Market structure settings: swing and internal, order blocks, fair value gaps, equal highs / lows, extended hours, swing length"
                    aria-label="Market structure settings"
                    onClick={() => {
                      setLevelsMenuOpen(false);
                      setStructureSettingsOpen(true);
                    }}
                  >
                    ⚙
                  </button>
                </div>
                <label
                  className="levels-menu-item"
                  title="Noise area momentum on this chart, by the rules of Zarattini, Aziz and Barbon (2024), on 1m to 15m: the violet zone is how far price usually strays from the open by that time of day (last 14 sessions). Every full and half hour from 10:00 ET the rules are long above it and the VWAP, short below both, otherwise out; closed at the bell. Over ten years QQQ kept about 10% a year after costs, SPY 3% and nothing since 2024 (Analytics, Backtest). Other symbols are not tested."
                >
                  <input type="checkbox" checked={noiseAreaOn} onChange={() => noiseAreaSwitch.set(chartId, !noiseAreaOn)} />
                  <span className="indicator-swatch" style={{ background: "#7c3aed" }} />
                  Noise Area (QQQ)
                </label>
                <label
                  className="levels-menu-item"
                  title={`RVOL per candle, as TradingView's Relative Volume at Time: each volume column against the average of the last ${RVOL_LOOKBACK} at the same time of day (daily and up: the last ${RVOL_LOOKBACK} candles). Faint below 0.5×, ordinary around 1×, darker from 1.5×, solid from 2.5×; the value of the candle under the crosshair shows over the volume. A candle still forming reads low until it closes.`}
                >
                  <input type="checkbox" checked={rvol} onChange={() => setRvol(!rvol)} />
                  <span className="indicator-swatch" style={{ background: "var(--text-secondary)" }} />
                  RVOL (volume)
                </label>
                <div className="levels-menu-row">
                  <label
                    className="levels-menu-item"
                    title="Volume profile, as TradingView's Session / Visible Range Volume Profile: the volume traded at each price, the value area (70% of it) in blue, the POC (the price with the most) as a red line. Per session or for the candles on screen -- see ⚙."
                  >
                    <input
                      type="checkbox"
                      checked={volumeProfile.on}
                      onChange={() => setVolumeProfileSettings({ ...volumeProfile, on: !volumeProfile.on })}
                    />
                    <span className="indicator-swatch" style={{ background: "rgba(41, 98, 255, 0.6)" }} />
                    Volume Profile
                  </label>
                  <button
                    type="button"
                    className="levels-menu-gear"
                    title="Volume profile settings: session or visible range, rows, value area, width"
                    aria-label="Volume Profile settings"
                    onClick={() => {
                      setLevelsMenuOpen(false);
                      setProfileSettingsOpen(true);
                    }}
                  >
                    ⚙
                  </button>
                </div>
                {indicatorsWithGex.length > 0 && <div className="levels-menu-divider" />}
                {indicatorsWithGex.map((indicator) => (
                  <label
                    key={indicator.name}
                    className={indicator.error ? "levels-menu-item failed" : "levels-menu-item"}
                    title={
                      indicator.error
                        ? `${indicator.name} failed: ${indicator.error}`
                        : labelLegend(indicator.name, Object.keys(indicator.series))
                    }
                  >
                    <input
                      type="checkbox"
                      checked={!indicator.error && visibleIndicators.has(indicator.name)}
                      disabled={!!indicator.error}
                      onChange={() => toggleIndicatorVisible(indicator.name)}
                    />
                    <span
                      className="indicator-swatch"
                      style={{
                        background: indicator.error
                          ? "#d1242f"
                          : Object.values(indicator.colors ?? {})[0] ?? "#888",
                      }}
                    />
                    {indicator.error ? `${indicator.name} ✕` : indicator.name}
                  </label>
                ))}
                {(position || visibleIndicativeLevels) && (
                  <>
                    <div className="levels-menu-divider" />
                    {tradeLevelItems().map((item) => (
                      <label key={item.key} className="levels-menu-item">
                        <input
                          type="checkbox"
                          checked={visibleTradeLevels.has(item.key)}
                          onChange={() => toggleTradeLevel(item.key)}
                        />
                        <span className="indicator-swatch" style={{ background: item.color }} />
                        {item.label}
                      </label>
                    ))}
                  </>
                )}
              </div>,
              document.body,
            )}
          <button
            type="button"
            className="timeframe-button"
            aria-pressed={isFullscreen}
            onClick={() => setIsFullscreen((v) => !v)}
            title={isFullscreen ? "Exit fullscreen (Esc)" : "Fullscreen (Esc to exit)"}
          >
            {isFullscreen ? "⤡" : "⤢"}
          </button>
        </div>
      </div>
      {dragError && (
        <div className="order-rejection" role="status">
          {dragError}{" "}
          <button type="button" className="row-action" onClick={() => setDragError(null)}>
            Dismiss
          </button>
        </div>
      )}
      {contract && symbol && (
        <ContractTicket
          symbol={symbol}
          contract={contract}
          mode={tradingMode.mode}
          lastPrice={lastPrice}
          position={position}
          orders={contractOrders}
          onSubmitted={refreshTrading}
          onTriggerLevels={setTriggerLevels}
        />
      )}
      <div className="widget-body">
        {!symbol ? (
          <div className="widget-empty">
            {pinned ? "Type a symbol above, or drop one from a scanner or the watchlist." : "Click a symbol in a scanner to load its chart."}
          </div>
        ) : activeFeed.error ? (
          <div className="widget-error">{activeFeed.error}</div>
        ) : activeFeed.loading && displayed.bars.length === 0 ? (
          <div className="widget-empty">Loading {symbol}…</div>
        ) : isIndex(symbol) ? (
          <div className="widget-empty">
            {`No chart for ${symbol}: Alpaca serves no index bars, only its options. The level shown in the watchlist is read from the option quotes; for a chart of the S&P 500 open SPY.`}
          </div>
        ) : noBarsYet ? (
          <div className="widget-empty">
            {usingReplayBars
              ? `No bars for ${symbol} yet at this point in the replay.`
              : `No trades printed for ${symbol} yet today. Premarket volume is thin — this fills in once trades start (most reliably at 9:30 ET open).`}
          </div>
        ) : noHistoricalData ? (
          <div className="widget-empty">No {option.label} history available for {symbol}.</div>
        ) : (
          <CandleChart
            bars={displayed.bars}
            chartType={chartType}
            vwap={displayed.vwap}
            indicators={chartIndicators}
            positionLevels={visiblePositionLevels}
            indicativeLevels={visibleIndicativeLevels}
            orderLevels={orderLevels}
            onMovePositionLevel={onMovePositionLevel}
            onMoveIndicativeLevel={onMoveIndicativeLevel}
            cursorMode={cursorMode}
            autoScroll={autoScroll}
            // Session tinting only where a bar sits inside one session --
            // a 4h candle at 08:00 spans the open, on daily and coarser charts
            // the distinction does not exist.
            shadeSessions={(option.kind === "intraday" || (extendedCandles && option.key === "1h")) && appSettings.sessionShading}
            palette={palette}
            hollowCandles={hollow}
            dark={dark}
            locale={numberLocale}
            // Only honour the focus while it still refers to the symbol on
            // screen; a stale one would drag the chart to an unrelated time
            // after the user clicks a different row.
            focusTime={focus && focus.symbol === symbol ? focus.time : null}
            focusTrade={focus && focus.symbol === symbol ? (focus.trade ?? null) : null}
            // News markers only where a bar is finer than a session: the
            // list covers the last few days, so on daily+ charts every
            // story would pile onto the newest one or two candles. And
            // none while replaying: the headlines are today's, the bars
            // end at the replay clock, so every story is "newer than the
            // last bar" and clamps to it -- a pin that walks forward one
            // candle per tick, about news the replayed day never had.
            news={option.kind === "intraday" && !usingReplayBars ? newsMarkers : []}
            onNewsClick={onNewsClick}
            onReleaseClick={onReleaseClick}
            drawings={drawings}
            drawTool={drawTool}
            onAddDrawing={onAddDrawing}
            onRemoveDrawing={onRemoveDrawing}
            onDrawToolDone={onDrawToolDone}
            crosshairSyncSymbol={crosshairSync ? symbol : null}
            strat={strat}
            stratSettings={stratSettings}
            marketStructure={marketStructure}
            structureSettings={structureSettings}
            noiseArea={noiseArea}
            releases={releases}
            releasesPlaceable={option.kind === "intraday"}
            releasesPast={contract !== null}
            rvol={rvol}
            volumeProfile={volumeProfile}
            profileSourceBars={option.kind === "intraday" ? (usingReplayBars ? replay.bars : intraday.bars) : undefined}
            profileSessions={option.kind === "intraday" || option.key === "1h" || option.key === "4h"}
            profileRthOnly={option.kind === "intraday" && volumeProfile.rthOnly}
            rvolByTime={option.kind === "intraday" || option.key === "1h" || option.key === "4h"}
            stratRthOnly={option.kind === "intraday"}
          />
        )}
        {openReleases.length > 0 && symbol && (
          <ReleasePopover
            // Its own window beside the news of the same candle, not over it.
            besideNews={openStories.length > 0}
            symbol={symbol}
            times={openReleases}
            replayAsOf={replaySession?.as_of ?? null}
            onClose={closeReleases}
          />
        )}
        {openStories.length > 0 && (
          <div
            className={`chart-news-popover${openReleases.length > 0 ? " below" : ""}`}
            role="dialog"
            aria-label="News at this bar"
          >
            <div className="chart-news-popover-header">
              <strong>
                {openStories.length === 1 ? "News" : `${openStories.length} stories`} ·{" "}
                {formatClock(openStories[0].published_at)}
              </strong>
              <button type="button" className="row-action" onClick={() => setOpenNews(null)} title="Close (Esc)">
                ✕
              </button>
            </div>
            {openStories.map((item) => (
              <div key={`${item.published_at}:${item.headline}`} className="chart-news-story">
                {item.url ? (
                  <a href={item.url} target="_blank" rel="noreferrer" className="symbol-news-headline">
                    {item.headline}
                  </a>
                ) : (
                  <span className="symbol-news-headline">{item.headline}</span>
                )}
                <span className="symbol-news-source">
                  — {item.source} · {newsAge(item.published_at)}
                </span>
                {item.summary && <p className="chart-news-summary">{item.summary}</p>}
              </div>
            ))}
          </div>
        )}
      </div>
      <StratSettingsDialog open={stratSettingsOpen} onClose={() => setStratSettingsOpen(false)} />
      <StructureSettingsDialog open={structureSettingsOpen} onClose={() => setStructureSettingsOpen(false)} />
      <VolumeProfileDialog open={profileSettingsOpen} onClose={() => setProfileSettingsOpen(false)} />
    </div>
  );

  return isFullscreen
    ? createPortal(<div className="chart-fullscreen-backdrop">{content}</div>, document.body)
    : content;
}
