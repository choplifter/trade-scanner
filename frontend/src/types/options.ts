/** Shapes of /api/trading/options/* (and the /live/ twin). Numbers here are
 * our own floats, not Alpaca's decimal strings -- the backend has already
 * parsed them -- except inside the raw `order` dumps, which stay Alpaca's. */

import type { Order, TradingAccount, WorkingClose } from "./trading";

/** Where a spread lives: an Alpaca account, or the simulated book. */
export type OptionsAccount = TradingAccount | "sim";

export type Strategy =
  | "long_call"
  | "long_put"
  | "bull_call"
  | "bear_put"
  | "bull_put"
  | "bear_call"
  | "iron_condor"
  | "long_straddle"
  | "long_strangle"
  | "call_butterfly"
  | "put_butterfly"
  | "iron_butterfly"
  | "calendar"
  | "diagonal"
  | "covered_call"
  | "cash_secured_put"
  /** Whatever the builder assembles: one to four legs, any kind, side,
   * ratio and expiry. The backend reads direction, ceilings and the level
   * it needs off the legs (app/options/custom.py). */
  | "custom";
export type OptionKind = "call" | "put";
export type SpreadDirection = "debit" | "credit";

export const STRATEGY_LABELS: Record<Strategy, string> = {
  long_call: "Long call",
  long_put: "Long put",
  bull_call: "Bull call",
  bear_put: "Bear put",
  bull_put: "Bull put",
  bear_call: "Bear call",
  iron_condor: "Iron condor",
  long_straddle: "Straddle",
  long_strangle: "Strangle",
  call_butterfly: "Call fly",
  put_butterfly: "Put fly",
  iron_butterfly: "Iron fly",
  calendar: "Calendar",
  diagonal: "Diagonal",
  covered_call: "Covered call",
  cash_secured_put: "Cash-sec. put",
  custom: "Builder",
};

/** The ticket's strategy buttons, grouped. */
export const STRATEGY_GROUPS: { label: string; strategies: Strategy[] }[] = [
  { label: "Long", strategies: ["long_call", "long_put", "long_straddle", "long_strangle"] },
  { label: "Vertical", strategies: ["bull_call", "bear_put", "bull_put", "bear_call"] },
  { label: "Neutral", strategies: ["iron_condor", "iron_butterfly", "call_butterfly", "put_butterfly"] },
  { label: "Time", strategies: ["calendar", "diagonal"] },
  { label: "Income", strategies: ["covered_call", "cash_secured_put"] },
  { label: "Free", strategies: ["custom"] },
];

/** Strategies described to the backend as an explicit legs list. */
export const LEGS_STRATEGIES: ReadonlySet<Strategy> = new Set<Strategy>([
  "custom",
  "long_straddle",
  "long_strangle",
  "call_butterfly",
  "put_butterfly",
  "iron_butterfly",
  "calendar",
  "diagonal",
  "covered_call",
  "cash_secured_put",
]);
export const TIME_STRATEGIES: ReadonlySet<Strategy> = new Set<Strategy>(["calendar", "diagonal"]);
export const INCOME_STRATEGIES: ReadonlySet<Strategy> = new Set<Strategy>(["covered_call", "cash_secured_put"]);
export const BUTTERFLY_STRATEGIES: ReadonlySet<Strategy> = new Set<Strategy>(["call_butterfly", "put_butterfly", "iron_butterfly"]);

export const SINGLE_LEG_STRATEGIES: ReadonlySet<Strategy> = new Set<Strategy>([
  "long_call",
  "long_put",
  "covered_call",
  "cash_secured_put",
]);
export const DEBIT_STRATEGIES: ReadonlySet<Strategy> = new Set<Strategy>([
  "long_call",
  "long_put",
  "bull_call",
  "bear_put",
  "long_straddle",
  "long_strangle",
  "call_butterfly",
  "put_butterfly",
  "calendar",
  "diagonal",
]);
/** Alpaca's options level: 1 writes a covered call / cash-secured put, 2
 * buys a call or put outright, 3 for every spread. */
export function optionsLevelRequired(strategy: Strategy): number {
  if (INCOME_STRATEGIES.has(strategy)) return 1;
  return SINGLE_LEG_STRATEGIES.has(strategy) ? 2 : 3;
}

/** How far out the auto-pick puts a short leg: a delta target, or a
 * count of out-of-the-money strikes from the spot (0 = the first strike
 * outside the spot). Kept per strategy group in the settings. */
export interface ShortTarget {
  mode: "delta" | "offset";
  value: number;
}
export type ShortTargetGroup = "condor" | "vertical" | "strangle";
export const DEFAULT_SHORT_TARGETS: Record<ShortTargetGroup, ShortTarget> = {
  condor: { mode: "delta", value: 0.2 },
  vertical: { mode: "delta", value: 0.3 },
  strangle: { mode: "delta", value: 0.25 },
};
export const SHORT_DELTA_MIN = 0.05;
export const SHORT_DELTA_MAX = 0.45;
export const SHORT_OFFSET_MAX = 15;

/** Which short-distance setting a strategy's auto-pick reads; null for
 * the shapes that start at the money (butterflies, straddle, longs) or
 * take the strike from a click. */
export function shortTargetGroup(strategy: Strategy): ShortTargetGroup | null {
  if (strategy === "iron_condor") return "condor";
  if (strategy === "long_strangle") return "strangle";
  if (strategy === "bull_put" || strategy === "bear_call" || strategy === "covered_call" || strategy === "cash_secured_put") {
    return "vertical";
  }
  return null;
}

export interface TicketLeg {
  kind: OptionKind;
  strike: number;
  /** YYYY-MM-DD; omitted = the ticket's expiry. */
  expiry?: string;
  side: "buy" | "sell";
  ratio?: number;
}

/** The risk chart's numbers, per position (x 100 x qty). */
/** One leg as the backend valued it -- enough to value it again in the
 * browser at another hour or IV (utils/blackScholes.ts). */
