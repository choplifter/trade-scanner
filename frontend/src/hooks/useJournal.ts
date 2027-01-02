import { useCallback, useEffect, useMemo, useState } from "react";

import { getJournalEntries, getTrades, saveJournalEntry, setJournalHidden } from "../api/http";
import { getClosedSpreads } from "../api/options";
import type { JournalEntry } from "../types/journal";
import type { ClosedSpread } from "../types/options";
import type { Trade } from "../types/trading";
import { journalRows, type JournalRow } from "../utils/journalRows";
import { useTradingMode } from "./useTradingMode";

interface JournalState {
  rows: JournalRow[];
  loading: boolean;
  error: string | null;
  saveEntry: (tradeId: string, body: { note: string; rating: number | null; tags: string[] }) => Promise<void>;
  setHidden: (tradeId: string, hidden: boolean) => Promise<void>;
}

/** Closed trades, a spread's legs as one, merged with this user's journal notes on them -- see
 * frontend/src/api/http.ts's getTrades/getJournalEntries. getTrades() is
 * unchanged from what TradingWidget already uses: it's already routed
 * through tradingPath() (api/tradingMode.ts), so it returns Simulation
 * Mode's per-user trades whenever that mode is active, and the one shared
 * real account's trades otherwise. `mode` is still a dependency of the
 * fetch effect below, though -- tradingPath() reads the mode singleton at
 * *call* time, so switching modes after the initial fetch would otherwise
 * leave this hook showing whichever trade list was current on mount. */
export function useJournal(): JournalState {
  const { mode } = useTradingMode();
  const [trades, setTrades] = useState<Trade[]>([]);
  const [entries, setEntries] = useState<Record<string, JournalEntry>>({});
  const [spreads, setSpreads] = useState<ClosedSpread[]>([]);
  const [hidden, setHiddenIds] = useState<ReadonlySet<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    Promise.all([
      getTrades("all"),
      getJournalEntries(),
      // Without them the legs are listed one by one, as they used to be.
      getClosedSpreads("all").catch(() => null),
    ])
      .then(([tradesRes, journalRes, spreadsRes]) => {
        if (cancelled) return;
        setTrades(tradesRes.trades);
        setEntries(journalRes.entries);
        setHiddenIds(new Set(journalRes.hidden));
        setSpreads(spreadsRes?.spreads ?? []);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load journal");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mode]);

  const saveEntry = useCallback(
    async (tradeId: string, body: { note: string; rating: number | null; tags: string[] }) => {
      const { entry } = await saveJournalEntry(tradeId, body);
      setEntries((current) => ({ ...current, [tradeId]: entry }));
    },
    [],
  );

  const setHidden = useCallback(async (tradeId: string, hide: boolean) => {
    await setJournalHidden(tradeId, hide);
    setHiddenIds((current) => {
      const next = new Set(current);
      if (hide) next.add(tradeId);
      else next.delete(tradeId);
      return next;
    });
  }, []);

  const rows = useMemo(() => journalRows(trades, spreads, entries, hidden), [trades, spreads, entries, hidden]);

  return { rows, loading, error, saveEntry, setHidden };
}
