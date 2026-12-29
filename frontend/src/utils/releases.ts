import { formatClock } from "./time";

/** A scheduled US release of the replayed day (backend macro_calendar,
 * releases_of_day). Unix seconds; `actual` is null until its minute. */
export interface Release {
  t: number;
  label: string;
  /** Which of its figures the numbers are ("core m/m"), where it has several. */
  figure: string | null;
  expected: string | null;
  actual: string | null;
}

export interface ReleaseSlot {
  t: number;
  clock: string;
  text: string;
  /** Out by the replayed moment. */
  out: boolean;
}

/** The day's releases for the line over the chart, those of one minute
 * together: "JOLTS 7.74M (exp. 7.46M)", ahead of time "JOLTS (exp. 7.46M)". */
export function releaseSlots(releases: Release[], asOf: number): ReleaseSlot[] {
  const slots: ReleaseSlot[] = [];
  for (const r of releases) {
    const name = r.figure && (r.actual || r.expected) ? `${r.label} ${r.figure}` : r.label;
    const text = `${name}${r.actual ? ` ${r.actual}` : ""}${r.expected ? ` (exp. ${r.expected})` : ""}`;
    const last = slots[slots.length - 1];
    if (last?.t === r.t) last.text += `, ${text}`;
    else slots.push({ t: r.t, clock: formatClock(r.t * 1000), text, out: r.t <= asOf });
  }
  return slots;
}
