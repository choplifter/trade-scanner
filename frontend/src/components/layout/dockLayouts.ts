import { useSyncExternalStore } from "react";

import type { DockviewApi, SerializedDockview } from "dockview-react";

import { getStored, setStored, subscribeRemote } from "../../api/prefs";
import { DEVICE_CLASS, layoutKey } from "../../utils/deviceClass";
import { WIDGET_TITLES, type DockWidgetId, type PanelParams } from "./dockShared";
import { layoutIntact } from "./layoutIntact";

type Direction = "left" | "right" | "above" | "below" | "within";

export function addWidgetPanel(
  api: DockviewApi,
  id: DockWidgetId,
  position?: { referencePanel: DockWidgetId; direction: Direction },
  size?: { width?: number; height?: number },
) {
  api.addPanel({
    id,
    component: "widget",
    params: { widgetId: id } satisfies PanelParams,
    title: WIDGET_TITLES[id],
    ...(position ? { position } : {}),
    ...(size?.width ? { initialWidth: size.width } : {}),
    ...(size?.height ? { initialHeight: size.height } : {}),
  } satisfies Parameters<DockviewApi["addPanel"]>[0]);
}

/** Builds a default arrangement roughly mirroring panels mode's layout
 * (scanner+chart+trading/watchlist across the top, analytics widgets
 * tabbed together below) -- the starting point for a first-ever mount, or
 * whenever nothing usable is saved. */
export function buildDefaultLayout(api: DockviewApi) {
  if (DEVICE_CLASS === "tablet") {
    buildTabletDefault(api);
    return;
  }
  addWidgetPanel(api, "scanner");
  addWidgetPanel(api, "chart", { referencePanel: "scanner", direction: "right" });
  addWidgetPanel(api, "trading", { referencePanel: "chart", direction: "right" });
  addWidgetPanel(api, "watchlist", { referencePanel: "trading", direction: "below" });
  addWidgetPanel(api, "symbol_info", { referencePanel: "scanner", direction: "below" });
  addWidgetPanel(api, "news_feed", { referencePanel: "symbol_info", direction: "within" });
  addWidgetPanel(api, "ideas", { referencePanel: "symbol_info", direction: "below" });
  addWidgetPanel(api, "benchmark", { referencePanel: "ideas", direction: "within" });
  addWidgetPanel(api, "history", { referencePanel: "ideas", direction: "within" });
  addWidgetPanel(api, "gex_plan", { referencePanel: "ideas", direction: "within" });
  addWidgetPanel(api, "replay", { referencePanel: "ideas", direction: "within" });
  addWidgetPanel(api, "trade_journal", { referencePanel: "ideas", direction: "within" });
  addWidgetPanel(api, "options", { referencePanel: "trading", direction: "within" });
  addWidgetPanel(api, "earnings", { referencePanel: "ideas", direction: "within" });
}

/** The same widgets on an iPad: two columns of tabs instead of six groups,
 * so every widget gets a usable width -- the lists on the left, what a
 * symbol opens (chart, chain and ticket, the rest) on the right. */
function buildTabletDefault(api: DockviewApi) {
  addWidgetPanel(api, "watchlist");
  for (const id of ["scanner", "symbol_info", "news_feed", "ideas", "earnings"] as const) {
    addWidgetPanel(api, id, { referencePanel: "watchlist", direction: "within" });
  }
  api.getPanel("watchlist")?.api.setActive();
  addWidgetPanel(api, "chart", { referencePanel: "watchlist", direction: "right" }, { width: share(api, "width", 0.7) });
  for (const id of ["options", "trading", "gex_plan", "benchmark", "history", "replay", "trade_journal"] as const) {
    addWidgetPanel(api, id, { referencePanel: "chart", direction: "within" });
  }
  api.getPanel("chart")?.api.setActive();
}

/** Share of the dock's width or height, for a new group's initial size. */
function share(api: DockviewApi, axis: "width" | "height", fraction: number): number {
  return Math.round((axis === "width" ? api.width : api.height) * fraction);
}

