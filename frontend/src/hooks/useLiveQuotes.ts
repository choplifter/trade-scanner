import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { RefObject } from "react";

import { followQuotes, getLiveQuote, subscribeLiveQuote } from "../api/optionQuotes";
import type { LiveQuote } from "../utils/liveQuote";

/** One contract's streamed bid/ask, null until something follows it. */
export function useLiveQuote(symbol: string | null): LiveQuote | null {
  const subscribe = useCallback((fn: () => void) => (symbol ? subscribeLiveQuote(symbol, fn) : () => {}), [symbol]);
  return useSyncExternalStore(subscribe, () => getLiveQuote(symbol));
}

/** Stream these contracts while mounted, and re-render on each of them. */
export function useFollowedQuotes(symbols: readonly string[]): (symbol: string) => LiveQuote | null {
  const [owner] = useState(() => ({}));
  const [, bump] = useState(0);
  const key = symbols.join(",");
  useEffect(() => {
    const list = key ? key.split(",") : [];
    followQuotes(owner, list);
    const offs = list.map((s) => subscribeLiveQuote(s, () => bump((n) => n + 1)));
    return () => {
      offs.forEach((off) => off());
      followQuotes(owner, []);
    };
  }, [key, owner]);
  return getLiveQuote;
}

/** Stream the contracts of the table rows currently on screen in `box`:
 * rows carry them in `data-contracts`. `rowsKey` names the set of rows. A
 * chain in a hidden tab has none on screen and so streams nothing. */
export function useFollowVisibleRows(box: RefObject<HTMLElement | null>, rowsKey: string, enabled: boolean): void {
  const ownerRef = useRef({});
  useEffect(() => {
    const root = box.current;
    const owner = ownerRef.current;
    if (!enabled || !root) return;
    const visible = new Set<Element>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) visible.add(e.target);
          else visible.delete(e.target);
        }
        followQuotes(owner, [...visible].flatMap((el) => (el as HTMLElement).dataset.contracts?.split(",") ?? []));
      },
      // A few rows beyond either edge, so a short scroll finds them live.
      { root, rootMargin: "80px 0px" },
    );
    root.querySelectorAll("tr[data-contracts]").forEach((row) => observer.observe(row));
    return () => {
      observer.disconnect();
      followQuotes(owner, []);
    };
  }, [box, rowsKey, enabled]);
}
