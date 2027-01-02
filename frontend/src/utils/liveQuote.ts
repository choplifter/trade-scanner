/** A streamed bid/ask, with the exchange's time in ms. */
export interface LiveQuote {
  bid: number | null;
  ask: number | null;
  at: number;
}

/** The midpoint of a two-sided quote, else the last trade -- the backend's
 * mid_price (app/options/chain.py). */
function midOf(bid: number | null, ask: number | null, last: number | null): number | null {
  if (bid != null && ask != null && bid > 0 && ask > 0 && ask >= bid) return Math.round(((bid + ask) / 2) * 10_000) / 10_000;
  return last != null && last > 0 ? last : null;
}

/** The polled quote with the streamed bid/ask over it, where that is the
 * newer of the two (`asOfMs`: when the polled chain was fetched). */
export function withLive<T extends { bid: number | null; ask: number | null; mid: number | null; last?: number | null }>(
  quote: T,
  live: LiveQuote | null,
  asOfMs: number,
): T {
  if (!live || !(live.at >= asOfMs)) return quote;
  return { ...quote, bid: live.bid, ask: live.ask, mid: midOf(live.bid, live.ask, quote.last ?? null) };
}

interface PricedLeg {
  side: "buy" | "sell";
  ratio_qty: number;
  bid: number | null;
  ask: number | null;
  mid: number | null;
}

/** The package's mid and natural per share, positive in its own direction;
 * null where a leg lacks the quote -- the backend's net_price. */
export function netPrices(legs: readonly PricedLeg[], direction: "debit" | "credit"): { mid: number | null; natural: number | null } {
  const net = (pick: (leg: PricedLeg) => number | null): number | null => {
    let total = 0;
    for (const leg of legs) {
      const price = pick(leg);
      if (price == null) return null;
      total += (leg.side === "buy" ? price : -price) * (leg.ratio_qty || 1);
    }
    const own = Math.round((direction === "debit" ? total : -total) * 10_000) / 10_000;
    // The other way round is no price for this direction.
    return own > 0 ? own : null;
  };
  return { mid: net((l) => l.mid), natural: net((l) => (l.side === "buy" ? l.ask : l.bid)) };
}
