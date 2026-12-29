import { useCallback, useEffect, useRef, useState } from "react";

import { noteHoldings } from "../api/fillSound";
import { closeSpread, createTrigger, deleteTrigger, getOptionsAccount, getSpreads, moveTrigger } from "../api/options";
import { OrderRejectedError } from "../api/http";
import { subscribeReplaySession } from "../api/replayMode";
import { subscribeBrokerChanged } from "../api/settingsDialog";
import type {
  CloseSpreadRequest,
  OptionsAccountResponse,
  OrderResponse,
  SpreadGroup,
  SpreadTotals,
  TriggerCreateRequest,
  UnderlyingTrigger,
} from "../types/options";

// Same cadence as useTrading: a slow poll, and a hot window after an
// action so the tables do not lag a fill.
const POLL_MS = 4_000;
const HOT_POLL_MS = 1_200;
const HOT_WINDOW_MS = 12_000;
const ERROR_THRESHOLD = 3;

export interface SpreadsState {
  account: OptionsAccountResponse | null;
  spreads: SpreadGroup[];
  triggers: UnderlyingTrigger[];
  /** Greeks and collateral summed over the held structures. */
  totals: SpreadTotals | null;
  loading: boolean;
  error: string | null;
  /** No Alpaca key pair for this account (backend "broker_not_connected"). */
  brokerMissing: boolean;
}

export interface SpreadsActions {
  refresh: () => void;
  afterAction: () => void;
  close: (req: CloseSpreadRequest, confirm?: string) => Promise<OrderResponse>;
  armTrigger: (req: TriggerCreateRequest, confirm?: string) => Promise<UnderlyingTrigger>;
  moveTrigger: (id: string, bounds: Partial<Pick<TriggerCreateRequest, "close_below" | "close_above" | "premium_below" | "premium_above">>) => Promise<void>;
  cancelTrigger: (id: string) => Promise<void>;
}

const EMPTY: SpreadsState = {
  account: null,
  spreads: [],
  triggers: [],
  totals: null,
  loading: true,
  error: null,
  brokerMissing: false,
};

/** Open spreads, their triggers and the options account, polled while the
 * Options widget is mounted and refetched on every replay tick (the
 * simulated book's marks move with the replay clock). `enabled` false
 * means no requests at all. */
export function useSpreads(enabled: boolean): SpreadsState & SpreadsActions {
  const [state, setState] = useState<SpreadsState>(EMPTY);
  const cancelledRef = useRef(false);
  const hotUntilRef = useRef(0);
  const failuresRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    try {
      const [account, spreads] = await Promise.all([getOptionsAccount(), getSpreads()]);
      if (cancelledRef.current) return;
      failuresRef.current = 0;
      // The option side of the fill chime: a package that arrives, grows,
      // shrinks or goes is a fill (see api/fillSound).
      noteHoldings(
        "options",
        new Map(spreads.spreads.map((g) => [g.id, `${g.qty}:${g.legs.map((l) => `${l.symbol}x${l.qty}`).join("|")}`])),
      );
      setState({
        account,
        spreads: spreads.spreads,
        triggers: spreads.triggers,
        totals: spreads.totals ?? null,
        loading: false,
        error: null,
        brokerMissing: false,
      });
    } catch (err: unknown) {
      if (cancelledRef.current) return;
      if (err instanceof OrderRejectedError && err.detail.code === "broker_not_connected") {
        failuresRef.current = 0;
        setState({ ...EMPTY, loading: false, brokerMissing: true });
        return;
      }
      failuresRef.current += 1;
      if (failuresRef.current < ERROR_THRESHOLD) return;
      setState((s) => ({ ...s, loading: false, error: err instanceof Error ? err.message : String(err) }));
    }
  }, [enabled]);

  // A key pair connected or removed in Settings → Broker: refetch at once.
  useEffect(() => subscribeBrokerChanged(() => void refresh()), [refresh]);

  useEffect(() => {
    cancelledRef.current = false;
    if (!enabled) {
      setState({ ...EMPTY, loading: false });
      return;
    }
    setState(EMPTY);
    void refresh();
    let sinceLast = 0;
    const timer = setInterval(() => {
      sinceLast += HOT_POLL_MS;
      const hot = Date.now() < hotUntilRef.current;
      if (hot || sinceLast >= POLL_MS) {
        sinceLast = 0;
        void refresh();
      }
    }, HOT_POLL_MS);
    let debounce: number | null = null;
    const unsubscribe = subscribeReplaySession(() => {
      if (debounce != null) window.clearTimeout(debounce);
      debounce = window.setTimeout(() => void refresh(), 300);
    });
    return () => {
      cancelledRef.current = true;
      clearInterval(timer);
      unsubscribe();
      if (debounce != null) window.clearTimeout(debounce);
    };
  }, [enabled, refresh]);

  const afterAction = useCallback(() => {
    hotUntilRef.current = Date.now() + HOT_WINDOW_MS;
    void refresh();
  }, [refresh]);

  return {
    ...state,
    refresh: () => void refresh(),
    afterAction,
    close: async (req, confirm) => {
      const result = await closeSpread(req, confirm);
      afterAction();
      return result;
    },
    armTrigger: async (req, confirm) => {
      const result = await createTrigger(req, confirm);
      afterAction();
      return result.trigger;
    },
    moveTrigger: async (id, bounds) => {
      const { trigger } = await moveTrigger(id, bounds);
      // Shown at once rather than with the next poll, so the dragged line
      // does not jump back in between.
      setState((s) => ({ ...s, triggers: s.triggers.map((t) => (t.id === id ? trigger : t)) }));
      afterAction();
    },
    cancelTrigger: async (id) => {
      await deleteTrigger(id);
      afterAction();
    },
  };
}
