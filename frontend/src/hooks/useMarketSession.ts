import { useEffect, useState } from "react";

import { getSession } from "../api/http";

export interface MarketSession {
  session: string;
  /** When the session next changes and to what (NYSE calendar: holidays,
   * half days), or null until the first answer. */
  nextChange: { at: Date; session: string } | null;
}

export function useMarketSession(pollMs = 30_000): MarketSession {
  const [state, setState] = useState<MarketSession>({ session: "closed", nextChange: null });

  useEffect(() => {
    let cancelled = false;
    // Asked again a second after the change itself, so the badge flips on
    // the bell rather than up to a poll interval later.
    let atChange: ReturnType<typeof setTimeout> | undefined;

    const fetchSession = () => {
      getSession()
        .then((res) => {
          if (cancelled) return;
          const next = res.next_change ? { at: new Date(res.next_change.at), session: res.next_change.session } : null;
          setState({ session: res.session, nextChange: next });
          clearTimeout(atChange);
          if (next) {
            const wait = next.at.getTime() - Date.now() + 1000;
            if (wait > 0 && wait < pollMs) atChange = setTimeout(fetchSession, wait);
          }
        })
        .catch(() => {});
    };

    fetchSession();
    const interval = setInterval(fetchSession, pollMs);
    return () => {
      cancelled = true;
      clearInterval(interval);
      clearTimeout(atChange);
    };
  }, [pollMs]);

  return state;
}
