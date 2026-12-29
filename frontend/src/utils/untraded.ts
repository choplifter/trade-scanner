/** The expiries nobody had traded yet at `asOf`: a replayed option is priced
 * from its last print, so these have no price at that moment. */
export function untradedAt(firstTrades: Record<string, string | null>, asOf: string): string[] {
  const now = Date.parse(asOf);
  return Object.keys(firstTrades)
    .filter((expiry) => {
      const at = firstTrades[expiry];
      return at === null || Date.parse(at) > now;
    })
    .sort();
}

export const UNTRADED_NOTE = "not traded yet at this point of the replay, so no prices";
