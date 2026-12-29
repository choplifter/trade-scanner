/**
 * /api/trading/options/* -- routed through tradingPath() like every other
 * trading call, so Paper, Live and Simulation land on their own prefix.
 * Simulation is served by the local options book (/trading/sim/options,
 * backend app.trading.sim.options_service) with the same endpoints plus
 * the two a local book needs: its resting packages and their cancel.
 */

import { API_BASE, OrderRejectedError, checkUnauthorized, extractErrorMessage, getJson } from "./http";
import { afterCandles, once } from "../utils/candlesFirst";
import { tradingPath } from "./tradingMode";
import type {
  ClosedSpreadsResponse,
  BarchartImportResponse,
  BarchartScreenFile,
  ChainResponse,
  ClosePreview,
  CloseSpreadRequest,
  DeltaLevelsResponse,
  ExpiriesResponse,
  HorizonsResponse,
  LegQuote,
  OptimizeRequest,
  OptimizeResponse,
  OptionEventsResponse,
  OptionsAccountResponse,
  OptionsIdeaResponse,
  OrderResponse,
  Payoff,
  PayoffRequest,
  RollPreview,
  RollRequest,
  RollResponse,
  ScreenRequest,
  ScreenResponse,
  SpreadPreview,
  SpreadTicketRequest,
  SpreadsResponse,
  TrackRecordResponse,
  TriggerCreateRequest,
  UnderlyingTrigger,
} from "../types/options";
import type { Order, TradingRejection } from "../types/trading";

/** POST/DELETE with the trading-rejection convention: a 422 carries a typed
 * detail the widget renders through one path. `confirm` is the typed LIVE
 * from a live-mode dialog, sent as the header the backend checks. */