/** Finding something to write: the screener large on the left, the name
 * it turns up on the chart and in the chain beside it. */
function buildScreening(api: DockviewApi) {
  addWidgetPanel(api, "options_screener");
  addWidgetPanel(api, "watchlist", { referencePanel: "options_screener", direction: "within" });
  addWidgetPanel(api, "earnings", { referencePanel: "options_screener", direction: "within" });
  api.getPanel("options_screener")?.api.setActive();
  addWidgetPanel(
    api,
    "chart",
    { referencePanel: "options_screener", direction: "right" },
    { width: share(api, "width", 0.45) },
  );
  addWidgetPanel(api, "symbol_info", { referencePanel: "chart", direction: "within" });
  api.getPanel("chart")?.api.setActive();
  addWidgetPanel(api, "options", { referencePanel: "chart", direction: "below" }, { height: share(api, "height", 0.55) });
}

/** Building and watching a position: the chain and ticket on the right,
 * its risk chart large under the price chart, the open spreads below the
 * ticket. */
function buildTrading(api: DockviewApi) {
  addWidgetPanel(api, "chart");
  addWidgetPanel(api, "options", { referencePanel: "chart", direction: "right" }, { width: share(api, "width", 0.55) });
  addWidgetPanel(api, "options_risk", { referencePanel: "chart", direction: "below" }, { height: share(api, "height", 0.45) });
  addWidgetPanel(api, "options_spreads", { referencePanel: "options", direction: "below" }, { height: share(api, "height", 0.35) });
  addWidgetPanel(api, "trading", { referencePanel: "options_spreads", direction: "within" });
  addWidgetPanel(api, "watchlist", { referencePanel: "options_spreads", direction: "within" });
  api.getPanel("options_spreads")?.api.setActive();
}

/** The day's expiry: intraday chart with the gamma levels beside it, the
 * chain and ticket, the risk chart and what is already open in view. */
function buildZeroDte(api: DockviewApi) {
  addWidgetPanel(api, "chart");
  addWidgetPanel(api, "options", { referencePanel: "chart", direction: "right" }, { width: share(api, "width", 0.5) });
  addWidgetPanel(api, "options_risk", { referencePanel: "chart", direction: "below" }, { height: share(api, "height", 0.4) });
  addWidgetPanel(api, "options_spreads", { referencePanel: "options_risk", direction: "right" });
  addWidgetPanel(api, "gex_plan", { referencePanel: "options", direction: "below" }, { height: share(api, "height", 0.3) });
  addWidgetPanel(api, "news_feed", { referencePanel: "gex_plan", direction: "within" });
  api.getPanel("gex_plan")?.api.setActive();
}

/** Top-down analysis: the same symbol on three timeframes side by side,
 * the lines drawn on one showing on all three; the watchlist and scanner
 * beside them to change the symbol, the Strat on every timeframe under
 * those. */
function buildAnalysis(api: DockviewApi) {
  addWidgetPanel(api, "watchlist");
  addWidgetPanel(api, "scanner", { referencePanel: "watchlist", direction: "within" });
  api.getPanel("watchlist")?.api.setActive();
  addWidgetPanel(api, "strat_mtf", { referencePanel: "watchlist", direction: "below" }, { height: share(api, "height", 0.32) });
  addWidgetPanel(api, "analysis_1", { referencePanel: "watchlist", direction: "right" }, { width: share(api, "width", 0.85) });
  addWidgetPanel(api, "analysis_2", { referencePanel: "analysis_1", direction: "right" }, { width: share(api, "width", 0.57) });
  addWidgetPanel(api, "analysis_3", { referencePanel: "analysis_2", direction: "right" }, { width: share(api, "width", 0.28) });
}

/** The market at a glance: six charts of their own symbols, three across
 * and two down -- two across and three down on an iPad, where a third of
 * the width is too narrow for a chart. */
