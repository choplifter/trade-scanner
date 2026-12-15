import { useCallback, useEffect, useRef, useState } from "react";

import { getStored, setStored, subscribeRemote } from "../api/prefs";
import { layoutKey } from "../utils/deviceClass";

import type { Layout } from "react-grid-layout";

/** Which layout the dashboard is rendering: the fixed nested splitters
 * (ResizablePanels), the freely repositionable grid (DashboardGrid), or the
 * VS-Code-style docking layout (DockviewDashboard -- prototype, see its own
 * docstring). Unlike "grid", "dock" has no persisted arrangement of its own
 * (see loadMode/DashboardLayoutState below) -- it always starts from
 * DockviewDashboard's built-in default tree. */
export type LayoutMode = "panels" | "grid" | "dock";

/** Stable per-widget identity. These strings are the react-grid-layout item
 * ids *and* the React keys for the grid cells, which is the whole point:
 * ResizablePanels keys its children by array index, so reordering there
 * would remount subtrees -- destroying CandleChart's chart instance, every
 * widget's local useState, and restarting the three analytics widgets'
 * poll intervals. Keying by id means dragging only moves a cell. */
export type WidgetId =
  | "scanner"
  | "chart"
  | "ideas"
  | "benchmark"
  | "history"
  | "trading"
  | "watchlist"
  | "replay"
  | "news_feed"
  | "symbol_info"
  | "gex_plan"
  | "trade_journal"
  | "options"
  | "earnings";

/** Render order of grid cells. Deliberately constant and independent of
 * `layout` -- position comes from the layout item's x/y, never from DOM
 * order, so a drag never reorders children. */
export const WIDGET_IDS: readonly WidgetId[] = [
  "scanner",
  "chart",
  "ideas",
  "benchmark",
  "history",
  "trading",
  "watchlist",
  "replay",
  "news_feed",
  "symbol_info",
  "gex_plan",
  "trade_journal",
  "options",
  "earnings",
];

export const GRID_COLS = 12;
/** Rows the viewport is divided into. rowHeight is derived from the measured
 * container height (see DashboardGrid) rather than hardcoded, because
 * react-grid-layout's autoSize makes container height content-driven
 * (max(y+h) x rowHeight) while .app-shell is a fixed 100vh. */
export const GRID_ROWS = 12;
export const GRID_MARGIN = 8;

/** Mirrors today's ResizablePanels arrangement (App.tsx): scanner + chart
 * across the top at 65% height / 45-55% width, trading and watchlist
 * stacked in the same right-hand column, the three analytics widgets across
 * the bottom -- so switching into grid mode looks identical until you
 * actually drag something. minW/minH approximate the old minSizePx clamps.
 * `chart` is candles-only (SymbolInfoPanel is its own "symbol_info" widget
 * below, not embedded here), so its minH only needs to fit the canvas.
 *
 * The grid was already full at 12x12 when "trading" was added, so it took
 * width from the top row rather than a sixth row; "watchlist" later shared
 * that same column instead of adding a fourth row, splitting it h:4/h:4
 * with trading, which was oversized for a form at h:8 anyway. */