async function send<T>(method: "POST" | "PATCH" | "DELETE", path: string, body?: unknown, confirm?: string): Promise<T> {
  const res = await fetch(`${API_BASE}${tradingPath(path)}`, {
    method,
    credentials: "include",
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(confirm ? { "X-Live-Confirm": confirm } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  checkUnauthorized(res);
  if (res.status === 422) {
    const body = (await res.json()) as { detail: TradingRejection | { msg?: string; loc?: unknown[] }[] | string };
    // A pydantic validation error arrives as a list; surface its first
    // message rather than an empty rejection.
    if (Array.isArray(body.detail)) {
      const first = body.detail[0];
      const loc = Array.isArray(first?.loc) ? first.loc.filter((x) => x !== "body").join(".") : "";
      throw new OrderRejectedError({
        code: "validation_error",
        message: first?.msg?.replace(/^Value error, /, "") ?? "Invalid request",
        field: loc || null,
      });
    }
    if (typeof body.detail === "string") {
      throw new OrderRejectedError({ code: "validation_error", message: body.detail, field: null });
    }
    throw new OrderRejectedError(body.detail);
  }
  if (!res.ok) {
    throw new Error(await extractErrorMessage(res, `${method} ${path} failed: ${res.status}`));
  }
  return (await res.json()) as T;
}

/** Which underlyings suit a strategy: one chain fetch per symbol, so the
 * caller sends a list it has already narrowed. */
/** The stored background run for a strategy, or null before the first
 * pass of the session. Carries `stored_at` so a stale table says so. */
export function latestScreen(strategy: string): Promise<{
  strategy: string;
  screen: (ScreenResponse & { stored_at?: string }) | null;
  stored: { strategy: string; ran_at: string; rows_count: number }[];
}> {
  return getJson(`/trading/options/screen/latest?strategy=${encodeURIComponent(strategy)}`);
}

/** With `progressId` (a UUID the caller picks), getScreenProgress reads how
 * far the screen has got while this request runs. */
export function screenUnderlyings(body: ScreenRequest, progressId?: string): Promise<ScreenResponse> {
  const query = progressId ? `?progress_id=${encodeURIComponent(progressId)}` : "";
  return send<ScreenResponse>("POST", `/trading/options/screen${query}`, body);
}

export interface ScreenProgress {
  /** "starting" | "bars" | "chains" */
  phase: string;
  done: number;
  total: number;
  finished: boolean;
  /** Stopped through cancelScreen; its POST answers 409. */
  interrupted?: boolean;
  elapsed_seconds: number;
}

export function getScreenProgress(progressId: string): Promise<ScreenProgress> {
  return getJson<ScreenProgress>(`/trading/options/screen/progress/${encodeURIComponent(progressId)}`);
}

/** Interrupt the scan running under `progressId`: the backend cancels it and
 * the screenUnderlyings call it belongs to rejects ("Scan interrupted"). */
export function cancelScreen(progressId: string): Promise<{ interrupted: string }> {
  return send<{ interrupted: string }>("POST", `/trading/options/screen/cancel/${encodeURIComponent(progressId)}`);
}

/** Closed option spreads for one calendar range (day | week | month | all). */
export function getClosedSpreads(range: string): Promise<ClosedSpreadsResponse> {
  return getJson<ClosedSpreadsResponse>(tradingPath(`/trading/closed-spreads?range=${encodeURIComponent(range)}`));
}

export function getOptionsAccount(): Promise<OptionsAccountResponse> {
  return getJson<OptionsAccountResponse>(tradingPath("/trading/options/account"));
}

/** The expiry strip. `board` appends every listed expiry beyond it (out to
 * about three years, from the strikes nearest the spot -- what the expiry
 * axis draws); `far` = {from, to} in days out appends the expiries in that
 * window with their full contract counts (a LEAPS ticket, a long call's
 * roll). */
export function getExpiries(underlying: string, opts: { far?: { from: number; to: number }; board?: boolean } = {}): Promise<ExpiriesResponse> {
  const params = new URLSearchParams();
  if (opts.far) {
    params.set("far_from", String(Math.max(0, Math.floor(opts.far.from))));
    params.set("far_to", String(Math.max(0, Math.floor(opts.far.to))));
  }
  if (opts.board) params.set("board", "true");
  const query = params.size ? `?${params.toString()}` : "";
  return getJson<ExpiriesResponse>(tradingPath(`/trading/options/expiries/${encodeURIComponent(underlying)}${query}`));
}

/** Replay only: when each expiry first traded on the replayed day, null when
 * it never did. */
export function getFirstTrades(underlying: string): Promise<{ first_trades: Record<string, string | null> }> {
  return getJson<{ first_trades: Record<string, string | null> }>(
    `/trading/sim/options/first-trades/${encodeURIComponent(underlying)}`,
  );
}

/** Days from today to an ISO date (calendar days, local midnight). */
/** Days from today to `iso` -- or from `from` (YYYY-MM-DD) when given,
 * which is how a replay counts: the distance from the replayed day, not
 * from the day the browser happens to be running on. */
export function daysUntil(iso: string, from?: string | null): number {
  let start: Date;
  if (from) {
    const [fy, fm, fd] = from.split("-").map(Number);
    start = new Date(fy, fm - 1, fd);
  } else {
    start = new Date();
    start.setHours(0, 0, 0, 0);
  }
  const [y, m, d] = iso.split("-").map(Number);
  return Math.round((new Date(y, m - 1, d).getTime() - start.getTime()) / 86_400_000);
}

export function getContractQuote(symbol: string): Promise<LegQuote> {
  return getJson<LegQuote>(tradingPath(`/trading/options/contract/${encodeURIComponent(symbol)}`));
}

/** `width` is the strike band as a fraction of spot either side. Omitted
 * means the backend's default (±10 %); a spread builder reaching for the
 * wings of a condor asks for more, and pays for it on every poll. */
export function getChain(underlying: string, expiry: string, width?: number): Promise<ChainResponse> {
  const band = width == null ? "" : `&width=${encodeURIComponent(String(width))}`;
  return getJson<ChainResponse>(
    tradingPath(`/trading/options/chain/${encodeURIComponent(underlying)}?expiry=${encodeURIComponent(expiry)}${band}`),
  );
}

export function previewSpread(ticket: SpreadTicketRequest): Promise<SpreadPreview> {
  return send<SpreadPreview>("POST", "/trading/options/preview", ticket);
}

export function submitSpread(ticket: SpreadTicketRequest, confirm?: string): Promise<OrderResponse> {
  return send<OrderResponse>("POST", "/trading/options/orders", ticket, confirm);
}

export function getSpreads(): Promise<SpreadsResponse> {
  return getJson<SpreadsResponse>(tradingPath("/trading/options/spreads"));
}

export function previewCloseSpread(body: CloseSpreadRequest): Promise<ClosePreview> {
  return send<ClosePreview>("POST", "/trading/options/spreads/close/preview", body);
}

export function getSpreadPayoff(body: PayoffRequest): Promise<Payoff> {
  return send<Payoff>("POST", "/trading/options/spreads/payoff", body);
}

/** The account's option orders: the simulated book's packages in
 * Simulation, Alpaca's option orders in Paper and Live -- resting ones by
 * default, what the Open spreads tab lists as Working packages. */
export function getOptionOrders(status: "open" | "closed" | "all" = "open"): Promise<{ orders: Order[] }> {
  return getJson<{ orders: Order[] }>(tradingPath(`/trading/options/orders?status=${status}`));
}

export function cancelOptionOrder(id: string, confirm?: string): Promise<{ cancelled: string }> {
  return send<{ cancelled: string }>("DELETE", `/trading/options/orders/${encodeURIComponent(id)}`, undefined, confirm);
}

export function closeSpread(body: CloseSpreadRequest, confirm?: string): Promise<OrderResponse> {
  return send<OrderResponse>("POST", "/trading/options/spreads/close", body, confirm);
}

/** Both halves of a roll priced together with the net per package. */
export function previewRoll(body: RollRequest): Promise<RollPreview> {
  return send<RollPreview>("POST", "/trading/options/spreads/roll/preview", body);
}

/** Close a held leg and open its replacement: one package in the
 * simulation (both legs or neither), two orders in sequence at Alpaca. */
export function rollSpread(body: RollRequest, confirm?: string): Promise<RollResponse> {
  return send<RollResponse>("POST", "/trading/options/spreads/roll", body, confirm);
}

export function getTriggers(): Promise<{ triggers: UnderlyingTrigger[] }> {
  return getJson<{ triggers: UnderlyingTrigger[] }>(tradingPath("/trading/options/triggers"));
}

export function createTrigger(body: TriggerCreateRequest, confirm?: string): Promise<{ trigger: UnderlyingTrigger }> {
  return send<{ trigger: UnderlyingTrigger }>("POST", "/trading/options/triggers", body, confirm);
}

/** Re-price a trigger's bound in place. */
export function moveTrigger(
  id: string,
  body: Partial<Pick<TriggerCreateRequest, "close_below" | "close_above" | "premium_below" | "premium_above">>,
): Promise<{ trigger: UnderlyingTrigger }> {
  return send<{ trigger: UnderlyingTrigger }>("PATCH", `/trading/options/triggers/${encodeURIComponent(id)}`, body);
}

export function deleteTrigger(id: string): Promise<{ cancelled: string }> {
  return send<{ cancelled: string }>("DELETE", `/trading/options/triggers/${encodeURIComponent(id)}`);
}

/** Ask Claude for option structures on this underlying. Slow by nature --
 * it loads three expiries of chain, gathers the context around them and
 * then reasons over it -- so callers need a real pending state, not a
 * spinner that flashes. Read-only: nothing is ordered, and the ideas come
 * back with a ready-made ticket the user still submits by hand. */
export function suggestOptionsIdeas(underlying: string): Promise<OptionsIdeaResponse> {
  return send<OptionsIdeaResponse>("POST", "/trading/options/idea", { underlying });
}

/** Structures for a price target on a horizon date, enumerated from the
 * listed chain and priced through the ticket's own path -- see backend
 * app/options/optimize.py. A few seconds: three expiries of chain, a
 * thousand candidates priced, a dozen previewed. Read-only. */
export function optimizeStructures(body: OptimizeRequest): Promise<OptimizeResponse> {
  return send<OptimizeResponse>("POST", "/trading/options/optimize", body);
}

/** The same optimizer run across several horizons (7/14/30/45 days), so a
 * view can be compared by holding period. Tens of seconds: each horizon is
 * its own chain fetch and its own previews. Read-only. */
export function compareHorizons(body: OptimizeRequest): Promise<HorizonsResponse> {
  return send<HorizonsResponse>("POST", "/trading/options/optimize/horizons", body);
}

/** Earnings (with the stock's past moves), macro releases and IV rank for
 * an underlying -- backend app/options/events.py. Not routed through
 * tradingPath: nothing here depends on the account or the mode, and the
 * simulation's chain is the same symbol's. `atmIv` is the chain's own
 * at-the-money IV, which the rank is measured against. */
export function optionEvents(underlying: string, atmIv: number | null, dte: number | null): Promise<OptionEventsResponse> {
  const params = new URLSearchParams();
  if (atmIv != null && atmIv > 0) params.set("atm_iv", String(atmIv));
  if (dte != null && dte > 0) params.set("dte", String(dte));
  const query = params.toString();
  return getJson<OptionEventsResponse>(`/trading/options/events/${encodeURIComponent(underlying)}${query ? `?${query}` : ""}`);
}

/** The put and call strike nearest `delta` on the 30-60 day expiry -- the
 * chart's delta lines, backend app/options/delta_levels.py. Market data
 * only, so not routed through tradingPath (same as optionEvents). */
export function deltaLevels(underlying: string, delta: number): Promise<DeltaLevelsResponse> {
  const path = `/trading/options/delta-levels/${encodeURIComponent(underlying)}?delta=${encodeURIComponent(String(delta))}`;
  return once(path, () => afterCandles(() => getJson<DeltaLevelsResponse>(path)));
}

/** Whether the predictions came true -- backend app/options/track_record.py.
 * Market data only, not routed through tradingPath. */
export function getTrackRecord(): Promise<TrackRecordResponse> {
  return getJson<TrackRecordResponse>("/trading/options/track-record");
}

export function refreshTrackRecord(): Promise<TrackRecordResponse> {
  return send<TrackRecordResponse>("POST", "/trading/options/track-record/refresh", undefined);
}

/** Barchart option-screener exports in the import folder (~/Downloads). */
export function listBarchartScreens(): Promise<{ directory: string; files: BarchartScreenFile[] }> {
  return getJson<{ directory: string; files: BarchartScreenFile[] }>(tradingPath("/trading/options/barchart-screens"));
}

/** Read one export; its first `limit` rows come back checked against our
 * chains (loss probability with and without the skew, EV, earnings, rank). */
export function importBarchartScreen(name: string, limit = 40, maxChains = 40): Promise<BarchartImportResponse> {
  return send<BarchartImportResponse>("POST", "/trading/options/barchart-screens/import", {
    name,
    limit,
    max_chains: maxChains,
    max_rows: Math.max(300, limit),
  });
}
