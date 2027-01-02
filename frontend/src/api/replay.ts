/** REST calls for backend/app/routers/replay.py. Every call that returns a
 * ReplayStateResponse also updates api/replayMode.ts's singleton, so the
 * rest of the app (ReplayPanel, useReplayFeed) sees the new session state
 * without each caller having to remember to sync it manually.
 */

import type { NoiseSession } from "../utils/noiseArea";
import type { Release } from "../utils/releases";
import type { ReleaseImpact } from "../utils/releaseImpact";
import { deleteJson, getJson, patchJson, postJson } from "./http";
import { setReplaySession } from "./replayMode";
import { getTradingMode, setTradingMode } from "./tradingMode";
import type { Bar, IndicatorResult } from "../types/alpaca";
import type { ReplayStateResponse } from "../types/replay";

function sync(res: ReplayStateResponse): ReplayStateResponse {
  setReplaySession(res.session);
  return res;
}

/** Which account mode was on before a replay switched the app to
 * Simulation, so stopping can put it back. localStorage rather than a
 * variable: a session outlives page loads. Live is never restored -- a
 * page load never comes back in Live either (see api/tradingMode.ts). */
const PREVIOUS_MODE_KEY = "replay:previous-trading-mode";

/** Replay is a simulation tool: Paper and Live keep talking to the real
 * account whatever the clock says, so a chain or ticket seen next to a
 * replayed chart would be live data. Rather than explain that, a starting
 * replay puts the app into Simulation itself. */
function enterSimulationForReplay(): void {
  const current = getTradingMode();
  if (current === "simulation") return;
  try {
    localStorage.setItem(PREVIOUS_MODE_KEY, current === "live" ? "paper" : current);
  } catch {
    // Not remembered; stopping then simply leaves Simulation on.
  }
  setTradingMode("simulation");
}

function leaveSimulationAfterReplay(): void {
  let previous: string | null = null;
  try {
    previous = localStorage.getItem(PREVIOUS_MODE_KEY);
    localStorage.removeItem(PREVIOUS_MODE_KEY);
  } catch {
    return;
  }
  // Only undo what the replay did: a user who chose Simulation before or
  // during the session keeps it.
  if (previous === "paper" && getTradingMode() === "simulation") setTradingMode("paper");
}

/** `symbols` empty (or omitted) replays the real historical "stocks in
 * play" for startDate instead of a hand-picked list -- see
 * backend/app/routers/replay.py's /start and
 * ScannerHistoryStore.symbols_for_date. */
export function startReplay(
  startDate: string,
  symbols: string[] = [],
  speed = 1,
): Promise<ReplayStateResponse> {
  return postJson<ReplayStateResponse>("/replay/start", {
    symbols,
    start_date: startDate,
    speed,
  })
    .then(sync)
    .then((res) => {
      enterSimulationForReplay();
      return res;
    });
}

export function getReplayState(): Promise<ReplayStateResponse> {
  return getJson<ReplayStateResponse>("/replay/state").then(sync);
}

/** Same as getReplayState, but resolves to null instead of throwing when
 * the user has no session -- the expected, common case (most users aren't
 * replaying), used to hydrate api/replayMode.ts on mount without every
 * caller needing its own try/catch. */
export async function getReplayStateOrNull(): Promise<ReplayStateResponse | null> {
  try {
    const res = await getReplayState();
    // The backend answers 200 with `session: null` when there is none.
    if (!res.session) {
      setReplaySession(null);
      return null;
    }
    return res;
  } catch {
    setReplaySession(null);
    return null;
  }
}

export function playReplay(): Promise<ReplayStateResponse> {
  return postJson<ReplayStateResponse>("/replay/play").then(sync);
}

export function pauseReplay(): Promise<ReplayStateResponse> {
  return postJson<ReplayStateResponse>("/replay/pause").then(sync);
}

export function seekReplay(asOf: string): Promise<ReplayStateResponse> {
  return postJson<ReplayStateResponse>("/replay/seek", { as_of: asOf }).then(sync);
}

