/** Why a premium trigger's line cannot be dropped at `price`, or null when it
 * can. A bound dropped on the far side of the contract's current price would
 * close the position on the next check, which is never what a drag means.
 * `current` holds the prices known for the contract (chart, position). */
export function triggerDragError(
  field: "premium_below" | "premium_above",
  price: number,
  bounds: { premium_below: number | null; premium_above: number | null },
  current: (number | null)[],
  live: boolean,
): string | null {
  if (live) return "Live mode: cancel the trigger and arm it again, with confirmation.";
  if (!(price > 0)) return "Prices must be positive.";
  const below = field === "premium_below" ? price : bounds.premium_below;
  const above = field === "premium_above" ? price : bounds.premium_above;
  if (below != null && above != null && !(below < above)) return "The stop must be below the target.";
  for (const now of current) {
    if (now == null) continue;
    if (field === "premium_below" ? price >= now : price <= now) {
      const side = field === "premium_below" ? "below" : "above";
      return `Not moved: ${price.toFixed(2)} is not ${side} the current ${now.toFixed(2)} and would close the position at once.`;
    }
  }
  return null;
}
