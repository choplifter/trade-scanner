import { STRATEGY_LABELS, type ClosedSpread } from "../types/options";
import { formatStrike } from "./occ";

/** How a closed spread is named, in the Closed tab and the journal. */
export function strategyName(strategy: string): string {
  const named = (STRATEGY_LABELS as Record<string, string>)[strategy];
  if (named) return named;
  return strategy.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

/** "−773P/+771P" -- each leg's side and strike, puts before calls. */
export function strikesLabel(spread: ClosedSpread): string {
  return spread.legs.map((l) => `${l.side === "short" ? "−" : "+"}${formatStrike(l.strike)}${l.kind === "call" ? "C" : "P"}`).join("/");
}

/** "0.09 cr" / "1.20 db" -- the per-share net as a trader says it. */
export function netLabel(net: number): string {
  if (Math.abs(net) < 0.005) return "0.00";
  return `${Math.abs(net).toFixed(2)} ${net < 0 ? "cr" : "db"}`;
}
