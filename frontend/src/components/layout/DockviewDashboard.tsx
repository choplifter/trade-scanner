import { useContext, useEffect, useMemo, useState } from "react";
import type { MutableRefObject, ReactNode } from "react";

import { DockviewReact, themeDark, themeLight } from "dockview-react";
import type {
  DockviewReadyEvent,
  IDockviewHeaderActionsProps,
  IDockviewPanelProps,
  SerializedDockview,
} from "dockview-react";
import "dockview-react/dist/styles/dockview.css";

import { getStored, setStored, subscribeRemote } from "../../api/prefs";
import { layoutKey } from "../../utils/deviceClass";
import { ChartCopyPanel } from "./ChartCopyPanel";
import { DockTab } from "./DockTab";
import { buildDefaultLayout, buildFallback, clearActiveProfile, publishClosedIds, registerDockApi } from "./dockLayouts";
import { layoutIntact } from "./layoutIntact";
import { DOCK_WIDGET_IDS, DockContext, DockPanelApiContext, type DockWidgetId, type PanelParams } from "./dockShared";
import { useEffectiveDark } from "../../hooks/useSettings";

type DockviewApi = DockviewReadyEvent["api"];

interface DockviewDashboardProps {
  /** Widget elements by stable id. Same object DashboardGrid/ResizablePanels
   * render from -- build it memoized in the caller so a re-render can't
   * remount a widget (see WidgetId's docs for what that breaks). */
  widgets: Record<DockWidgetId, ReactNode>;
  /** The dashboard's current underlying symbol -- what a chart copy opened
   * from a tab's context menu starts pinned to. */
  selectedSymbol: string | null;
  /** Filled in once the dock is ready with a function that restores the
   * default arrangement (the header's Reset button calls it). A ref rather
   * than state so the toggle can call it without re-rendering the dock. */
  resetRef?: MutableRefObject<(() => void) | null>;
}

/** See DockContext (dockShared.ts) for why panels read the widget record
 * from context. A copy (context menu -> "Open in new window") renders a
 * second instance: for the chart a ChartCopyPanel pinned to its own
 * symbol, for anything else the same element again. */
function WidgetPanel(props: IDockviewPanelProps<PanelParams>) {
  const dock = useContext(DockContext);
  const { widgetId, copy, symbol } = props.params;
  if (copy && widgetId === "chart") {
    return <ChartCopyPanel api={props.api} initialSymbol={symbol ?? null} />;
  }
  return (
    <DockPanelApiContext.Provider value={props.api}>{dock?.widgets[widgetId] ?? null}</DockPanelApiContext.Provider>
  );
}

// Stable reference (module scope, not recreated per render) -- components
// registered here are looked up by id when Dockview reads a panel's
// `component` field, not re-supplied per panel.
const COMPONENTS = { widget: WidgetPanel };

/** Rendered once per group's tab strip (top-right) -- dockview-react has no
 * default maximize button of its own, this is the
 * `rightHeaderActionsComponent` slot IDockviewReactProps exposes for
 * exactly this. `containerApi.maximizeGroup`/`exitMaximizedGroup` (rather
 * than this group's own `api.maximize()`) so this stays the single source
 * of truth other groups' maximize state is also affected by -- only one
 * group can be maximized at a time. */
function GroupHeaderActions({ group, containerApi, activePanel }: IDockviewHeaderActionsProps) {
  const [maximized, setMaximized] = useState(() => group.api.isMaximized());

  useEffect(() => {
    const disposable = containerApi.onDidMaximizedGroupChange(() => setMaximized(group.api.isMaximized()));
    return () => disposable.dispose();
  }, [group, containerApi]);

  if (!activePanel) return null; // between panels, e.g. a group closing its last tab

  return (
    <button
      type="button"
      className="dockview-header-action"
      onClick={() => (maximized ? containerApi.exitMaximizedGroup() : containerApi.maximizeGroup(activePanel))}
      title={maximized ? "Restore" : "Maximize"}
    >
      {maximized ? "🗗" : "🗖"}
    </button>
  );
}

