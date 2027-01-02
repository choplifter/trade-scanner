import type { JournalEntry } from "../types/journal";
import type { ClosedSpread } from "../types/options";
import type { Trade } from "../types/trading";

/** One line of the Trading Journal: a stock trade, a single option, or a
 * whole spread. For a spread the trade fields describe the package. */
export interface JournalRow extends Trade {
  /** The spread behind the row, for an option that has one. */
  spread: ClosedSpread | null;
  journal: JournalEntry | null;
  /** When it was really made -- what the journal's start date is held
   * against. */
  madeAt: string;
  hidden: boolean;
}

export function isPackage(row: JournalRow): row is JournalRow & { spread: ClosedSpread } {
  return row.spread !== null && row.spread.legs.length > 1;
}

/** What marks a row as made in a history replay, null for any other:
 * the day it replayed and the day it was really made. */
export function replayMark(row: JournalRow): { replayed: string; madeAt: string } | null {
  return row.replay_as_of ? { replayed: row.replay_as_of, madeAt: row.madeAt } : null;
}

/** Equal for two loads that hold the same trades, so a poll that found
 * nothing new changes nothing on screen. */
export function tradesSignature(trades: readonly Trade[]): string {
  return trades.map((t) => `${t.id}|${t.closed_at}|${t.pnl}`).join(";");
}

/** Trades with the legs of a spread folded into one row, newest close
 * first. An option's row is keyed by its spread id, the key the Options
 * widget's Closed tab writes its notes under, so both show the same note;
 * one written on a leg before there were spread rows is still found. */
export function journalRows(
  trades: readonly Trade[],
  spreads: readonly ClosedSpread[],
  entries: Readonly<Record<string, JournalEntry>>,
  hidden: ReadonlySet<string>,
): JournalRow[] {
  const byId = new Map(trades.map((t) => [t.id, t]));
  const folded = new Set<string>();
  const rows: JournalRow[] = [];
  const made = (t: Trade) => t.recorded_at ?? t.closed_at;
  for (const spread of spreads) {
    const legs = spread.legs.flatMap((l) => byId.get(l.trade_id) ?? []);
    // A trade that closed between the two requests: shown with the next load.
    if (legs.length === 0 || legs.length !== spread.legs.length) continue;
    legs.forEach((t) => folded.add(t.id));
    const first = legs.find((t) => t.symbol === spread.legs.find((l) => l.expiry === spread.expiry)?.symbol) ?? legs[0];
    const single = legs.length === 1;
    rows.push({
      ...first,
      id: spread.id,
      opened_at: spread.opened_at,
      closed_at: spread.closed_at,
      pnl: spread.pnl,
      r_multiple: single ? first.r_multiple : null,
      spread,
      journal: entries[spread.id] ?? legs.map((t) => entries[t.id]).find(Boolean) ?? null,
      madeAt: legs.map(made).sort().at(-1)!,
      hidden: hidden.has(spread.id),
    });
  }
  for (const t of trades) {
    if (folded.has(t.id)) continue;
    rows.push({ ...t, spread: null, journal: entries[t.id] ?? null, madeAt: made(t), hidden: hidden.has(t.id) });
  }
  return rows.sort((a, b) => Date.parse(b.closed_at) - Date.parse(a.closed_at));
}
