import { getStored, setStored } from "../api/prefs";
import { TIMEFRAME_OPTIONS } from "./aggregateBars";
import { parseOcc } from "./occ";

/** What each of the Market screen's charts shows (dock panels
 * market_1..6), kept per slot in one synced pref. */
export const MARKET_CHARTS_KEY = "chart:marketCharts";

export interface MarketChartState {
  symbol: string;
  timeframe: string;
}

/** The three index ETFs, then the three largest stocks in them. */
export const MARKET_DEFAULTS: readonly MarketChartState[] = ["SPY", "QQQ", "IWM", "NVDA", "AAPL", "MSFT"].map(
  (symbol) => ({ symbol, timeframe: "15m" }),
);

const TICKER_RE = /^[A-Z][A-Z0-9.]{0,9}$/;

/** The stored charts over the defaults, slot by slot: one broken entry
 * costs that slot its choice, not the other five theirs. */
export function parseMarketCharts(raw: string | null): MarketChartState[] {
  const out = MARKET_DEFAULTS.map((d) => ({ ...d }));
  try {
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!Array.isArray(parsed)) return out;
    parsed.slice(0, out.length).forEach((entry: Partial<MarketChartState> | null, i) => {
      const { symbol, timeframe } = entry ?? {};
      if (typeof symbol === "string" && (TICKER_RE.test(symbol) || parseOcc(symbol))) out[i].symbol = symbol;
      if (TIMEFRAME_OPTIONS.some((o) => o.key === timeframe)) out[i].timeframe = timeframe as string;
    });
  } catch {
    // A broken value falls back to the defaults.
  }
  return out;
}

export function loadMarketChart(slot: number): MarketChartState {
  return parseMarketCharts(getStored(MARKET_CHARTS_KEY))[slot];
}

export function saveMarketChart(slot: number, change: Partial<MarketChartState>): void {
  const all = parseMarketCharts(getStored(MARKET_CHARTS_KEY));
  const next = { ...all[slot], ...change };
  if (next.symbol === all[slot].symbol && next.timeframe === all[slot].timeframe) return;
  all[slot] = next;
  setStored(MARKET_CHARTS_KEY, JSON.stringify(all));
}