/** Ids of the singleton widgets with an open panel -- copies never count. */
function openWidgetIds(api: DockviewApi): Set<DockWidgetId> {
  return new Set(
    api.panels.filter((p) => !(p.params as PanelParams | undefined)?.copy).map((p) => p.id as DockWidgetId),
  );
}

// Per kind of screen: an iPad keeps its own arrangement (utils/deviceClass.ts).
const DOCK_LAYOUT_KEY = layoutKey("layout:dock");
/** Bump when buildDefaultLayout's widget set changes -- same
 * discard-rather-than-migrate convention as useDashboardLayout's
 * LAYOUT_VERSION, for the same reason: a saved layout missing a newly
 * added widget (or referencing a removed one) is worse than starting over. */
// 2: added "trade_journal".
// 3: added "options", tabbed with "trading".
const DOCK_LAYOUT_VERSION = 4;
const DOCK_WRITE_DEBOUNCE_MS = 200;

interface StoredDockLayout {
  version: number;
  layout: SerializedDockview;
}

function loadDockLayout(raw = getStored(DOCK_LAYOUT_KEY)): SerializedDockview | null {
  try {
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDockLayout>;
    return parsed.version === DOCK_LAYOUT_VERSION && layoutIntact(parsed.layout) ? parsed.layout : null;
  } catch {
    // Corrupt/foreign/stale localStorage value -- fall back to the default
    // layout rather than crash the dashboard, same as useDashboardLayout's
    // loadLayout.
    return null;
  }
}

function saveDockLayout(layout: SerializedDockview) {
  try {
    // A layout with no panels, or with panels no group shows, is almost never what the user built:
    // it is what dockview is left holding after a panel component threw
    // while the saved layout was being restored (seen 2026-09-05: a stale
    // module during hot reload crashed ChartWidget, fromJSON dropped every
    // panel, and the debounced write here replaced a hand-arranged dock
    // with the empty shell). Closing the last panel by hand is the one
    // legitimate way to reach zero, and that case loses nothing by keeping
    // the previous arrangement on disk: a reload then brings it back.
    if (!layoutIntact(layout)) return;
    setStored(DOCK_LAYOUT_KEY, JSON.stringify({ version: DOCK_LAYOUT_VERSION, layout } satisfies StoredDockLayout));
  } catch {
    // Storage disabled -- the session still works, it just won't be
    // remembered next time.
  }
}

/**
 * Prototype: the dashboard's widgets hosted in `dockview-react` (VS-Code
 * style docking -- tabs, drag-to-dock/rearrange, float, maximize, close/
 * reopen, popout to a real window) instead of DashboardGrid/ResizablePanels.
 * Evaluate this against those two before deciding whether to replace either.
 *
 * Dockview-only chrome: the maximize button and reopen-a-closed-widget
 * menu below, and the tab's own right-click menu (DockTab.tsx: open a
 * second instance as a new tab, float, close).
 */
