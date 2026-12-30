import { useEffect, useMemo, useState } from "react";

import { getReleases } from "../api/http";
import { getReplayReleases } from "../api/replay";
import { releasesFor, releaseSlots, type Release, type ReleaseSlot } from "../utils/releases";

const POLL_MS = 30_000;

/** The scheduled releases around now, or around a replay clock
 * (`replayAsOf`), for a chart of `symbol`. Undefined while off; empty while loading or failed. */
export function useReleases(symbol: string | null, enabled: boolean, replayAsOf: string | null): ReleaseSlot[] | undefined {
  const [state, setState] = useState<{ releases: Release[]; asOf: number }>({ releases: [], asOf: 0 });
  const replaying = replayAsOf !== null;

  useEffect(() => {
    setState({ releases: [], asOf: 0 });
  }, [enabled, replaying]);

  useEffect(() => {
    if (!enabled || replayAsOf === null) return;
    let cancelled = false;
    getReplayReleases()
      .then((res) => {
        if (!cancelled) setState({ releases: res.releases, asOf: Date.parse(replayAsOf) / 1000 });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [enabled, replayAsOf]);

  useEffect(() => {
    if (!enabled || replaying) return;
    let cancelled = false;
    const load = () => {
      if (document.hidden) return;
      getReleases()
        .then((res) => {
          if (!cancelled) setState({ releases: res.releases, asOf: Date.now() / 1000 });
        })
        .catch(() => {});
    };
    load();
    const timer = window.setInterval(load, POLL_MS);
    document.addEventListener("visibilitychange", load);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, [enabled, replaying]);

  return useMemo(() => (enabled ? releaseSlots(releasesFor(state.releases, symbol), state.asOf) : undefined), [enabled, state, symbol]);
}