export interface PayoffLegOut {
  kind: "call" | "put" | "stock";
  strike: number;
  side: "buy" | "sell";
  ratio: number;
  expiry: string | null;
  iv: number | null;
  /** Per share, the leg's entry: its mid on a ticket, its average fill when
   * held. What the risk chart's per-leg curves are drawn from. */
  price?: number | null;
}

export interface Payoff {
  prices: number[];
  at_expiry: number[];
  today: number[] | null;
  breakevens: number[];
  max_profit: number | null;
  max_loss: number | null;
  spot: number;
  expiry: string;
  multiplier: number;
  legs?: PayoffLegOut[];
  /** Per share, signed like the ticket: positive paid, negative received. */
  net_price?: number | null;
  /** What the today curve was shifted by per share so it meets the market
   * at the spot; the what-if curves add the same. */
  mark_shift?: number;
  /** The moment the today curve was valued at (ISO). */
  as_of?: string | null;
  /** Held positions only: the forward expectation and its volatilities. */
  outlook?: HeldOutlook | null;
}

/** What a held position is expected to earn from today's mid to its
 * (short) expiry at the realised-vol forecast -- backend
 * service.held_outlook. Dollars for the whole position. */
export interface HeldOutlook {
  expected_value_rv: number;
  pnl_per_day: number;
  /** Held to expiry, against today's value: the chance of a gain / loss,
   * the average of each, the largest (null: unlimited). */
  chance_gain: number;
  chance_loss: number;
  avg_gain: number | null;
  avg_loss: number | null;
  max_gain: number | null;
  max_loss: number | null;
  dte: number;
  /** The short legs' mean IV, else all legs'. */
  iv: number | null;
  rv_forecast: number;
  vol_forecast: { forecast: number; recent: number; long_run: number | null; weight_recent: number };
}

export interface Coverage {
  /** shares: held outright; cash: buying power for the strike; cover:
   * shares plus longer-dated long calls at or below the strike, in share
   * equivalents (the poor man's cover). */
  kind: "shares" | "cash" | "cover";
  have: number;
  need: number;
  ok: boolean;
}

export interface OptionsAccountResponse {
  account: OptionsAccount;
  options_buying_power: number | null;
  buying_power: number | null;
  equity: number | null;
  cash?: number | null;
  /** Yesterday's closing equity and today's change against it; null in the
   * simulation, which keeps no daily close. */
  last_equity?: number | null;
  day_pl?: number | null;
  options_approved_level: number | null;
  options_trading_level: number | null;
  can_submit: boolean;
  /** "opra" / "indicative" live; "replay" while the simulated book prices
   * from a history replay. */
  feed: string;
  /** The replay clock the simulated book is priced at, if any. */
  replay_as_of?: string | null;
  option_market_value?: number;
  reserved_collateral?: number;
  limits: { account: OptionsAccount; max_contracts: number; max_order_notional: number };
}

export interface ExpiryInfo {
  expiry: string; // YYYY-MM-DD
  dte: number;
  contract_count: number;
}

export interface ExpiriesResponse {
  underlying: string;
  spot: number;
  expiries: ExpiryInfo[];
}

export interface LegQuote {
  symbol: string;
  strike: number;
  kind: OptionKind;
  expiry: string;
  bid: number | null;
  ask: number | null;
  mid: number | null;
  last: number | null;
  bid_size: number | null;
  ask_size: number | null;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  /** Per share per volatility point, computed from the IV by the backend
   * (the feed carries none). Present on chain rows only. */
  vega?: number | null;
  iv: number | null;
  open_interest: number;
  tradable: boolean;
  /** Replay: when the bar this price comes from printed (null live). */
  last_at?: string | null;
  /** Contracts traded this session. Null when no day bars were read: a
   * replayed day, or a quote fetched on its own for a preview. */
  volume?: number | null;
}

export interface StrikeRow {
  strike: number;
  call: LegQuote | null;
  put: LegQuote | null;
}

export interface ChainResponse {
  underlying: string;
  expiry: string;
  spot: number;
  feed: string;
  as_of: string;
  /** The strike band this chain was fetched with, so an empty end of the
   * board can be told from a band that stopped there. */
  strike_low?: number | null;
  strike_high?: number | null;
  rows: StrikeRow[];
}

export interface SpreadTicketRequest {
  underlying: string;
  strategy: Strategy;
  expiry: string;
  qty: number;
  long_strike?: number;
  short_strike?: number;
  put_long_strike?: number;
  put_short_strike?: number;
  call_short_strike?: number;
  call_long_strike?: number;
  /** The legs of the newer strategies (see LEGS_STRATEGIES). */
  legs?: TicketLeg[];
  /** Positive net price per spread; omitted = where `limit_at` says. */
  limit_price?: number;
  /** The limit of a ticket without a price of its own. Omitted = the
   * account's default: mid at Alpaca, natural in the simulation. */
  limit_at?: "mid" | "natural";
  /** "market" sends no price; limit_price is then ignored. Default limit. */
  order_type?: OptionOrderType;
  /** Omitted = day: Alpaca cancels it at the close. gtc rests until filled
   * or cancelled. */
  time_in_force?: "day" | "gtc";
  client_order_id?: string;
  /** A built package written against held shares (a collar, a protective
   * put): the shares cover a short call and appear in the risk chart. */
  with_shares?: boolean;
  /** Close the position once the underlying trades at or beyond these;
   * armed when the order fills. Not on the live account. */
  exit_below?: number;
  exit_above?: number;
}

export interface SpreadLeg {
  symbol: string;
  kind: OptionKind;
  strike: number;
  expiry: string;
  side: "buy" | "sell";
  position_intent: "buy_to_open" | "sell_to_open" | "buy_to_close" | "sell_to_close";
  ratio_qty: number;
  bid: number | null;
  ask: number | null;
  mid: number | null;
  delta: number | null;
  gamma?: number | null;
  theta?: number | null;
  iv?: number | null;
}

