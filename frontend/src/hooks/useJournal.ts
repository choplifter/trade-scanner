import { useCallback, useEffect, useMemo, useState } from "react";

import { getJournalEntries, getTrades, saveJournalEntry, setJournalHidden } from "../api/http";
import { getClosedSpreads } from "../api/options";
import type { JournalEntry } from "../types/journal";
import type { ClosedSpread } from "../types/options";
import type { Trade } from "../types/trading";
import { journalRows, tradesSignature, type JournalRow } from "../utils/journalRows";
import { useTradingMode } from "./useTradingMode";

interface JournalState {
  rows: JournalRow[];
  loading: boolean;
  error: string | null;
  saveEntry: (tradeId: string, body: { note: string; rating: number | null; tags: string[] }) => Promise<void>;
  setHidden: (tradeId: string, hidden: boolean) => Promise<void>;
}

/** How often to look for a newly closed trade; the Trades tab's cadence. */
const POLL_MS = 15_000;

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
    let shown: string | null = null;
    let busy = true;
    setLoading(true);
    setError(null);
    // Only the trades are asked for each time; the spreads, which cost the
    // broker another round, once those have changed.
    const poll = async () => {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const { trades: latest } = await getTrades("all");
        const signature = tradesSignature(latest);
        if (cancelled || signature === shown) return;
        const spreadsRes = await getClosedSpreads("all").catch(() => null);
        if (cancelled) return;
        setTrades(latest);
        setError(null);
        // Without the spreads, `shown` stays behind and the next poll retries.
        if (spreadsRes) {
          setSpreads(spreadsRes.spreads);
          shown = signature;
        }
      } catch {
        // What is on screen stays right; the next poll tries again.
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => void poll(), POLL_MS);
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
        if (spreadsRes) shown = tradesSignature(tradesRes.trades);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load journal");
      })
      .finally(() => {
        busy = false;
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      clearInterval(timer);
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
