import { useEffect, useMemo, useState } from "react";

import { getFirstTrades } from "../api/options";
import { untradedAt } from "../utils/untraded";
import { useReplaySession } from "./useReplaySession";

const NONE: ReadonlySet<string> = new Set();

/** Expiries without a single trade yet at the replayed moment. Empty outside
 * a replay and until the day's trades are in: nothing is greyed on a guess. */
export function useUntradedExpiries(symbol: string | null, enabled: boolean): ReadonlySet<string> {
  const asOf = useReplaySession()?.as_of ?? null;
  const day = asOf?.slice(0, 10) ?? null;
  const key = enabled && symbol && day ? `${symbol}|${day}` : null;
  const [held, setHeld] = useState<{ key: string; first: Record<string, string | null> } | null>(null);
  useEffect(() => {
    if (!key || !symbol) return;
    let cancelled = false;
    getFirstTrades(symbol)
      .then((res) => {
        if (!cancelled) setHeld({ key, first: res.first_trades });
      })
      // The strip stays as it is; the chain itself says when it is empty.
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [key, symbol]);
  const list = held && held.key === key && asOf ? untradedAt(held.first, asOf).join(",") : "";
  return useMemo(() => (list ? new Set(list.split(",")) : NONE), [list]);
}