export interface ResolvedSpread {
  underlying: string;
  strategy: Strategy;
  expiry: string;
  qty: number;
  direction: SpreadDirection;
  legs: SpreadLeg[];
  spot: number;
  width: number;
  net_mid: number;
  net_natural: number | null;
  limit_price: number;
  /** +debit / -credit, what the MLEG order carries. */
  alpaca_limit_price: number;
  /** For a market ticket, limit_price is the natural it should fill near. */
  order_type: OptionOrderType;
  /** The implied distribution's own odds: any profit at expiry, and the
   * market reaching `touch_at` (the nearest breakeven) before then. */
  chance?: number | null;
  touch?: number | null;
  touch_at?: number | null;
  /** Mean P/L at expiry in dollars for the whole order, on the ATM lognormal,
   * net of the cross still unpaid (backend optimizer.expected_value). */
  expected_value?: number | null;
  /** The same at the realised-vol forecast instead of the ATM IV: what the
   * order earns on average if the stock moves as its history says. */
  expected_value_rv?: number | null;
  /** A short leg nothing covers: `collateral` is then the broker's
   * estimated margin rather than the most this can lose. */
  naked?: boolean;
  /** null = unlimited (a long call). */
  max_profit: number | null;
  max_loss: number | null;
  breakevens: number[];
  collateral: number;
  options_buying_power: number | null;
  dte: number;
  options_level: number | null;
  account: OptionsAccount;
  warnings: string[];
  client_order_id: string | null;
  coverage: Coverage | null;
  payoff: Payoff | null;
  /** For the whole order -- backend app/options/position_risk.py. */
  greeks?: PositionGreeks | null;
  /** The ATM-level volatility at which the model values the package at
   * limit_price; held against realised_vol it is the margin for error. */
  breakeven_vol?: number | null;
  atm_iv?: number | null;
  /** 20-session close-to-close; null in a replay (it would be look-ahead). */
  realised_vol?: number | null;
  /** The volatility expected over the position's life: the 20-session
   * reading blended toward the past year's (backend iv_context.forecast_vol). */
  vol_forecast?: VolForecast | null;
}

export interface VolForecast {
  forecast: number;
  recent: number;
  long_run: number | null;
  /** The recent reading's share of the blend (in variance). */
  weight_recent: number;
}

export interface SpreadPreview {
  spread: ResolvedSpread;
  can_submit: boolean;
  limits: { account: OptionsAccount; max_contracts: number; max_order_notional: number };
}

export interface SpreadPositionLeg {
  symbol: string;
  kind: OptionKind;
  strike: number;
  /** Signed: long positive, short negative. */
  qty: number;
  avg_entry_price: number;
  current_price: number;
  market_value: number;
  unrealized_pl: number;
  cost_basis: number;
  /** The leg's own expiry -- the group's, except on a calendar/diagonal. */
  expiry?: string | null;
  /** The OCC root (SPY1 after a corporate action). */
  root?: string;
}

export type SpreadGroupStrategy = Strategy | "custom" | "broken";

export interface SpreadGroup {
  id: string;
  underlying: string;
  root: string;
  expiry: string;
  dte: number;
  strategy: SpreadGroupStrategy;
  qty: number;
  legs: SpreadPositionLeg[];
  /** Per share, signed like a ticket price: positive was paid. */
  net_entry: number;
  market_value: number;
  unrealized_pl: number;
  broken: boolean;
  account: OptionsAccount;
  /** The later expiry of a calendar/diagonal. */
  long_expiry: string | null;
  /** Shares backing a covered call. */
  shares: number;
  /** The structure's greeks from its legs' IVs; null without them. */
  greeks?: PositionGreeks | null;
  /** Early-assignment warnings for its short legs. */
  warnings?: string[];
  /** What it ties up: wing less credit, a put's strike, 0 for a debit. */
  collateral?: number;
  /** For a condor or credit vertical: its short legs and the side under
   * pressure (backend position_risk.adjustment_state). */
  adjust?: AdjustState | null;
  /** What holding on is expected to earn from here, at the realised-vol
   * forecast (backend position_risk.held_outlook); null in a replay, for a
   * covered call or without quotes. */
  outlook?: HeldOutlook | null;
}

export interface AdjustSide {
  strike: number;
  /** |delta| of the short leg; null when it could not be computed. */
  delta: number | null;
  tested: boolean;
}

export interface AdjustState {
  sides: Partial<Record<OptionKind, AdjustSide>>;
  tested: OptionKind | null;
  /** The |delta| from which a side counts as tested. */
  threshold: number;
}

/** A position's greeks -- backend app/options/position_risk.py. delta and
 * gamma in share equivalents, theta in $ per day, vega in $ per vol point. */
export interface PositionGreeks {
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  /** The delta with the chain's smile moving along with the stock (ticket
   * only; the held structures carry no chain to read the smile from). */
  skew_delta?: number | null;
}

export interface PayoffRequest {
  legs: CloseLeg[];
  qty: number;
  /** Per share, signed: positive was paid. */
  net_entry: number;
}

/** "waiting": given with an opening order that has not filled yet. */
export type TriggerStatus = "waiting" | "active" | "fired" | "cancelled" | "failed" | "orphaned";

export interface UnderlyingTrigger {
  id: string;
  user_id: number;
  account: OptionsAccount;
  underlying: string;
  expiry: string;
  legs: { symbol: string; qty: number }[];
  qty: number;
  close_below: number | null;
  close_above: number | null;
  /** Bounds on the position's own mark (the mid of closing it), per share. */
  premium_below: number | null;
  premium_above: number | null;
  status: TriggerStatus;
  attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  fired_at: string | null;
  fired_price: number | null;
  fired_order_id: string | null;
  /** What fired_price refers to: "underlying" or "premium". */
  fired_on: "underlying" | "premium" | null;
}

export function isArmed(t: UnderlyingTrigger): boolean {
  return t.status === "active" || t.status === "waiting";
}