function buildMarket(api: DockviewApi) {
  const columns: DockWidgetId[][] =
    DEVICE_CLASS === "tablet"
      ? [
          ["market_1", "market_3", "market_5"],
          ["market_2", "market_4", "market_6"],
        ]
      : [
          ["market_1", "market_4"],
          ["market_2", "market_5"],
          ["market_3", "market_6"],
        ];
  columns.forEach(([top], c) => {
    if (c === 0) addWidgetPanel(api, top);
    else {
      // What is left of the width once the columns before it have theirs.
      const width = share(api, "width", (columns.length - c) / columns.length);
      addWidgetPanel(api, top, { referencePanel: columns[c - 1][0], direction: "right" }, { width });
    }
  });
  for (const column of columns) {
    column.slice(1).forEach((id, i) => {
      const height = share(api, "height", (column.length - 1 - i) / column.length);
      addWidgetPanel(api, id, { referencePanel: column[i], direction: "below" }, { height });
    });
  }
}

export interface BuiltInProfile {
  name: string;
  title: string;
  build: (api: DockviewApi) => void;
}

export const BUILT_IN_PROFILES: readonly BuiltInProfile[] = [
  { name: "Standard", title: "Every widget, the way the dock starts out", build: buildDefaultLayout },
  {
    name: "Screening",
    title: "Options screener large, the chart and the chain of the name it turns up beside it",
    build: buildScreening,
  },
  {
    name: "Trading",
    title: "Chain and ticket, the risk chart large under the price chart, open spreads in view",
    build: buildTrading,
  },
  {
    name: "0DTE",
    title: "Intraday chart, GEX plan, chain and ticket, risk chart and open spreads at once",
    build: buildZeroDte,
  },
  {
    name: "Analysis",
    title: "The symbol on three timeframes side by side; a line drawn on one shows on all three",
    build: buildAnalysis,
  },
  {
    name: "Market",
    title: "Six symbols on 1h at once: SPY, QQQ, NVDA, TSLA, GOOGL, ANT -- type or drop another into any of them",
    build: buildMarket,
  },
];

// --- Named layouts --------------------------------------------------------

const PROFILES_KEY = layoutKey("layout:dock:profiles");
const PROFILES_VERSION = 1;

export interface DockProfilesState {
  /** Arrangements saved under a name; one named like a built-in replaces it. */
  saved: Record<string, SerializedDockview>;
  /** The profile last switched to or saved, for the header's label. */
  active: string | null;
}

interface StoredProfiles extends DockProfilesState {
  version: number;
}

function parse(raw: string | null): DockProfilesState {
  try {
    if (!raw) return { saved: {}, active: null };
    const parsed = JSON.parse(raw) as Partial<StoredProfiles>;
    if (parsed.version !== PROFILES_VERSION || !parsed.saved || typeof parsed.saved !== "object") {
      return { saved: {}, active: null };
    }
    return { saved: parsed.saved, active: typeof parsed.active === "string" ? parsed.active : null };
  } catch {
    return { saved: {}, active: null };
  }
}

let state: DockProfilesState = parse(getStored(PROFILES_KEY));
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

function commit(next: DockProfilesState) {
  state = next;
  setStored(PROFILES_KEY, JSON.stringify({ version: PROFILES_VERSION, ...next } satisfies StoredProfiles));
  emit();
}

/** The server's profiles plus the names only this browser had. */
export function joinProfiles(remote: DockProfilesState, own: DockProfilesState): DockProfilesState {
  return { ...remote, saved: { ...own.saved, ...remote.saved } };
}

