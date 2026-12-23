/** The short labels lines carry on a chart. The Levels menu keeps the full
 * names, and its tooltips say which label is which (labelLegend): a label
 * lies over the candles, and "Market Structure bounce 75" covered several. */

/** A sub-series whose own name already says what it is, so the indicator
 * it belongs to adds nothing to the label. */
const SELF_NAMED = /^(EMA|SMA|WMA|VWMA|HMA|RSI)\b/;

/** "0DTE" as "0d"; "1d", "45d" as they are. */
const tag = (t: string) => (t === "0DTE" ? "0d" : t);

/** P for the prior period, then H, L or C. Monthly is "PMo": PMH is what
 * traders call the premarket high, so neither line may carry it. */
const RANGES: Record<string, string> = {
  "Daily Range": "PD",
  "Weekly Range": "PW",
  "Monthly Range": "PMo",
  "Premarket Range": "Pre",
  "Opening Range": "OR",
};

const WORDS: Record<string, string> = {
  "GEX Call Wall": "GEX CW",
  "GEX Put Wall": "GEX PW",
  "GEX Flip": "GEX Flip",
  "Strategy Signal Stop": "Sig Stop",
  "Strategy Signal Target": "Sig Tgt",
  "Bollinger upper": "BB+",
  "Bollinger middle": "BB",
  "Bollinger lower": "BB−",
  "VWAP +1 SD": "VWAP+1",
  "VWAP -1 SD": "VWAP−1",
  "Quote Bid": "Bid",
  "Quote Ask": "Ask",
  "Session High": "Day H",
  "Session Low": "Day L",
  "Session Prev close": "Prev C",
  Intrinsic: "Intr",
  "Theta In 1h": "θ 1h",
  "Theta At close": "θ close",
};

const PATTERNS: [RegExp, (m: RegExpExecArray) => string][] = [
  // The "#2" only keeps two equal levels' names apart; on the chart their
  // prices do.
  [/^Market Structure bounce (\d+)/, (m) => `MS ${m[1]}`],
  [/^(.+ Range) (High|Low|Close)$/, (m) => (RANGES[m[1]] ? RANGES[m[1]] + m[2][0] : m[0])],
  [/^GEX Wall /, () => "GEX"],
  [/^GEX Max pain (\S+)$/, (m) => `MaxP ${tag(m[1])}`],
  [/^Near GEX (\S+) (Call Wall|Put Wall|Flip)$/, (m) => `${{ "Call Wall": "CW", "Put Wall": "PW", Flip: "Flip" }[m[2]]} ${tag(m[1])}`],
  [/^EM band (\S+) ([+−])$/, (m) => `EM${m[2]} ${tag(m[1])}`],
  [/^Delta lines (\d+Δ) (\S+) (put|call)$/, (m) => `${m[1]}${m[3] === "put" ? "P" : "C"} ${m[2]}`],
  [/^Entry ± (.+)$/, (m) => `Entry ${m[1]}`],
  [/^Expected move ([+−]1σ) \(\S+ (.+)\)$/, (m) => `${m[1]} ${m[2]}`],
];

/** The label for one line of an indicator; a name without a short form
 * keeps its full one. */
export function chartLabel(indicator: string, series: string): string {
  if (SELF_NAMED.test(series)) return series;
  const full = series.startsWith(indicator) ? series : `${indicator} ${series}`;
  if (WORDS[full]) return WORDS[full];
  for (const [pattern, short] of PATTERNS) {
    const m = pattern.exec(full);
    if (m) return short(m);
  }
  return full;
}

/** "PDH = High · PDL = Low": what an indicator's labels stand for, for its
 * tooltip in the Levels menu. Undefined when nothing is shortened. */
export function labelLegend(indicator: string, series: readonly string[]): string | undefined {
  if (indicator === "Market Structure") {
    return "On the chart: MS 75 = bounce strength, 100 being this symbol's strongest level";
  }
  const parts = series
    .map((name) => ({ name, label: chartLabel(indicator, name) }))
    .filter(({ name, label }) => label !== name && label !== `${indicator} ${name}`)
    .map(({ name, label }) => `${label} = ${name}`);
  return parts.length > 0 ? `On the chart: ${parts.join(" · ")}` : undefined;
}