export interface SpreadsResponse {
  spreads: SpreadGroup[];
  triggers: UnderlyingTrigger[];
  /** Summed over the structures that have greeks (`structures` of `of`). */
  totals?: SpreadTotals | null;
}

/** Summed over the held structures -- backend position_risk.spread_risks. */
export interface SpreadTotals {
  theta: number;
  vega: number;
  /** How many structures had greeks, of how many held. */
  structures: number;
  of: number;
  /** What the structures tie up together. */
  collateral: number;
}

export interface CloseLeg {
  symbol: string;
  qty: number;
  /** Per share, what a held leg was opened at -- read by the risk chart
   * only, for each leg's own curve. */
  entry_price?: number | null;
}

export type OptionOrderType = "limit" | "market";

export interface CloseSpreadRequest {
  legs: CloseLeg[];
  qty: number;
  limit_price?: number;
  /** "market" sends no price; limit_price is then ignored. Default limit. */
  order_type?: OptionOrderType;
  client_order_id?: string;
}

export interface ClosePreview {
  legs: SpreadLeg[];
  qty: number;
  direction: SpreadDirection;
  net_mid: number;
  net_natural: number | null;
  suggested_limit: number;
  alpaca_limit_price: number;
  /** Resting closes already committing these legs: a close on top of them
   * is refused until they are cancelled. */
  working_orders: WorkingClose[];
}

/** Close a held leg and open its replacement as one decision -- backend
 * models.RollRequest. `limit_net` with `limit_direction` is the net per
 * package the roll must achieve (a credit at least this large, a debit at
 * most this large); null fills at the natural in the simulation. */
export interface RollRequest {
  close: CloseSpreadRequest;
  open: SpreadTicketRequest;
  limit_net?: number | null;
  limit_direction?: SpreadDirection | null;
  client_order_id?: string | null;
}

export interface RollNet {
  direction: SpreadDirection;
  mid: number;
  natural: number | null;
  suggested_limit: number;
}

export interface RollPreview {
  close: ClosePreview;
  open: ResolvedSpread;
  net: RollNet;
  /** The new leg's collateral less what the closed leg gives back. */
  collateral_delta: number;
  warnings: string[];
  can_submit: boolean;
}

/** The simulation books one package (`order`); Alpaca places two orders
 * and reports the open's refusal in `open_error` when the close went
 * through alone. */
export interface RollResponse {
  order: Order | null;
  close_order: Order | null;
  open_order: Order | null;
  open_error: string | null;
}

export interface TriggerCreateRequest {
  underlying: string;
  expiry: string;
  legs: CloseLeg[];
  qty: number;
  close_below?: number;
  close_above?: number;
  premium_below?: number;
  premium_above?: number;
}

/** "below 740 · above 775 · prem ≤ 1.20" for a trigger row. */
export function triggerBoundsLabel(t: {
  close_below: number | null;
  close_above: number | null;
  premium_below?: number | null;
  premium_above?: number | null;
}): string {
  const parts: string[] = [];
  if (t.close_below != null) parts.push(`below ${t.close_below}`);
  if (t.close_above != null) parts.push(`above ${t.close_above}`);
  if (t.premium_below != null) parts.push(`premium ≤ ${t.premium_below.toFixed(2)}`);
  if (t.premium_above != null) parts.push(`premium ≥ ${t.premium_above.toFixed(2)}`);
  return parts.join(" · ");
}

export interface OrderResponse {
  order: Order;
  /** The order went out, its stop/target could not be armed. */
  exits_error?: string | null;
}


/** One structure Claude proposed, already snapped onto listed strikes and
 * priced by the backend -- see backend app/ai/options_suggest.py. The
 * numbers in `spread` come from the same pricing path the ticket uses, not
 * from the model; `ticket` is what "Load into ticket" applies. */
export interface OptionsIdea {
  strategy: Strategy;
  strategy_label: string;
  headline: string;
  reason: string;
  risk_note: string;
  /** 1-10: how well the data supports this structure over the alternatives.
   * Not a probability of profit and not a recommendation strength. */
  conviction: number;
  ticket: SpreadTicketRequest;
  spread: ResolvedSpread;
}

/** What "Load into ticket" actually needs of a structure -- an OptionsIdea
 * and an OptimizerResult both are one. */
export interface LoadableStructure {
  strategy: Strategy;
  ticket: SpreadTicketRequest;
}

/** POST /trading/options/optimize -- see backend app/options/optimize.py.
 * Exactly one of horizon_expiry / horizon_date; budget and max_loss are per
 * position in dollars; strategies null = every family except income. */
export type OptimizerOutlook = "very_bearish" | "bearish" | "neutral" | "directional" | "bullish" | "very_bullish";

export interface OptimizeRequest {
  underlying: string;
  /** One target, or the low end of a range. Omitted when `target_points` is given. */
  target_low?: number | null;
  target_high?: number | null;
  /** Explicit target prices (a directional view: one below, one above). */
  target_points?: number[] | null;
  /** Or the target in implied moves, signed (+1 = one implied move above
   * the spot). The price it means is each horizon's own, which is what
   * makes a comparison across expiries fair -- see compareHorizons. */
  target_moves?: number | null;
  target_moves_both?: boolean;
  /** Which holding periods a comparison walks, in days to expiry. Left
   * out, the backend's own set (a week to a quarter). */
  sweep_dtes?: number[] | null;
  /** Which of OptionStrat's six views set the target; informational. */
  outlook?: OptimizerOutlook | null;
  /** 0 ranks by return on risk, 1 by chance of profit, between blends. */
  preference?: number;
  /** Leave out every expiry on or after the next earnings report. */
  avoid_earnings?: boolean;
  horizon_expiry?: string | null;
  horizon_date?: string | null;
  budget?: number | null;
  max_loss?: number | null;
  strategies?: Strategy[] | null;
  top_n?: number;
  /** The window of strikes around spot the chain is condensed to (0.12 by
   * default). The Earnings screen widens it in proportion to the implied
   * move: into a print the strikes a condor needs sit outside 12 %. */
  /** Drop a finalist whose market costs more than this share of its own
   * price to cross. */
  max_cross_fraction?: number | null;
  /** Narrowest multi-strike structure to offer, in dollars. Overrides the
   * width slider; 0 offers every width. */
  min_width?: number | null;
  /** 0 keeps the tightest pair around the target, 1 demands a structure
   * that spans the implied move; in between, that share of it. */
  width_preference?: number;
  /** What crossing may cost against the money the position puts up (20 %
   * by default). */
  max_cross_of_risk?: number | null;
  strike_pct_range?: number | null;
  /** The top of the delta band a condor may sell (0.40 by default), for
   * the same reason -- a print pushes the whole chain's deltas toward the
   * money. */
  condor_short_delta_max?: number | null;
  /** Load only the horizon's own expiry, so every leg expires there and
   * the P/L is intrinsic rather than resting on unchanged implied
   * volatility. Rules out calendars, which need two expiries. */
  horizon_only?: boolean;
  /** A structure already found (the Screener's row), kept in the list
   * whatever the ranking and the width floor make of it. */
  pinned?: { strategy: Strategy; expiry: string; strikes: number[] } | null;
}

