import { formatClock, formatWeekday } from "./time";

/** A scheduled US release (backend macro_calendar, releases_ahead). Unix seconds; `actual` is null until its minute. */
export interface Release {
  t: number;
  /** When the candles of its day begin (04:00 New York). */
  opens: number;
  label: string;
  /** The only charts it is for (crude stocks: oil); null for all. */
  symbols: string[] | null;
  /** Which of its figures the numbers are ("core m/m"), where it has several. */
  figure: string | null;
  expected: string | null;
  actual: string | null;
}

export interface ReleaseSlot {
  t: number;
  opens: number;
  /** The labels alone, for the line in the chart. */
  names: string;
  /** "25m", "2h 05m" to go; empty once out. */
  until: string;
  clock: string;
  text: string;
  /** Out by the replayed moment. */
  out: boolean;
}

function untilText(seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  if (minutes <= 0) return "";
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** Those a chart of `symbol` shows. */
export function releasesFor(releases: Release[], symbol: string | null): Release[] {
  return releases.filter((r) => !r.symbols || (symbol !== null && r.symbols.includes(symbol.toUpperCase())));
}

/** The day's releases for the line over the chart, those of one minute
 * together: "JOLTS 7.74M (exp. 7.46M)", ahead of time "JOLTS (exp. 7.46M)". */
export function releaseSlots(releases: Release[], asOf: number): ReleaseSlot[] {
  const slots: ReleaseSlot[] = [];
  for (const r of releases) {
    const name = r.figure && (r.actual || r.expected) ? `${r.label} ${r.figure}` : r.label;
    const text = `${name}${r.actual ? ` ${r.actual}` : ""}${r.expected ? ` (exp. ${r.expected})` : ""}`;
    const last = slots[slots.length - 1];
    if (last?.t === r.t) {
      last.text += `, ${text}`;
      last.names += ` · ${r.label}`;
      continue;
    }
    // Of another day than the clock's: its weekday says so.
    const day = r.opens > asOf && r.t - asOf > 12 * 3600 ? `${formatWeekday(r.t * 1000)} ` : "";
    slots.push({
      t: r.t,
      opens: r.opens,
      clock: `${day}${formatClock(r.t * 1000)}`,
      text,
      names: r.label,
      until: untilText(r.t - asOf),
      out: r.t <= asOf,
    });
  }
  return slots;
}
