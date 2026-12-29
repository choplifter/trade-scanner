import { perChartSwitch } from "./perChartSwitch";
import { formatClock } from "./time";

/** One session of the noise area rules, from the server
 * (backend app/scanners/noise_area_study.py, chart_view). Unix seconds. */
export interface NoiseSession {
  open: number;
  close: number;
  /** The zone at every full and half hour from 10:00 ET, known from the open. */
  steps: { t: number; lower: number; upper: number }[];
  /** Where the rules changed the position: 1 long, -1 short, 0 flat. */
  turns: { t: number; side: number; price: number }[];
  /** The last check decided so far. */
  checked: number | null;
}

export interface NoiseArea {
  sessions: NoiseSession[];
  /** The moment the answer stands for: the clock's, or the replay's. */
  asOf: number;
}

export const noiseAreaSwitch = perChartSwitch("chart:noiseAreaCharts");

/** Whether a check is due that the answer does not have yet: its last
 * 5-minute candle can reach the feed a few seconds late. */
export function checkOverdue(sessions: NoiseSession[], now: number): boolean {
  const last = sessions[sessions.length - 1];
  if (!last || now >= last.close) return false;
  return last.steps.some((s) => s.t <= now && now - s.t < 120 && s.t > (last.checked ?? 0));
}

const NAMES: Record<number, string> = { 1: "Long", [-1]: "Short" };

/** What each change of the position is marked with: the result of the trade
 * it ended, and the new side. */
export function turnLabels(turns: NoiseSession["turns"]): string[] {
  return turns.map((turn, i) => {
    const before = turns[i - 1];
    const parts: string[] = [];
    if (before?.side) {
      const pct = ((turn.price - before.price) / before.price) * 100 * before.side;
      parts.push(`${pct >= 0 ? "+" : "−"}${Math.abs(pct).toFixed(2)}%`);
    }
    if (turn.side) parts.push(NAMES[turn.side]);
    return parts.join(" → ");
  });
}

/** Where the rules stand and what the next check looks for, while a session
 * is running. */
export function noiseNote({ sessions, asOf }: NoiseArea): string | null {
  const last = sessions[sessions.length - 1];
  if (!last || asOf >= last.close) return null;
  const turn = last.turns[last.turns.length - 1];
  const state = turn?.side ? `${NAMES[turn.side]} since ${formatClock(turn.t * 1000)}` : "Flat";
  const next = last.steps.find((s) => s.t > (last.checked ?? 0) && s.t > asOf);
  if (!next) return `Noise Area: ${state} · ${turn?.side ? `out at the close, ${formatClock(last.close * 1000)}` : "no check left today"}`;
  const [low, high] = [next.lower.toFixed(2), next.upper.toFixed(2)];
  const rule =
    turn?.side === 1
      ? `out below ${high} or the VWAP`
      : turn?.side === -1
        ? `out above ${low} or the VWAP`
        : `long above ${high}, short below ${low}, VWAP agreeing`;
  return `Noise Area: ${state} · next check ${formatClock(next.t * 1000)}: ${rule}`;
}