/** One ranked structure: the pipeline's numbers (`spread`, the preview the
 * ticket would show) plus the optimizer's own -- P/L at the target on the
 * horizon date with IV unchanged, and that divided by the risk. Not a
 * probability. */
export interface OptimizerResult {
  rank: number;
  strategy: Strategy;
  strategy_label: string;
  /** The structure the request pinned (the Screener's row). */
  pinned?: boolean;
  expiry: string;
  legs_label: string;
  direction: "debit" | "credit";
  /** Per share, signed like the ticket: positive paid, negative received. */
  net_price: number;
  /** Distance from the package's mid to its natural, per share, and as a
   * share of the mid: what a limit at the mid waits for, and what taking
   * the market costs. Null when a leg has no two-sided quote. */
  cross_cost: number | null;
  cross_fraction: number | null;
  /** What crossing costs this whole package once, in dollars (entry only).
   * The ranking is net of it. */
  cross_total: number;
  /** Packages, sized so every card deploys the same budget. 1 without one. */
  qty: number;
  /** What the account puts up per position -- the denominator. */
  risk: number;
  pnl_at_target: number;
  pnl_min: number;
  pnl_mean: number;
  pnl_max: number;
  return_on_risk: number;
  pnl_at_target_after_cross: number;
  /** What the ranking sorts on: the return with the cross paid. */
  return_on_risk_after_cross: number;
  /** Probability that the position is ahead on the horizon date under a
   * lognormal at the chain's ATM IV with no drift -- the market's own
   * distribution, not a forecast. The bar it has to clear is the cost of
   * crossing the market, not zero. Null when no IV was available. */
  chance: number | null;
  /** Chance the underlying trades at `touch_at` (the nearest breakeven)
   * at any point before the horizon. Null without an IV or a breakeven. */
  touch?: number | null;
  touch_at?: number | null;
  /** P/L at the horizon across price and implied volatility -- the card's
   * own number is the middle IV row. Null when there is no implied move or
   * a leg has no IV. */
  scenario: ScenarioGrid | null;
  max_profit: number | null;
  max_loss: number | null;
  breakevens: number[];
  ticket: SpreadTicketRequest;
  spread: ResolvedSpread;
}

/** The scenario grid: prices across (spot plus multiples of the implied
 * move), implied volatility down (each leg's own IV scaled). */
export interface ScenarioGrid {
  /** Multiples of the implied move, one per price column. */
  moves: number[];
  prices: number[];
  implied_move: number;
  rows: { iv_shift: number; pnl: number[] }[];
  /** The widest gap between the IV rows at any one price, in dollars --
   * what the "IV unchanged" assumption is worth on this card. Zero when
   * every leg expires at the horizon. */
  iv_span: number;
}

/** One horizon of a comparison: the same view priced on that holding
 * period, with its own implied move and so its own target price. */
export interface HorizonRun {
  expiry: string;
  dte: number;
  /** Set instead of the rest when that horizon could not be built at all
   * (earnings avoided it, no two-sided strikes). */
  unavailable?: string;
  implied_move?: number | null;
  atm_iv?: number | null;
  target?: OptimizeResponse["target"];
  best?: OptimizerResult | null;
  results?: OptimizerResult[];
  skipped?: OptimizeSkipped;
  warnings?: string[];
}

export interface HorizonsResponse {
  underlying: string;
  spot: number;
  /** The target the runs share, in implied moves -- what makes them
   * comparable. Null when a price target was used instead. */
  target_moves: number | null;
  target_moves_both: boolean;
  runs: HorizonRun[];
  /** The distances asked for, in days -- what a row could not find a
   * listed expiry for simply does not appear. */
  dtes: number[];
  disclaimer: string;
}

export interface OptimizerRejected {
  strategy: Strategy;
  strategy_label: string;
  expiry: string;
  legs_label: string;
  rejected_because: string;
}

/** Every shape that was enumerated is either scored or counted here with
 * its reason -- "nothing reaches this target" and "everything was over
 * budget" are different answers. */
export interface OptimizeSkipped {
  total: number;
  scored: number;
  reasons: Record<string, number>;
}

export interface OptimizeResponse {
  underlying: string;
  spot: number;
  as_of: string;
  target: { low: number; high: number; points: number[] };
  outlook: OptimizerOutlook | null;
  preference: number;
  width_preference: number;
  /** One standard deviation of the move the market prices to the horizon (dollars). */
  implied_move: number | null;
  /** The widest a vertical was allowed to be, and the narrowest any
   * multi-strike structure could be, both in dollars. */
  max_vertical_width: number | null;
  min_width: number;
  atm_iv: number | null;
  horizon: { date: string; expiries_considered: string[] };
  /** The next report against the horizon; null when no calendar or no report is known. */
  earnings: { report_date: string; days_until: number; held_through: boolean; avoided: boolean } | null;
  results: OptimizerResult[];
  rejected: OptimizerRejected[];
  skipped: OptimizeSkipped;
  warnings: string[];
  disclaimer: string;
}