export const DEFAULT_LAYOUT: Layout = [
  { i: "scanner", x: 0, y: 0, w: 4, h: 8, minW: 3, minH: 3 },
  { i: "chart", x: 4, y: 0, w: 5, h: 8, minW: 3, minH: 3 },
  // minW 2, not 3: the order ticket is a narrow form, and its floor is what
  // caps how wide the scanner and chart can go in the top row.
  { i: "trading", x: 9, y: 0, w: 3, h: 4, minW: 2, minH: 3 },
  { i: "watchlist", x: 9, y: 4, w: 3, h: 4, minW: 2, minH: 2 },
  { i: "ideas", x: 0, y: 8, w: 4, h: 4, minW: 2, minH: 2 },
  { i: "benchmark", x: 4, y: 8, w: 4, h: 4, minW: 2, minH: 2 },
  { i: "history", x: 8, y: 8, w: 4, h: 4, minW: 2, minH: 2 },
  // 12x12 was already full at row y8 (4+4+4), so replay takes a new row
  // below rather than shrinking an existing widget -- full width, since
  // its own control bar + three ranked mini-tables need more than a
  // quarter-width column would give them. No chart pane of its own -- the
  // main ChartWidget shows replayed bars directly when the selected symbol
  // is part of the active session (see ChartWidget's isReplaySymbol), so
  // this widget stays table-height rather than chart-height.
  { i: "replay", x: 0, y: 12, w: 12, h: 5, minW: 4, minH: 3 },
  // Split out of ChartWidget (see the comment on `chart` above) -- shares
  // "news_feed"'s row rather than adding a 4th, since both are "about the
  // symbol on screen" content, same as they already sit stacked together
  // in panels mode's chart-column. Given the wider left slot: a company
  // profile + news list reads better with more horizontal room than the
  // one-line-per-story news feed needs.
  { i: "symbol_info", x: 0, y: 17, w: 8, h: 4, minW: 2, minH: 3 },
  // Narrower right slot alongside "symbol_info" -- a live wire still
  // needs more than the original quarter-width column would give it, but
  // less than symbol_info's profile+news content does. Unlike replay,
  // this one doesn't idle-collapse (there's always something to show
  // whenever the market's active), so it always claims this row's space.
  { i: "news_feed", x: 8, y: 17, w: 4, h: 4, minW: 4, minH: 3 },
  // New full-width row below symbol_info/news_feed's -- the active symbol's
  // name + badge + wall values + a few playbook lines need more width than
  // sharing that row's leftover space would give.
  { i: "gex_plan", x: 0, y: 21, w: 12, h: 5, minW: 4, minH: 3 },
  // Another new full-width row below gex_plan's -- a trade table with note/
  // rating/tags columns needs the same "more than a shared row" width.
  { i: "trade_journal", x: 0, y: 26, w: 12, h: 6, minW: 4, minH: 3 },
  // Full-width row below trade_journal: the option chain (13 columns) next
  // to the spread ticket needs the whole width, and the open-spreads table
  // its own rows.
  { i: "options", x: 0, y: 32, w: 12, h: 8, minW: 6, minH: 4 },
  // Full-width row below the options widget: a reporter table with an
  // expandable detail (signals, scored families, priced cards) needs the
  // whole width, same as the journal and the chain above it.
  { i: "earnings", x: 0, y: 40, w: 12, h: 6, minW: 4, minH: 3 },
];

// Per kind of screen, as the dock's (utils/deviceClass.ts).
const LAYOUT_STORAGE_KEY = layoutKey("layout:grid");
const MODE_STORAGE_KEY = layoutKey("layout:mode");
/** Bump when WIDGET_IDS or the grid geometry changes incompatibly; a stored
 * layout with a different version is discarded rather than migrated. */
// 2: briefly added a separate "screener" widget.
// 3: folded it back into "scanner" -- they're one thing now, so the id is
// gone again. isValidLayout requires every id exactly once, so both the v1
// and v2 shapes are incompatible; bumping discards a stored layout rather
// than leaving a widget invisible or an orphan id in the grid.
// 4: added "trading". isValidLayout's id check would already reject a v3
// layout on its own, so this bump is belt-and-braces -- but it keeps the
// version honest about the geometry change to the top row.
// 5: added "watchlist", reflowing the bottom row from 3 widgets to 4.
// 6: moved "watchlist" into the trading column (stacked, sharing its height)
// instead of the bottom row, which goes back to 3 widgets at w:4.
// 7: added "replay" as a new full-width row below the existing 12x12 grid.
// 8: briefly gave "replay" h:8 for a chart pane of its own.
// 9: reverted to h:5 -- the chart moved into the main ChartWidget instead
// (see ChartWidget's isReplaySymbol), so replay stays table-height.
// 10: added "news_feed" as a new full-width row below "replay".
// 11: added "symbol_info" (split out of ChartWidget), sharing "news_feed"'s
// row (narrowed from w:12 to w:8) instead of a new one; shrank "chart"'s
// minH now that it's candles-only.
// 12: swapped "symbol_info" and "news_feed"'s slots on their shared row --
// symbol_info now the wider left one (w:8), news_feed the narrower right
// one (w:4).
// 13: added "gex_plan" as a new full-width row below "symbol_info"/"news_feed".
// 14: added "trade_journal" as a new full-width row below "gex_plan".
// 15: added "options" as a new full-width row below "trade_journal".
// 16: added "earnings" as a new full-width row below "options".
const LAYOUT_VERSION = 16;
/** react-grid-layout fires onLayoutChange on every pointermove during a
 * drag, and this payload is far larger than ResizablePanels' size array --
 * so unlike that component, don't write synchronously on every change. */
const WRITE_DEBOUNCE_MS = 200;

interface StoredLayout {
  version: number;
  layout: Layout;
}

