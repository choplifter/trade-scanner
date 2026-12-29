import type { Payoff } from "../types/options";
import { positionPnl } from "./blackScholes";

export type ExitRole = "stop" | "target";
export type ExitField = "close_below" | "close_above";

/** What closing at `price` of the underlying would come to, valued at the
 * payoff's own moment with implied volatility unchanged, and whether that is
 * a loss or a gain against closing right now. Null without a priced payoff. */
export function exitAt(payoff: Payoff | null, price: number): { role: ExitRole; pl: number } | null {
  if (!payoff?.as_of) return null;
  const at = Date.parse(payoff.as_of);
  const pl = positionPnl(payoff, price, at, 1);
  const now = positionPnl(payoff, payoff.spot, at, 1);
  if (pl == null || now == null) return null;
  return { role: pl < now ? "stop" : "target", pl };
}

/** Which of the two an exit on this side of the price is: a put's stop lies
 * above, a call's below, an iron condor has one on each side. */
export function sideRole(payoff: Payoff | null, field: ExitField): ExitRole | null {
  if (!payoff) return null;
  return exitAt(payoff, payoff.spot * (field === "close_below" ? 0.99 : 1.01))?.role ?? null;
}

export function roleLabel(role: ExitRole | null, field: ExitField): string {
  const word = role === "stop" ? "Stop" : role === "target" ? "Target" : "Exit";
  return `${word} ${field === "close_below" ? "≤" : "≥"}`;
}

export function exitTitle(payoff: Payoff | null, field: ExitField, price: number, note = ""): string {
  const at = exitAt(payoff, price);
  const amount = at ? ` ≈ ${at.pl < 0 ? "−" : "+"}$${Math.abs(Math.round(at.pl)).toLocaleString("en-US")}` : "";
  return `${roleLabel(at?.role ?? null, field)}${amount}${note}`;
}

/** Why an exit cannot sit at `price`, or null when it can. One the price is
 * already through would close the position on the next check. */
export function exitError(
  field: ExitField,
  price: number,
  other: number | null,
  spot: number | null,
  live = false,
): string | null {
  if (live) return "Live mode: cancel the trigger and arm it again, with confirmation.";
  if (!(price > 0)) return "Prices must be positive.";
  if (other != null && (field === "close_below" ? price >= other : price <= other)) {
    return "The lower exit must be below the upper one.";
  }
  if (spot != null && (field === "close_below" ? price >= spot : price <= spot)) {
    const side = field === "close_below" ? "below" : "above";
    return `${price.toFixed(2)} is not ${side} the current ${spot.toFixed(2)} and would close the position at once.`;
  }
  return null;
}

/** Where both lines start when put on the chart to be dragged: a quarter of a
 * usual day's move either side, near enough to be in view. A place to grab
 * them, not a recommendation. */
export function startingExits(spot: number, iv: number | null): { below: number; above: number } {
  const quarter = iv != null && iv > 0 ? (spot * iv) / Math.sqrt(252) / 4 : spot * 0.003;
  const step = Math.min(quarter, spot * 0.2);
  return { below: Math.round((spot - step) * 100) / 100, above: Math.round((spot + step) * 100) / 100 };
}