// The person's profiles, once the server's copy arrives. Until then this is
// what was stored before anyone was known to be logged in, not their own.
subscribeRemote(PROFILES_KEY, (raw, previous) => {
  const remote = parse(raw);
  const joined = joinProfiles(remote, parse(previous));
  if (Object.keys(joined.saved).length > Object.keys(remote.saved).length) {
    commit(joined);
    return;
  }
  state = remote;
  emit();
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useDockProfiles(): DockProfilesState {
  return useSyncExternalStore(subscribe, () => state);
}

/** The dock's api, set by DockviewDashboard while it is mounted -- the
 * header's profile menu lives outside the dock. */
let dockApi: DockviewApi | null = null;
const apiListeners = new Set<() => void>();

export function registerDockApi(api: DockviewApi | null) {
  dockApi = api;
  for (const l of apiListeners) l();
}

export function useDockReady(): boolean {
  return useSyncExternalStore(
    (l) => {
      apiListeners.add(l);
      return () => {
        apiListeners.delete(l);
      };
    },
    () => dockApi !== null,
  );
}

/** Where an arrangement made with no profile active is kept on a switch. */
export const UNNAMED_PROFILE = "My layout";

/** Replaces what the dock shows with the profile's arrangement: the saved
 * one under that name, else the built-in. What was on screen is kept
 * first under the profile it came from (or UNNAMED_PROFILE), like a
 * workspace -- a switch never loses an arrangement. The dock's own
 * autosave then keeps the new one as the working layout. */
export function applyProfile(name: string): boolean {
  const api = dockApi;
  if (!api) return false;
  const builtIn = BUILT_IN_PROFILES.find((p) => p.name === name);
  if (!state.saved[name] && !builtIn) return false;
  const shown = api.toJSON();
  if (layoutIntact(shown) && state.active !== name) {
    state = { ...state, saved: { ...state.saved, [state.active ?? UNNAMED_PROFILE]: shown } };
  }
  api.clear();
  build(api, name);
  commit({ ...state, active: name });
  return true;
}

/** The arrangement called `name` into an empty dock: the saved one, else the
 * built-in, else the default. */
function build(api: DockviewApi, name: string | null) {
  const saved = name === null ? undefined : state.saved[name];
  if (layoutIntact(saved)) {
    try {
      api.fromJSON(saved);
      if (api.panels.length > 0) return;
    } catch (err) {
      console.error(`Dock profile "${name}" could not be restored`, err);
    }
    api.clear();
  }
  (BUILT_IN_PROFILES.find((p) => p.name === name)?.build ?? buildDefaultLayout)(api);
}

/** Without a working layout to restore: the profile it was last on. */
export function buildFallback(api: DockviewApi) {
  build(api, state.active);
}

/** Stores what the dock shows now under `name` (replacing one of that name). */
export function saveProfile(name: string): boolean {
  const api = dockApi;
  const trimmed = name.trim();
  if (!api || !trimmed) return false;
  const shown = api.toJSON();
  if (!layoutIntact(shown)) return false;
  commit({ saved: { ...state.saved, [trimmed]: shown }, active: trimmed });
  return true;
}

/** Forgets a saved profile; a built-in of that name comes back as built. */
export function deleteProfile(name: string) {
  if (!(name in state.saved)) return;
  const saved = { ...state.saved };
  delete saved[name];
  commit({ saved, active: state.active === name ? null : state.active });
}

/** The dock was reset or rearranged into no profile in particular. */
export function clearActiveProfile() {
  if (state.active !== null) commit({ ...state, active: null });
}

/** The widgets with no open panel, published by the dock for the header's
 * "+ Widget" menu. */
let closedIds: readonly DockWidgetId[] = [];
const closedListeners = new Set<() => void>();

export function publishClosedIds(ids: readonly DockWidgetId[]) {
  if (ids.length === closedIds.length && ids.every((id, i) => id === closedIds[i])) return;
  closedIds = ids;
  for (const l of closedListeners) l();
}

export function useClosedDockIds(): readonly DockWidgetId[] {
  return useSyncExternalStore(
    (l) => {
      closedListeners.add(l);
      return () => {
        closedListeners.delete(l);
      };
    },
    () => closedIds,
  );
}

/** Opens a closed widget again. No position: Dockview's own default
 * placement -- there is no single right spot in an arrangement the user
 * may have rebuilt since. */
export function reopenWidget(id: DockWidgetId): boolean {
  if (!dockApi) return false;
  addWidgetPanel(dockApi, id);
  return true;
}
