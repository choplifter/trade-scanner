/**
 * Where the spread ticket is drawn when the dock's "Ticket" panel is open.
 *
 * The panel only offers an element; the Options widget keeps the ticket's
 * state and draws the ticket into that element through a portal. So a tap
 * on a strike in the chain still fills the ticket, wherever it sits, and
 * nothing about the ticket's state has to move out of the widget.
 *
 * A module-level store like ticketPayoff.ts: the widget and the panel are
 * siblings under the dock.
 */

import { useSyncExternalStore } from "react";

let current: HTMLElement | null = null;
const listeners = new Set<() => void>();

/** Called by the panel with its element on mount, and with null on unmount. */
export function setTicketTarget(next: HTMLElement | null): void {
  if (next === current) return;
  current = next;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTicketTarget(): HTMLElement | null {
  return useSyncExternalStore(subscribe, () => current);
}