export function DockviewDashboard({ widgets, selectedSymbol, resetRef }: DockviewDashboardProps) {
  // Matches the app's own system-preference-only dark mode (see styles.css's
  // prefers-color-scheme block) -- read once, not reactive to a live OS
  // theme change, since dockview-react has no equivalent of :root
  // recomputing an @media query -- see the theme prop.
  const dark = useEffectiveDark();
  const theme = dark ? themeDark : themeLight;

  // Only set once, in onReady -- exists so the reopen menu below can call
  // addWidgetPanel outside of Dockview's own event flow.
  const [containerApi, setContainerApi] = useState<DockviewApi | null>(null);
  // Which WIDGET_IDS currently have an open panel, for the reopen menu.
  // Dockview doesn't expose this as reactive state on its own -- resynced
  // off the same onDidLayoutChange the persistence write already listens to.
  const [openIds, setOpenIds] = useState<Set<DockWidgetId>>(new Set());

  // The arrangement stored for this person arrives after the first paint
  // (api/prefs.ts hydrates once /auth/me has answered). Applying it here is
  // what carries a dock layout from one machine to another; a layout that
  // fails to restore leaves what is on screen alone.
  useEffect(() => {
    return subscribeRemote(DOCK_LAYOUT_KEY, (raw) => {
      if (!containerApi) return;
      const saved = loadDockLayout(raw);
      if (!saved) {
        // Stored broken (see layoutIntact). Once the profiles that arrive
        // with it are in, too.
        window.setTimeout(() => {
          containerApi.clear();
          buildFallback(containerApi);
        }, 0);
        return;
      }
      try {
        containerApi.fromJSON(saved);
        setOpenIds(openWidgetIds(containerApi));
      } catch (err) {
        console.error("Dock layout from the server could not be restored, keeping the current one", err);
      }
    });
  }, [containerApi]);

  const onReady = (event: DockviewReadyEvent) => {
    const saved = loadDockLayout();
    let restored = false;
    if (saved) {
      try {
        event.api.fromJSON(saved);
        restored = event.api.panels.length > 0;
      } catch (err) {
        // A component that throws during restore must not cost the layout:
        // fall back to the default for this session and leave the saved
        // arrangement on disk for the next load (saveDockLayout refuses to
        // overwrite it with an empty one).
        console.error("Dock layout restore failed, using the default layout", err);
      }
    }
    if (!restored) {
      event.api.clear();
      buildFallback(event.api);
    }
    setContainerApi(event.api);
    setOpenIds(openWidgetIds(event.api));
    if (resetRef) {
      resetRef.current = () => {
        // clear() drops every panel, group, floating and popout window;
        // the layout-change event below then persists the rebuilt default.
        event.api.clear();
        buildDefaultLayout(event.api);
        clearActiveProfile();
      };
    }

    // onDidLayoutChange fires on every add/move/resize -- the library's own
    // doc comment on the event flags it as "worth debouncing" -- same
    // WRITE_DEBOUNCE_MS reasoning as useDashboardLayout's grid persistence
    // (react-grid-layout fires just as often during a drag). openIds is
    // cheap to recompute so it isn't debounced -- only the localStorage
    // write is.
    let writeTimer: number | undefined;
    event.api.onDidLayoutChange(() => {
      setOpenIds(openWidgetIds(event.api));
      if (writeTimer !== undefined) window.clearTimeout(writeTimer);
      writeTimer = window.setTimeout(() => saveDockLayout(event.api.toJSON()), DOCK_WRITE_DEBOUNCE_MS);
    });
  };

  // The header's "+ Widget" menu lists what is closed (DockWidgetMenu) --
  // in the header rather than over the dock, where it covered the top-right
  // group's maximize button.
  useEffect(() => {
    publishClosedIds(DOCK_WIDGET_IDS.filter((id) => !openIds.has(id)));
  }, [openIds]);
  useEffect(() => () => publishClosedIds([]), []);
  // The header's layout-profile menu switches and saves through the api.
  // An effect, not onReady: StrictMode's mount-unmount-mount would
  // otherwise leave it unregistered.
  useEffect(() => {
    if (!containerApi) return;
    registerDockApi(containerApi);
    return () => registerDockApi(null);
  }, [containerApi]);
  const dockValue = useMemo(() => ({ widgets, selectedSymbol }), [widgets, selectedSymbol]);

  return (
    <DockContext.Provider value={dockValue}>
      <div className="dockview-dashboard">
        <DockviewReact
          className="dockview-root"
          theme={theme}
          onReady={onReady}
          components={COMPONENTS}
          defaultTabComponent={DockTab}
          rightHeaderActionsComponent={GroupHeaderActions}
        />
      </div>
    </DockContext.Provider>
  );
}
