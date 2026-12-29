import { useEffect, useId, useRef, useState } from "react";

import { OrderRejectedError } from "../api/http";
import { getSpreadPayoff } from "../api/options";
import type { TradingMode } from "../api/tradingMode";
import { useSpreadLevelsContext, type ExitLine } from "../context/SpreadLevelsContext";
import { isArmed, type Payoff, type SpreadGroup, type UnderlyingTrigger } from "../types/options";
import { exitAt, exitError, exitTitle, type ExitField } from "../utils/optionExits";
import type { SpreadsActions, SpreadsState } from "./useSpreads";

const PAYOFF_POLL_MS = 15_000;
const FIELDS: ExitField[] = ["close_below", "close_above"];

/** The held structure a trigger closes. */
function groupOf(trigger: UnderlyingTrigger, groups: SpreadGroup[]): SpreadGroup | undefined {
  return groups.find((g) => trigger.legs.every((leg) => g.legs.some((held) => held.symbol === leg.symbol)));
}

/** Puts the armed stops and targets on the underlying's price onto that
 * underlying's charts, draggable -- from whichever widget holds the book's
 * poll, whatever tab it shows. */
export function useHeldExits(book: SpreadsState & Pick<SpreadsActions, "moveTrigger">, mode: TradingMode): void {
  const source = useId();
  const { setExits } = useSpreadLevelsContext();
  const armed = book.triggers.filter((t) => isArmed(t) && (t.close_below != null || t.close_above != null));

  // One valuation per held structure with such a trigger, for the estimated
  // result at the line.
  const [payoffs, setPayoffs] = useState<Record<string, Payoff>>({});
  const groups = new Map<string, SpreadGroup>();
  for (const t of armed) {
    const group = groupOf(t, book.spreads);
    if (group) groups.set(group.id, group);
  }
  const groupsKey = [...groups.values()]
    .map((g) => `${g.id}:${g.qty}:${g.net_entry}:${g.legs.map((l) => `${l.symbol}x${l.qty}`).join(",")}`)
    .join("|");
  useEffect(() => {
    if (!groupsKey) return;
    let cancelled = false;
    const wanted = [...groups.values()];
    const load = () => {
      for (const g of wanted) {
        getSpreadPayoff({
          legs: g.legs.map((leg) => ({ symbol: leg.symbol, qty: leg.qty, entry_price: leg.avg_entry_price })),
          qty: g.qty || 1,
          net_entry: g.net_entry,
        })
          .then((payoff) => {
            if (!cancelled) setPayoffs((cur) => ({ ...cur, [g.id]: payoff }));
          })
          // The line stands without its estimate.
          .catch(() => undefined);
      }
    };
    load();
    const id = window.setInterval(load, PAYOFF_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
    // groupsKey stands in for the groups (rebuilt every poll tick).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupsKey]);

  const drag = async (id: string, field: ExitField, dropped: number): Promise<string | null> => {
    const price = Math.round(dropped * 100) / 100;
    const trigger = armed.find((t) => t.id === id);
    if (!trigger) return "This stop or target is no longer armed.";
    const other = field === "close_below" ? trigger.close_above : trigger.close_below;
    // The current price is the server's to check; it has the fresh one.
    const refusal = exitError(field, price, other, null, mode === "live");
    if (refusal) return refusal;
    try {
      await book.moveTrigger(id, { [field]: price });
      return null;
    } catch (err: unknown) {
      return err instanceof OrderRejectedError ? err.detail.message : err instanceof Error ? err.message : String(err);
    }
  };
  const dragRef = useRef(drag);
  dragRef.current = drag;

  const lines: ExitLine[] = armed.flatMap((t) => {
    const group = groupOf(t, book.spreads);
    const payoff = group ? (payoffs[group.id] ?? null) : null;
    const several = armed.filter((o) => o.underlying === t.underlying).length > 1;
    const which = several && group ? ` · ${group.legs.map((l) => `${l.strike}${l.kind === "call" ? "C" : "P"}`).join("/")}` : "";
    return FIELDS.flatMap((field) => {
      const price = t[field];
      if (price == null) return [];
      return [
        {
          id: `${t.id}:${field}`,
          symbol: t.underlying,
          price,
          title: exitTitle(payoff, field, price, t.status === "waiting" ? " · after fill" : which),
          role: exitAt(payoff, price)?.role ?? null,
          onDrag: (dropped: number) => dragRef.current(t.id, field, dropped),
        },
      ];
    });
  });
  const linesKey = JSON.stringify(lines);
  useEffect(() => {
    setExits(source, lines);
    // linesKey stands in for lines; their onDrag reads through a ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linesKey, setExits, source]);
  useEffect(() => () => setExits(source, []), [setExits, source]);
}
