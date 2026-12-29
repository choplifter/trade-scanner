/**
 * The hour the levels on every chart belong to. The server measures them on
 * completed hourly candles, so they change once an hour; all charts fetch
 * them anew at the same moment, or two charts of one symbol would show two
 * states of the same levels under different names.
 *
 * The change comes a little after the full hour: the server keeps hourly
 * candles for three minutes, and an answer from before the hour must have
 * expired by then.
 */
const LAG_MS = 3.5 * 60_000;
const HOUR_MS = 60 * 60_000;
const CHECK_MS = 15_000;

export function levelsHourAt(nowMs: number): number {
  return Math.floor((nowMs - LAG_MS) / HOUR_MS);
}

let hour = levelsHourAt(Date.now());
let timer: number | null = null;
const listeners = new Set<() => void>();

/** Nothing while the tab is hidden; it catches up when shown again. */
function check(): void {
  if (document.hidden) return;
  const now = levelsHourAt(Date.now());
  if (now === hour) return;
  hour = now;
  listeners.forEach((listener) => listener());
}

export function levelsHour(): number {
  return hour;
}

export function subscribeLevelsHour(listener: () => void): () => void {
  if (listeners.size === 0) {
    hour = levelsHourAt(Date.now());
    timer = window.setInterval(check, CHECK_MS);
    document.addEventListener("visibilitychange", check);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    if (timer != null) window.clearInterval(timer);
    timer = null;
    document.removeEventListener("visibilitychange", check);
  };
}