/** Moves the replay clock by one step (setReplayStepSize) -- the manual
 * counterpart to one pacing-loop tick (moved() in backend/app/replay/loop.py) --
 * and pauses, so the pacing loop doesn't immediately overwrite a step the
 * user just took. See routers/replay.py's /step. */
export function stepReplay(direction: "forward" | "backward" = "forward"): Promise<ReplayStateResponse> {
  return postJson<ReplayStateResponse>("/replay/step", { direction }).then(sync);
}

export function setReplaySpeed(speed: number): Promise<ReplayStateResponse> {
  return patchJson<ReplayStateResponse>("/replay/speed", { speed }).then(sync);
}

export function setReplayStepSize(minutes: number): Promise<ReplayStateResponse> {
  return patchJson<ReplayStateResponse>("/replay/step-size", { minutes }).then(sync);
}

/** The bars a replayed chart is built from: 1-minute ones of the last few
 * days for candles shorter than five minutes, 5-minute ones otherwise. */
export type ReplayBarMinutes = 1 | 5;

/** `symbol`'s bars clipped to the session's current as_of -- see
 * ReplayEngine.bars_up_to. The server does the clipping, not this call:
 * there's nothing here to slice a "future" bar off of even transiently. */
export function getReplayBars(symbol: string, minutes: ReplayBarMinutes = 5): Promise<{ symbol: string; bars: Bar[] }> {
  return getJson<{ symbol: string; bars: Bar[] }>(`/replay/bars/${encodeURIComponent(symbol)}?minutes=${minutes}`);
}

/** The candles of a 1Hour..1Month chart that were complete at the replay
 * clock. */
export function getReplayHistory(symbol: string, timeframe: string, extended: boolean): Promise<{ symbol: string; bars: Bar[] }> {
  return getJson<{ symbol: string; bars: Bar[] }>(
    `/replay/history/${encodeURIComponent(symbol)}?timeframe=${timeframe}${extended ? "&extended=true" : ""}`,
  );
}

/** getReleases as of the replay clock: no result before its minute. */
export function getReplayReleases(): Promise<{ releases: Release[] }> {
  return getJson<{ releases: Release[] }>("/replay/releases");
}

/** getReleaseImpact as of the replay clock. */
export function getReplayReleaseImpact(symbol: string, t: number): Promise<ReleaseImpact> {
  return getJson<ReleaseImpact>(`/replay/release-impact/${encodeURIComponent(symbol)}?t=${t}`);
}

/** getNoiseArea as of the replay clock. */
export function getReplayNoiseArea(symbol: string): Promise<{ symbol: string; sessions: NoiseSession[] }> {
  return getJson<{ symbol: string; sessions: NoiseSession[] }>(`/replay/noise-area/${encodeURIComponent(symbol)}`);
}

export interface ReplayIndicatorsResponse {
  symbol: string;
  vwap: (number | null)[];
  vwap_premarket: (number | null)[];
  indicators: IndicatorResult[];
}

/** VWAP + the same reference-line/overlay indicators the live chart draws,
 * computed against this replay session's bars -- see
 * backend/app/routers/replay.py's /indicators/{symbol}. Kept as its own
 * call rather than folded into getReplayBars: this one costs real Alpaca
 * calls for weekly/monthly/hourly bars, so it doesn't need to be refetched
 * on every clock tick as eagerly as the candles themselves. */
export function getReplayIndicators(
  symbol: string,
  timeframe = "1Min",
  extended = false,
  minutes: ReplayBarMinutes = 5,
): Promise<ReplayIndicatorsResponse> {
  return getJson<ReplayIndicatorsResponse>(
    `/replay/indicators/${encodeURIComponent(symbol)}?timeframe=${timeframe}&minutes=${minutes}${extended ? "&extended=true" : ""}`,
  );
}

export function stopReplay(): Promise<{ stopped: boolean }> {
  return deleteJson<{ stopped: boolean }>("/replay/stop").then((res) => {
    setReplaySession(null);
    leaveSimulationAfterReplay();
    return res;
  });
}