/** One past report and the stock's close-to-close move across it (the
 * close before the report date to the first close after -- two sessions,
 * because FMP's before/after-market timing is unreliable). */
export interface EarningsMoveOut {
  report_date: string;
  close_before: number;
  close_after: number;
  move_pct: number;
}

export interface EarningsEvents {
  /** The next report, or null when none is upcoming in FMP's rows. */
  report_date: string | null;
  days_until: number | null;
  history: EarningsMoveOut[];
  samples: number;
  median_abs_pct: number | null;
  mean_abs_pct: number | null;
  max_abs_pct: number | null;
  /** Why the history is empty, when it is. */
  history_note: string | null;
}

export interface MacroEventOut {
  date: string;
  /** FOMC · CPI · NFP · PCE · GDP · Jobs */
  label: string;
  event: string;
}

/** GET /trading/options/events/{underlying} -- see backend app/options/events.py. */
export interface OptionEventsResponse {
  underlying: string;
  today: string;
  earnings: EarningsEvents | null;
  macro: MacroEventOut[];
  iv: {
    atm_iv: number | null;
    rank: { percent: number; samples: number; low: number; high: number } | null;
    samples: number;
    realized_vol_20d: number | null;
    iv_over_realized: number | null;
    /** Set when the chain on screen is outside 20-90 DTE: the 30-60 day
     * expiry the rank and the ratio above were judged on instead. */
    reference: { atm_iv: number; expiry: string; dte: number } | null;
    /** The judged IV in the stock's volatility cone: the share of past
     * spells (as long as the expiry, over a year) that realised less. */
    cone: { percentile: number; window: number; spells: number; low: number; median: number; high: number } | null;
  };
  sources: { earnings: boolean; macro: boolean; iv_rank: boolean };
}

/** A structure that was proposed but could not be built or priced -- shown
 * rather than dropped, so a shorter list never silently reads as "nothing
 * appeals today". */
export interface RejectedOptionsIdea {
  strategy: Strategy;
  strategy_label: string;
  expiry: string;
  headline: string;
  reason: string;
  rejected_because: string;
}

/** What the model could actually see. Without it a suggestion made with
 * GEX, news and an IV rank looks identical to one made with none of them. */
export interface OptionsIdeaContextUsed {
  expiries: string[];
  has_gex: boolean;
  has_news: boolean;
  has_earnings: boolean;
  iv_rank_samples: number;
}

/** POST /api/trading/options/idea */
export interface OptionsIdeaResponse {
  underlying: string;
  spot: number;
  ideas: OptionsIdea[];
  rejected: RejectedOptionsIdea[];
  disclaimer: string;
  context_used: OptionsIdeaContextUsed;
}

/** Commitments of Traders for the futures behind a commodity ETF -- backend
 * app/market_data/cot.py. Weekly, three days stale on arrival, and context
 * rather than a signal. Null for every symbol the CFTC does not cover. */
export interface CotReading {
  symbol: string;
  contract: string;
  /** What the speculative side is called in this report: "managed money"
   * in a commodity, "leveraged funds" in a financial future. */
  spec_label: string;
  hedge_label: string;
  report_date: string;
  open_interest: number;
  spec_net: number;
  spec_net_pct_oi: number | null;
  /** Mid-rank of the net (as a share of open interest) over three years. */
  spec_net_percentile: number | null;
  hedge_net: number;
  weeks: number;
  /** Set only at the extremes, and worded as "crowded", not as a call. */
  note: string | null;
  /** Why the raw sign would mislead on this contract (index futures). */
  caveat: string | null;
}

/** The options screener -- backend app/options/screener.py. */
export type ScreenBias = "sell_premium" | "buy_premium" | "neutral";

/** What is being screened for. The shared criteria describe a chain; each
 * strategy adds what its own shape needs (a wing to buy, a credit against
 * the width, a slope between two expiries). */
export type ScreenStrategy =
  | "cash_secured_put"
  | "covered_call"
  | "credit_spread"
  | "iron_condor"
  | "debit_spread"
  | "long_option"
  | "calendar";

export interface ScreenRequest {
  /** Which side a vertical is written on (credit: bull put / bear call;
   * debit: bear put / bull call). Ignored by the fixed-side strategies. */
  side?: OptionKind;
  /** Credit, expectancy and extremes at the mids or at the natural. */
  price_at?: "mid" | "natural";
  /** The row's structure at other deltas too; 2 adds a second expiry. */
  candidates?: boolean;
  candidate_expiries?: 1 | 2;
  /** Omitted with `scan_universe`: stage one picks the list. */
  symbols?: string[] | null;
  /** Screen the tradable universe: stage one narrows it on price and
   * dollar volume (free -- both are already on the universe entry) and
   * only the survivors cost a chain fetch. */
  scan_universe?: boolean;
  limit?: number;
  min_dollar_volume?: number;
  min_price?: number;
  max_price?: number;
  strategy?: ScreenStrategy;
  dte_min?: number;
  dte_max?: number;
  min_open_interest?: number;
  /** The bought wing's distance from the short, in points. Omitted leaves
   * it at the backend's share of spot. */
  wing_points?: number;
  max_spread_fraction?: number;
  short_delta_min?: number;
  short_delta_max?: number;
  avoid_earnings?: boolean;
  /** What a report inside the expiry means. "avoid" fails any; "early"
   * passes one in the first third of the position's life, where the crush
   * lands while the strikes are still far away; "ignore" does not judge. */
  earnings_policy?: "avoid" | "early" | "ignore";
}

/** One criterion: the number found, the verdict, and why. `passed` is null
 * when the number could not be had -- unknown, never a pass. */
export interface ScreenCriterion {
  key: string;
  label: string;
  value: number | null;
  passed: boolean | null;
  detail: string;
}

