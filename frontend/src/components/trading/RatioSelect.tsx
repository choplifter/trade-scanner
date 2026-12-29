/** What the target is worth against the stop, unless chosen otherwise. */
export const DEFAULT_RATIO = 2;
const RATIOS = [1, 1.5, 2, 2.5, 3, 4, 5];

/** Reward : risk. While a ratio is chosen the target follows the stop; a
 * target set by hand (`own`) shows the ratio it comes to instead, and
 * choosing one again puts it back on the leash. */
export function RatioSelect({
  value,
  own,
  actual,
  title,
  onChange,
}: {
  value: number;
  own: boolean;
  actual: number | null;
  title: string;
  onChange: (ratio: number) => void;
}) {
  return (
    <label title={title}>
      Ratio{" "}
      <select value={own ? "own" : String(value)} onChange={(e) => onChange(Number(e.target.value))}>
        {own && (
          <option value="own" disabled>
            {actual != null && actual > 0 ? `own (${actual.toFixed(1)}:1)` : "own"}
          </option>
        )}
        {RATIOS.map((r) => (
          <option key={r} value={r}>
            {r}:1
          </option>
        ))}
      </select>
    </label>
  );
}