function isValidLayout(value: unknown): value is Layout {
  if (!Array.isArray(value) || value.length !== WIDGET_IDS.length) return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object") return false;
    const { i, x, y, w, h } = item as Record<string, unknown>;
    if (typeof i !== "string" || !WIDGET_IDS.includes(i as WidgetId)) return false;
    if (![x, y, w, h].every((n) => typeof n === "number" && Number.isFinite(n))) return false;
    seen.add(i);
  }
  // Every widget must be present exactly once -- a layout missing an id
  // would silently drop that widget off the dashboard.
  return seen.size === WIDGET_IDS.length;
}

/** Positions belong to the user; constraints belong to the code. A stored
 * layout carries whatever minW/minH were current when it was saved (grid
 * onLayoutChange persists full items), so without this a loosened floor
 * would never reach anyone with a saved layout -- their old clamp rides
 * along in localStorage forever. */
function withCodeOwnedConstraints(layout: Layout): Layout {
  const defaults = new Map(DEFAULT_LAYOUT.map((item) => [item.i, item]));
  return layout.map((item) => {
    const base = defaults.get(item.i);
    return base ? { ...item, minW: base.minW, minH: base.minH } : item;
  });
}

function loadLayout(raw = getStored(LAYOUT_STORAGE_KEY)): Layout {
  try {
    if (!raw) return DEFAULT_LAYOUT;
    const parsed = JSON.parse(raw) as Partial<StoredLayout>;
    if (parsed?.version === LAYOUT_VERSION && isValidLayout(parsed.layout)) {
      return withCodeOwnedConstraints(parsed.layout);
    }
  } catch {
    // Corrupt/foreign/stale localStorage value -- fall back to defaults
    // rather than crash the dashboard, same as ResizablePanels' loadSizes.
  }
  return DEFAULT_LAYOUT;
}

// Dock is the default: it is the mode actually used day to day, and a
// fresh browser should come up the way the dashboard is worked in. Panels
// and Grid stay one click away in the header and are remembered once chosen.
function loadMode(raw = getStored(MODE_STORAGE_KEY)): LayoutMode {
  try {
    return raw === "grid" || raw === "panels" ? raw : "dock";
  } catch {
    return "dock";
  }
}

export interface DashboardLayoutState {
  mode: LayoutMode;
  setMode: (mode: LayoutMode) => void;
  layout: Layout;
  setLayout: (layout: Layout) => void;
  resetLayout: () => void;
}

/**
 * Layout mode + grid arrangement, persisted to localStorage. Follows the
 * hand-rolled convention already used by useAlarms and ResizablePanels
 * (module-level `namespace:thing` keys, a load function that swallows errors
 * and returns defaults, read once via a lazy useState initializer) rather
 * than introducing a store -- with two deliberate improvements over
 * ResizablePanels: writes are wrapped in try/catch so private-browsing mode
 * can't throw, and the stored value carries a version.
 */
export function useDashboardLayout(): DashboardLayoutState {
  const [mode, setModeState] = useState<LayoutMode>(loadMode);
  const [layout, setLayoutState] = useState<Layout>(loadLayout);
  const writeTimer = useRef<number | null>(null);
  const pending = useRef<Layout | null>(null);

  const flush = useCallback(() => {
    if (writeTimer.current !== null) {
      clearTimeout(writeTimer.current);
      writeTimer.current = null;
    }
    const next = pending.current;
    if (!next) return;
    pending.current = null;
    setStored(LAYOUT_STORAGE_KEY, JSON.stringify({ version: LAYOUT_VERSION, layout: next } satisfies StoredLayout));
  }, []);

  // Don't lose the last drag if the tab closes inside the debounce window.
  useEffect(() => flush, [flush]);

  const setLayout = useCallback(
    (next: Layout) => {
      setLayoutState(next);
      pending.current = next;
      if (writeTimer.current !== null) clearTimeout(writeTimer.current);
      writeTimer.current = window.setTimeout(flush, WRITE_DEBOUNCE_MS);
    },
    [flush],
  );

  const setMode = useCallback((next: LayoutMode) => {
    setModeState(next);
    setStored(MODE_STORAGE_KEY, next);
  }, []);

  // The server's copies land after the first paint (see api/prefs.ts): the
  // arrangement this person last left, on whichever machine.
  useEffect(() => {
    const offLayout = subscribeRemote(LAYOUT_STORAGE_KEY, (raw) => setLayoutState(loadLayout(raw)));
    const offMode = subscribeRemote(MODE_STORAGE_KEY, (raw) => setModeState(loadMode(raw)));
    return () => {
      offLayout();
      offMode();
    };
  }, []);

  const resetLayout = useCallback(() => setLayout(DEFAULT_LAYOUT), [setLayout]);

  return { mode, setMode, layout, setLayout, resetLayout };
}