export interface ScreenShortLeg {
  symbol: string;
  strike: number;
  delta: number;
  in_band: boolean;
  bid: number | null;
  ask: number | null;
  mid: number | null;
  open_interest: number;
  spread_fraction: number | null;
}

export interface ScreenVertical {
  short_strike: number;
  long_strike: number;
  width: number;
  credit: number;
  /** What comes back as credit per dollar of width risked. */
  credit_to_width: number;
  wing_open_interest: number;
  wing_spread_fraction: number | null;
}

/** The structure the screen names, valued across the implied distribution
 * at expiry -- max profit and loss, the chance of each, and the expected
 * value, which is the product a screener sorted by max profit hides. */
export interface ScreenOutcome {
  expected_value: number;
  win_probability: number;
  loss_probability: number;
  max_profit: number | null;
  max_loss: number | null;
  risk_reward: number | null;
  /** What the numbers above are priced at, and both credits per share. */
  price_at?: "mid" | "natural";
  credit?: number;
  credit_natural?: number;
  /** Where the payoff at expiry crosses zero, and how far the nearest of
   * them is from the price -- as a fraction and in sigmas to expiry. */
  breakevens?: number[];
  to_breakeven_pct?: number | null;
  to_breakeven_sigma?: number | null;
  /** The ATM-level volatility at which the model values the structure at
   * its credit (debit): Natenberg's margin for error against realised. */
  breakeven_vol?: number | null;
}

/** The row's structure at another delta (or expiry) -- backend
 * screener.candidates_on. */
export interface ScreenCandidate {
  expiry: string;
  dte: number;
  delta_target: number;
  short_put: ScreenShortLeg | null;
  short_call: ScreenShortLeg | null;
  put_spread: ScreenVertical | null;
  call_spread: ScreenVertical | null;
  outcome: ScreenOutcome;
}

export interface ScreenRow {
  symbol: string;
  candidates?: ScreenCandidate[];
  expiry: string | null;
  dte: number | null;
  spot: number | null;
  atm_iv: number | null;
  realised_vol: number | null;
  /** The ATM straddle's move to the expiry's 16:00 ET close (for a 0DTE, the
   * rest of today): dollars, share of spot, the band, and the hours left. */
  expected_move?: {
    move: number;
    pct: number;
    one_sigma: number;
    low: number;
    high: number;
    strike: number;
    hours_left: number;
  } | null;
  /** The volatility expected over the expiry's life (20-session blended
   * toward the past year's). */
  forecast_vol?: number | null;
  /** Set when the screened expiry is outside 20-90 DTE: the 30-60 day
   * expiry iv_rv_ratio and iv_rank were judged on instead. */
  ref_expiry: string | null;
  ref_dte: number | null;
  ref_iv: number | null;
  iv_rv_ratio: number | null;
  iv_rank: number | null;
  iv_rank_samples: number;
  /** The judged IV in the volatility cone (0-100) and the spell length in sessions. */
  cone_pct: number | null;
  cone_window: number | null;
  /** Null when the expiry reported none at all -- Alpaca leaves the field
   * unset for stretches of the session, which is "not knowable" and not a
   * chain with nothing open in it. */
  open_interest: number | null;
  /** Contracts traded today across this expiry; null without day bars. */
  option_volume: number | null;
  /** That volume against the open interest. Above 1 the expiry is being
   * built today rather than carried. */
  volume_oi_ratio: number | null;
  short_put: ScreenShortLeg | null;
  short_call: ScreenShortLeg | null;
  /** The vertical built off each short leg, where the chain had a wing. */
  put_spread: ScreenVertical | null;
  call_spread: ScreenVertical | null;
  /** Each vertical valued under the volatility its own strikes trade at.
   * Not two halves of `outcome`, which is one expectation under one
   * distribution: these say whether a side is priced above or below what
   * its own corner of the smile implies, which is what tells you which
   * side is carrying the structure. */
  put_outcome: ScreenOutcome | null;
  call_outcome: ScreenOutcome | null;
  /** Null where the screen judged a chain rather than a structure (a long
   * option, a calendar). */
  outcome: ScreenOutcome | null;
  /** The structure's max loss as a share of the account's equity -- the
   * size decision, not the structure's own reward ratio. Null without an
   * account to measure against. */
  risk_share: number | null;
  /** The calendar's second expiry and the slope to it. */
  back_expiry: string | null;
  back_iv: number | null;
  term_ratio: number | null;
  earnings_date: string | null;
  criteria: ScreenCriterion[];
  passed: number;
  scored: number;
  note: string | null;
}

/** What stage one did, when it ran: how many names it looked at, how many
 * got a chain, and what the rest fell on. Null for a named list. */
export interface ScreenPreselection {
  considered: number;
  selected: number;
  dropped: Record<string, number>;
}

export interface ScreenResponse {
  as_of: string;
  /** Set only on a run read back from the store: when it was written. */
  stored_at?: string;
  preselection: ScreenPreselection | null;
  strategy: ScreenStrategy;
  /** The vertical's side, and the sides picked and judged (older stored
   * runs carry neither: both sides). */
  side?: OptionKind;
  sides?: OptionKind[];
  /** "bull put", "bear call"… for a vertical. */
  structure?: string | null;
  price_at?: "mid" | "natural";
  /** Left out under "avoid": every expiry in the window holds the report. */
  excluded_by_earnings?: { symbol: string; earnings_date: string | null }[];
  /** Left out as untradable: a written structure with no credit once every
   * leg is crossed. */
  excluded_no_credit?: string[];
  bias: ScreenBias;
  criteria: {
    dte: [number, number];
    min_open_interest: number;
    max_spread_fraction: number;
    short_delta: [number, number];
    avoid_earnings: boolean;
    /** What a report inside the expiry meant for this run. */
    earnings_policy: "avoid" | "early" | "ignore";
    /** Where "early" ends, as a share of the position's life. */
    early_earnings_fraction: number;
    rich_iv_ratio: number;
    cheap_iv_ratio: number;
    rich_iv_rank?: number;
    cheap_iv_rank?: number;
  };
  rows: ScreenRow[];
  disclaimer: string;
}

/** One side of the chart's delta lines: the listed strike and its delta. */
export interface DeltaLevelSide {
  strike: number;
  delta: number;
}

/** GET /trading/options/delta-levels/{underlying} -- backend
 * app/options/delta_levels.py. */
export interface DeltaLevelsResponse {
  symbol: string;
  expiry: string;
  dte: number;
  /** The |delta| asked for. */
  delta: number;
  spot: number;
  put: DeltaLevelSide | null;
  call: DeltaLevelSide | null;
}

/** One calibration line of the track record -- backend app/options/track_record.py. */
export interface TrackSummary {
  n: number;
  /** Mean predicted chance of profit. */
  predicted: number | null;
  /** Share that won, held to expiry at the natural. */
  actual: number | null;
  /** 95 % Wilson interval of `actual`. */
  ci: [number, number] | null;
  avg_pnl: number | null;
  avg_return_on_risk: number | null;
}

export interface TrackBucket extends TrackSummary {
  range: [number, number];
}

export interface TrackReport {
  overall: TrackSummary;
  by_chance: TrackBucket[];
  by_margin: TrackBucket[];
  touch: { n: number; predicted: number; actual: number } | null;
}

export interface TrackRecent {
  source: "screen" | "ticket";
  account: string;
  strategy: string;
  underlying: string;
  expiry: string;
  price: number;
  chance: number | null;
  status: "open" | "resolved" | "unresolvable";
  settle: number | null;
  pnl: number | null;
  won: number | null;
  recorded_on: string;
}

export interface TrackRecordResponse {
  forward: ({ available: true; recorded: number; open: number; resolved: number; unresolvable: number;
    next_expiry: string | null; first_recorded: string | null; by_source: Record<"screen" | "ticket", TrackReport>;
    recent: TrackRecent[] } & TrackReport) | { available: false };
  historical: ({ available: true; symbols: number; from: string | null; to: string | null; dte: number;
    step_sessions: number; by_delta: (TrackSummary & { short_delta: number })[] } & TrackReport)
    | { available: false; reason?: string };
}

/** GET /trading/options/barchart-screens and POST .../import -- backend
 * app/options/barchart_screener.py. Prices per share, at the natural. */
export interface BarchartScreenFile {
  name: string;
  modified: number;
  size: number;
}

export interface BarchartScreenRow {
  symbol: string;
  price: number | null;
  expiry: string;
  dte: number | null;
  strategy: Strategy | null;
  legs: { strike: number; kind: "put" | "call"; side: "buy" | "sell"; price: number | null }[];
  net: number | null;
  breakeven_up: number | null;
  breakeven_down: number | null;
  max_profit: number | null;
  max_loss: number | null;
  iv_rank: number | null;
  loss_prob: number | null;
  ticket: SpreadTicketRequest | null;
  ours?: {
    note?: string;
    /** Today's natural for the same strikes; our figures are priced at it
     * ("today"), or at the file's net when a leg is not quoted ("file"). */
    net_now?: number | null;
    priced_at?: "today" | "file";
    atm_iv?: number | null;
    spot?: number;
    loss_prob_flat?: number;
    loss_prob_skew?: number;
    skew_fitted?: boolean;
    expected_value?: number;
    /** EV at the realised-vol forecast, and that forecast. */
    expected_value_rv?: number;
    rv_forecast?: number;
    earnings_date?: string | null;
    earnings_inside?: boolean;
    iv_rank?: number | null;
    /** The widest leg's bid/ask against its mid. */
    worst_quote?: number | null;
    to_breakeven_pct?: number | null;
    to_breakeven_sigma?: number | null;
    /** Whether Optimize would keep this structure as a card: the
     * Optimizer's own gates run on the import's chain (no broker preview). */
    optimizer?: { go: boolean; reason: string | null };
    /** The screen's verdict: each check, and whether all known ones pass. */
    checks?: { key: string; label: string; passed: boolean | null; detail: string }[];
    passed?: boolean;
    score?: number;
    of?: number;
  };
}

export interface BarchartImportResponse {
  file: string;
  /** The session the file's prices are from, and whether that is before today. */
  as_of: string | null;
  today: string;
  stale: boolean;
  rows_total: number;
  checked: number;
  rows: BarchartScreenRow[];
  problems: string[];
}

/** One leg of a closed spread -- its own round trip in the trade record. */
export interface ClosedSpreadLeg {
  trade_id: string;
  symbol: string;
  kind: OptionKind;
  strike: number;
  expiry: string;
  side: "long" | "short";
  qty: number;
  /** Per share. */
  entry: number;
  exit: number;
  pnl: number;
  outcome: "closed" | "expired" | "assigned" | "exercised";
  closed_at: string;
}

/** GET /trading/closed-spreads -- see backend app/options/closed_spreads.py. */
export interface ClosedSpread {
  /** "spread:<first leg's trade id>"; the journal keys its notes by it. */
  id: string;
  underlying: string;
  strategy: string;
  expiry: string;
  qty: number;
  opened_at: string;
  closed_at: string;
  /** Per share, signed like a ticket: positive paid (debit), negative received. */
  entry_net: number;
  exit_net: number;
  pnl: number;
  /** "expired", "closed", or several joined with " + ". */
  outcome: string;
  held_days: number;
  legs: ClosedSpreadLeg[];
}

export interface ClosedSpreadBucket {
  date?: string;
  week_start?: string;
  count: number;
  wins: number;
  pnl: number;
}

export interface ClosedSpreadsResponse {
  range: string;
  spreads: ClosedSpread[];
  summary: {
    count: number;
    wins: number;
    losses: number;
    win_rate: number | null;
    pnl: number;
    avg_win: number | null;
    avg_loss: number | null;
    best: number | null;
    worst: number | null;
  };
  days: ClosedSpreadBucket[];
  weeks: ClosedSpreadBucket[];
}
