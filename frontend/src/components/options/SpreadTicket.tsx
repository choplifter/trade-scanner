import { useEffect, useRef, useState } from "react";
import type { OptionEventsResponse } from "../../types/options";
import { DEFAULT_RATIO, RatioSelect } from "../trading/RatioSelect";
import { KeyFigures, keyFigures } from "./KeyFigures";
import { NATENBERG, withBook } from "./bookRefs";

import { OrderRejectedError } from "../../api/http";
import { previewSpread, submitSpread } from "../../api/options";
import {
  exitAt,
  exitError,
  exitRatio,
  exitSides,
  exitTitle,
  roleLabel,
  sideRole,
  startingExits,
  targetForRatio,
  type ExitField,
} from "../../utils/optionExits";
import { useReplaySession } from "../../hooks/useReplaySession";
import { useFollowedQuotes } from "../../hooks/useLiveQuotes";
import { netPrices, withLive } from "../../utils/liveQuote";
import { liveConfirmed, modeBadge, type TradingMode } from "../../api/tradingMode";
import { useSpreadLevelsContext } from "../../context/SpreadLevelsContext";
import {
  SHORT_DELTA_MAX,
  SHORT_DELTA_MIN,
  SHORT_OFFSET_MAX,
  shortTargetGroup,
  type ResolvedSpread,
  type ShortTarget,
} from "../../types/options";
import {
  BUTTERFLY_STRATEGIES,
  DEBIT_STRATEGIES,
  INCOME_STRATEGIES,
  LEGS_STRATEGIES,
  SINGLE_LEG_STRATEGIES,
  STRATEGY_GROUPS,
  STRATEGY_LABELS,
  TIME_STRATEGIES,
  optionsLevelRequired,
  type ChainResponse,
  type ExpiryInfo,
  type Payoff,
  type OptionKind,
  type OptionOrderType,
  type OptionsAccountResponse,
  type SpreadPreview,
  type SpreadTicketRequest,
  type Strategy,
  type TicketLeg,
} from "../../types/options";
import type { TradingRejection } from "../../types/trading";
import { symbolDragProps } from "../../utils/dragSymbol";
import { formatExpiry, formatLeg, formatStrike } from "../../utils/occ";
import { formatMoney } from "../../utils/format";
import { GreeksLine, VolMargin } from "./PositionRisk";
import { getSettings, updateSettings } from "../../api/settings";
import { Modal } from "../common/Modal";
import { LiveConfirmField } from "../trading/LiveConfirmField";
import {
  isButterfly,
  isCondor,
  isIronButterfly,
  isSingle,
  isStrangle,
  isTime,
  legLevels,
  type Legs,
  type PickContext,
} from "./legPicker";
import { PayoffChart } from "./PayoffChart";
import { publishTicketPayoff } from "./ticketPayoff";
import {
  BUILDER_TEMPLATES,
  type BuilderTemplate,
  MAX_BUILDER_LEGS,
  MAX_BUILDER_RATIO,
  builderLabel,
  builderLevels,
  builderTicket,
  levelForBuilder,
  nakedLegs,
  type BuilderLeg,
} from "./builderLegs";

import { getStored, setStored } from "../../api/prefs";

/** Widget-local hotkeys (see OptionsWidget); only the original spreads
 * have one, 0-4 belong to the equity ticket. */
const STRATEGY_HOTKEY: Partial<Record<Strategy, number>> = {
  bull_call: 5,
  bear_put: 6,
  bull_put: 7,
  bear_call: 8,
  iron_condor: 9,
};
const PREVIEW_DEBOUNCE_MS = 300;
const RISK_OPEN_KEY = "options:riskChartOpen";

interface SpreadTicketProps {
  /** A size handed over with a loaded structure (the Optimizer's sizing);
   * a new seq sets the quantity once, the user's edits stand after that. */
  qtyPreset?: { qty: number; seq: number } | null;
  symbol: string;
  expiry: string;
  chain: ChainResponse | null;
  strategy: Strategy;
  onStrategy: (strategy: Strategy) => void;
  width: number;
  onWidth: (width: number) => void;
  legs: Legs | null;
  onResetLegs: () => void;
  account: OptionsAccountResponse | null;
  /** The symbol's events (IV/RV, earnings) for the key figures. */
  events?: OptionEventsResponse | null;
  mode: TradingMode;
  onSubmitted: () => void;
  /** Clicking a leg in the summary loads that contract's premium chart. */
  onSelectSymbol?: (symbol: string) => void;
  /** Calendar/diagonal controls: the kind traded, the later expiry (and
   * the choices), and which expiry a chain click sets. */
  ctx: PickContext;
  expiries: ExpiryInfo[];
  onTimeKind: (kind: OptionKind) => void;
  onLongExpiry: (expiry: string) => void;
  onPicking: (which: "short" | "long") => void;
  /** How far out the auto-pick puts the short leg(s) for this strategy's
   * group; undefined for shapes without a short-distance setting. */
  shortTarget?: ShortTarget;
  onShortTarget?: (target: ShortTarget) => void;
  /** The builder's legs (strategy "custom"); empty for every other shape. */
  builder: BuilderLeg[];
  /** The built package is written against held shares (collar, protective put). */
  withShares: boolean;
  onWithShares: (on: boolean) => void;
  onTemplate: (template: BuilderTemplate) => void;
  onAddLeg: () => void;
  onUpdateLeg: (id: string, patch: Partial<Omit<BuilderLeg, "id">>) => void;
  onRemoveLeg: (id: string) => void;
}

function randomUUID(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : String(Date.now());
}

const money = formatMoney;

function loadRiskOpen(): boolean {
  try {
    return getStored(RISK_OPEN_KEY) !== "closed";
  } catch {
    return true;
  }
}

function legsLabel(strategy: Strategy, legs: Legs, ctx: PickContext): string {
  const k = (kind: OptionKind) => (kind === "call" ? "C" : "P");
  if (isCondor(legs)) {
    return `${formatStrike(legs.put_long)}/${formatStrike(legs.put_short)}P · ${formatStrike(legs.call_short)}/${formatStrike(legs.call_long)}C`;
  }
  if (isIronButterfly(legs)) return `${formatStrike(legs.put_long)}P / ${formatStrike(legs.body)} / ${formatStrike(legs.call_long)}C`;
  if (isButterfly(legs)) {
    return `${formatStrike(legs.low)}/${formatStrike(legs.mid)}×2/${formatStrike(legs.high)}${k(strategy === "call_butterfly" ? "call" : "put")}`;
  }
  if (isStrangle(legs)) return `${formatStrike(legs.put)}P / ${formatStrike(legs.call)}C`;
  if (isTime(legs)) {
    const kind = k(ctx.timeKind ?? "call");
    const strikes =
      legs.short_strike === legs.long_strike
        ? formatStrike(legs.short_strike)
        : `${formatStrike(legs.short_strike)}/${formatStrike(legs.long_strike)}`;
    return `${strikes}${kind} · long ${formatExpiry(legs.long_expiry)}`;
  }
  if (isSingle(legs)) {
    if (strategy === "long_straddle") return `${formatStrike(legs.strike)} straddle`;
    return `${formatStrike(legs.strike)}${k(strategy === "long_call" || strategy === "covered_call" ? "call" : "put")}`;
  }
  return `${formatStrike(legs.long)}/${formatStrike(legs.short)}${k(strategy === "bull_call" || strategy === "bear_call" ? "call" : "put")}`;
}

/** The request body for the backend: strike fields for the original
 * shapes, an explicit legs list for the newer ones. */
export function ticketFor(
  symbol: string,
  strategy: Strategy,
  expiry: string,
  qty: number,
  legs: Legs,
  ctx: PickContext,
): SpreadTicketRequest {
  const base = { underlying: symbol, strategy, expiry, qty };
  if (!LEGS_STRATEGIES.has(strategy)) {
    if (isSingle(legs)) return { ...base, long_strike: legs.strike };
    if (isCondor(legs)) {
      return {
        ...base,
        put_long_strike: legs.put_long,
        put_short_strike: legs.put_short,
        call_short_strike: legs.call_short,
        call_long_strike: legs.call_long,
      };
    }
    if ("long" in legs && "short" in legs) return { ...base, long_strike: legs.long, short_strike: legs.short };
    return base;
  }
  const kind = ctx.timeKind ?? "call";
  let list: TicketLeg[] = [];
  if (isSingle(legs)) {
    if (strategy === "long_straddle") {
      list = [
        { kind: "put", strike: legs.strike, side: "buy" },
        { kind: "call", strike: legs.strike, side: "buy" },
      ];
    } else if (strategy === "covered_call") list = [{ kind: "call", strike: legs.strike, side: "sell" }];
    else if (strategy === "cash_secured_put") list = [{ kind: "put", strike: legs.strike, side: "sell" }];
  } else if (isStrangle(legs)) {
    list = [
      { kind: "put", strike: legs.put, side: "buy" },
      { kind: "call", strike: legs.call, side: "buy" },
    ];
  } else if (isButterfly(legs)) {
    const k: OptionKind = strategy === "call_butterfly" ? "call" : "put";
    list = [
      { kind: k, strike: legs.low, side: "buy" },
      { kind: k, strike: legs.mid, side: "sell", ratio: 2 },
      { kind: k, strike: legs.high, side: "buy" },
    ];
  } else if (isIronButterfly(legs)) {
    list = [
      { kind: "put", strike: legs.put_long, side: "buy" },
      { kind: "put", strike: legs.body, side: "sell" },
      { kind: "call", strike: legs.body, side: "sell" },
      { kind: "call", strike: legs.call_long, side: "buy" },
    ];
  } else if (isTime(legs)) {
    list = [
      { kind, strike: legs.short_strike, side: "sell" },
      { kind, strike: legs.long_strike, side: "buy", expiry: legs.long_expiry },
    ];
  }
  return { ...base, legs: list };
}

/** Builds and prices the position. Everything money-related comes from
 * the server's preview (app/options/service.py) -- the ticket never does
 * the risk math itself, so what is shown is what the ceilings gate. */
/** The limit a ticket starts with: the mid (better price, but on paper
 * an MLEG order only fills against the natural and rests otherwise) or the
 * natural (fills at once). The setting decides; the natural falls back to
 * the mid when a leg has no quote. */
export function prefillLimit(mid: number, natural: number | null, mode = getSettings().optionsLimitMode): number {
  return mode === "natural" && natural != null ? natural : mid;
}

/** Whether the limit about to be sent crosses the market, and by how far
 * it misses when it does not.
 *
 * The numbers were already on the ticket -- the limit above, the natural
 * beside it -- but reading a resting limit out of two figures is exactly
 * the step that gets skipped, and a package that rests looks identical to
 * one that fills until it doesn't. Both directions reduce to the same
 * comparison: a debit crosses when it pays at least the natural, a credit
 * when it asks no more than the natural pays.
 *
 * It also catches the quiet case where the natural is unavailable for a
 * moment (a leg without a two-sided quote): the prefill then falls back to
 * the mid while the toggle still reads Natural, and the ticket would
 * otherwise say nothing about it. */
function CrossHint({ spread, limit }: { spread: ResolvedSpread; limit: string }) {
  // The typed limit, not the preview's own suggestion: the preview prices
  // the *shape* and returns the limit it would suggest, which stays at the
  // mid however the field is edited. Comparing that would call every
  // ticket resting, including the ones already moved to the natural.
  const typed = Number(limit.replace(",", "."));
  if (!Number.isFinite(typed) || typed <= 0) return null;
  if (spread.net_natural == null) {
    return (
      <span className="order-hint" title="One leg has no two-sided quote, so there is no natural price to compare with. A limit prefilled from Natural falls back to the mid, which rests rather than crosses.">
        {" "}
        · no natural to compare with
      </span>
    );
  }
  const debit = spread.direction === "debit";
  const gap = debit ? spread.net_natural - typed : typed - spread.net_natural;
  if (gap <= 0.0001) {
    return (
      <span className="order-cross fills" title="This limit crosses the market: it pays at least, or asks no more than, what taking the other side gives. Quotes, not fills -- the size has to be there too, and these numbers move by the second.">
        {" "}
        · crosses now
      </span>
    );
  }
  return (
    <span
      className="order-cross rests"
      title={`This limit does not cross the market. ${debit ? "Taking the offer costs" : "Taking the bid pays"} ${spread.net_natural.toFixed(2)}, and this ${debit ? "pays" : "asks"} ${typed.toFixed(2)} -- the market has ${gap.toFixed(2)} per share to travel before it can fill. Submit it to rest, or press Natural to move the limit onto the market.`}
    >
      {" "}
      · rests, {gap.toFixed(2)} from crossing
    </span>
  );
}

/** The order as it would go out, in one line: type, price and where that
 * price sits (at the mid, at the natural, or typed), time in force. */
export function orderSummary({
  market,
  tif,
  limit,
  mid,
  natural,
  direction,
}: {
  market: boolean;
  tif: "day" | "gtc";
  limit: number | null;
  mid: number | null;
  natural: number | null;
  direction: "debit" | "credit" | null;
}): string {
  const side = direction ? ` ${direction}` : "";
  if (market) return `Market${natural != null ? ` ≈ ${natural.toFixed(2)}${side}` : ""} · Day (market orders are day only)`;
  // The prefill writes the mid / natural as toFixed(2): compared the same way.
  const at = (v: number | null) => v != null && limit != null && v.toFixed(2) === limit.toFixed(2);
  const where = limit == null ? "at the mid" : at(mid) ? "= mid" : at(natural) ? "= natural" : "your price";
  const price = limit != null ? ` ${limit.toFixed(2)}${side}` : mid != null ? ` ${mid.toFixed(2)}${side}` : "";
  return `Limit${price} (${where}) · ${tif === "gtc" ? "GTC — rests until filled or cancelled" : "Day — cancelled at the close if unfilled"}`;
}

/** Mid | Natural: which price the tickets prefill. Persists in settings.
 * `disabled` while there is no priced preview to read a mid or natural
 * from: a click then has nothing to fill, and a button that does nothing
 * reads as broken where a greyed one reads as "not yet". */
export function LimitModeToggle({
  onChange,
  disabled = false,
}: {
  onChange?: (mode: "mid" | "natural") => void;
  disabled?: boolean;
}) {
  const [mode, setMode] = useState(getSettings().optionsLimitMode);
  const pick = (next: "mid" | "natural") => {
    updateSettings({ optionsLimitMode: next });
    setMode(next);
    onChange?.(next);
  };
  return (
    <span
      className="timeframe-selector"
      role="group"
      aria-label="Limit prefill"
      title={
        disabled
          ? "Waiting for the preview -- there is no mid or natural to fill in yet."
          : "Mid: better price, may rest unfilled on paper. Natural: bid/ask, fills at once."
      }
    >
      <button type="button" className="timeframe-button" aria-pressed={mode === "mid"} disabled={disabled} onClick={() => pick("mid")}>
        Mid
      </button>
      <button type="button" className="timeframe-button" aria-pressed={mode === "natural"} disabled={disabled} onClick={() => pick("natural")}>
        Natural
      </button>
    </span>
  );
}

/** Limit | Market for one order. Not persisted: every ticket starts at
 * Limit, so a market order is a choice made for that order. */
export function OrderTypeToggle({
  value,
  onChange,
}: {
  value: OptionOrderType;
  onChange: (type: OptionOrderType) => void;
}) {
  return (
    <span
      className="timeframe-selector"
      role="group"
      aria-label="Order type"
      title="Limit: at most / at least the price typed. Market: fills at once at whatever the market gives -- on a wide spread, far from the mid."
    >
      <button type="button" className="timeframe-button" aria-pressed={value === "limit"} onClick={() => onChange("limit")}>
        Limit
      </button>
      <button type="button" className="timeframe-button" aria-pressed={value === "market"} onClick={() => onChange("market")}>
        Market
      </button>
    </span>
  );
}

/** Day | GTC for an opening limit order. Not persisted, like the order
 * type: a day order is the default, resting past the close a choice. */
export function TimeInForceToggle({ value, onChange }: { value: "day" | "gtc"; onChange: (tif: "day" | "gtc") => void }) {
  return (
    <span
      className="timeframe-selector"
      role="group"
      aria-label="Time in force"
      title="Day: cancelled by Alpaca at the close (16:00 New York) if not filled. GTC: rests until it fills or you cancel it -- check it now and then, the market moves on overnight."
    >
      <button type="button" className="timeframe-button" aria-pressed={value === "day"} onClick={() => onChange("day")}>
        Day
      </button>
      <button type="button" className="timeframe-button" aria-pressed={value === "gtc"} onClick={() => onChange("gtc")}>
        GTC
      </button>
    </span>
  );
}

const EXIT_FIELDS = ["close_below", "close_above"] as const;
const NO_EXITS: Record<ExitField, string> = { close_below: "", close_above: "" };

/** The result of closing there, by the model: the option's value at that
 * price today, implied volatility unchanged. */
function ExitEstimate({ payoff, price }: { payoff: Payoff | null; price: number }) {
  const at = exitAt(payoff, price);
  if (!at) return null;
  return (
    <span
      className={at.pl < 0 ? "delta-down" : "delta-up"}
      title="Estimated profit or loss of the whole position if the price got there now: implied volatility unchanged, no spread paid on the way out. Later it is less for a bought option, time decay counts against it."
    >
      {" "}
      ≈ {at.pl < 0 ? "−" : "+"}
      {money(Math.abs(at.pl))}
    </span>
  );
}

/** Mid, natural and whether the limit crosses, off the legs' streamed
 * quotes. Its own component, so a quote re-renders this line only; the
 * figures calculated from the price follow with the next preview. */
function LivePrices({ spread, chain, limit }: { spread: ResolvedSpread; chain: ChainResponse | null; limit: string | null }) {
  const streamed = chain != null && chain.feed !== "replay";
  const quoteOf = useFollowedQuotes(streamed ? spread.legs.map((leg) => leg.symbol) : []);
  const asOfMs = streamed ? Date.parse(chain.as_of) : Infinity;
  const legs = spread.legs.map((leg) => withLive(leg, quoteOf(leg.symbol), asOfMs));
  const moved = legs.some((leg, i) => leg !== spread.legs[i]);
  const net = moved ? netPrices(legs, spread.direction) : null;
  const shown = net?.mid != null ? { ...spread, net_mid: net.mid, net_natural: net.natural } : spread;
  return (
    <>
      mid {shown.net_mid.toFixed(2)}
      {shown.net_natural != null ? ` · natural ${shown.net_natural.toFixed(2)}` : ""} · spot{" "}
      {(streamed && chain.underlying === spread.underlying ? chain.spot : spread.spot).toFixed(2)} · {spread.dte}d
      {limit != null && <CrossHint spread={shown} limit={limit} />}
    </>
  );
}

export function SpreadTicket({
  symbol,
  expiry,
  chain,
  strategy,
  onStrategy,
  width,
  onWidth,
  shortTarget,
  onShortTarget,
  legs,
  onResetLegs,
  account,
  events = null,
  mode,
  onSubmitted,
  onSelectSymbol,
  ctx,
  expiries,
  onTimeKind,
  onLongExpiry,
  onPicking,
  builder,
  withShares,
  onWithShares,
  onTemplate,
  onAddLeg,
  onUpdateLeg,
  onRemoveLeg,
  qtyPreset = null,
}: SpreadTicketProps) {
  const [qty, setQty] = useState("1");
  useEffect(() => {
    if (qtyPreset) setQty(String(qtyPreset.qty));
  }, [qtyPreset]);
  const [limit, setLimit] = useState("");
  const [limitEdited, setLimitEdited] = useState(false);
  const [orderType, setOrderType] = useState<OptionOrderType>("limit");
  const [tif, setTif] = useState<"day" | "gtc">("day");
  const market = orderType === "market";
  const [preview, setPreview] = useState<SpreadPreview | null>(null);
  const [pricing, setPricing] = useState(false);
  const [rejection, setRejection] = useState<TradingRejection | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [liveTyped, setLiveTyped] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [placed, setPlaced] = useState<string | null>(null);
  const [riskOpen, setRiskOpen] = useState(loadRiskOpen);
  const timerRef = useRef<number | null>(null);
  const clientOrderIdRef = useRef<string | null>(null);
  const { setLevels, setExits: publishExits } = useSpreadLevelsContext();
  const [exits, setExits] = useState(NO_EXITS);
  // The target follows the stop at this ratio until it is set by hand.
  const [ratio, setRatio] = useState(DEFAULT_RATIO);
  const [ownTarget, setOwnTarget] = useState(false);
  const clearExits = () => {
    setExits(NO_EXITS);
    setOwnTarget(false);
  };
  useEffect(clearExits, [symbol]);

  const building = strategy === "custom";
  // A built package has no declared direction: what the legs come to is
  // what it is, and the preview says which way round that is.
  const direction = building ? (preview?.spread.direction ?? "debit") : DEBIT_STRATEGIES.has(strategy) ? "debit" : "credit";
  const single = SINGLE_LEG_STRATEGIES.has(strategy);
  const income = INCOME_STRATEGIES.has(strategy);
  const time = TIME_STRATEGIES.has(strategy);
  const perContract = single || strategy === "long_straddle" || strategy === "long_strangle";
  const unit = perContract ? "contract" : "spread";
  // Width, the short-distance target and Auto-pick all describe how a
  // named shape is laid out; the builder is laid out by hand.
  const showWidth = !building && !single && !time && strategy !== "long_straddle" && strategy !== "long_strangle";
  const qtyNum = Math.floor(Number(qty));
  const qtyOk = Number.isFinite(qtyNum) && qtyNum > 0;
  const legsKey = legs ? JSON.stringify(legs) : "";
  const builderKey = JSON.stringify(builder.map((leg) => [leg.kind, leg.strike, leg.side, leg.ratio, leg.expiry]));

  // A new symbol/expiry/strategy/legs invalidates an edited limit: the mid
  // it was based on is gone.
  useEffect(() => {
    setLimitEdited(false);
    setLimit("");
    setPlaced(null);
    setOrderType("limit");
  }, [symbol, expiry, strategy, legsKey]);

  // Debounced server preview on every change -- and on every replay tick,
  // since the legs' prices move with the clock.
  const replayAsOf = useReplaySession()?.as_of ?? null;
  const pricedLimit = limitEdited ? limit : "";
  // Numbers every preview asked for, so an answer that was overtaken is
  // dropped.
  const previewSeq = useRef(0);
  const ticketToPrice = (): SpreadTicketRequest | null => {
    if ((building ? builder.length === 0 : !legs) || !qtyOk) return null;
    const ticket = building
      ? builderTicket(symbol, expiry, qtyNum, builder, withShares)
      : ticketFor(symbol, strategy, expiry, qtyNum, legs!, ctx);
    const limitNum = Number(pricedLimit);
    if (market) ticket.order_type = "market";
    else if (limitEdited && Number.isFinite(limitNum) && limitNum > 0) ticket.limit_price = limitNum;
    return ticket;
  };
  useEffect(() => {
    previewSeq.current += 1;
    if (timerRef.current != null) window.clearTimeout(timerRef.current);
    const ticket = ticketToPrice();
    if (!ticket) {
      setPreview(null);
      setRejection(null);
      return;
    }
    let cancelled = false;
    setPricing(true);
    timerRef.current = window.setTimeout(() => {
      previewSpread(ticket)
        .then((res) => {
          if (cancelled) return;
          setPreview(res);
          setRejection(null);
          setError(null);
          if (!limitEdited && res.spread.order_type !== "market") {
            setLimit(prefillLimit(res.spread.limit_price, res.spread.net_natural).toFixed(2));
          }
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          setPreview(null);
          if (err instanceof OrderRejectedError) setRejection(err.detail);
          else setError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (!cancelled) setPricing(false);
        });
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      cancelled = true;
    };
    // legsKey stands in for `legs` (rebuilt objects with equal values);
    // ctx.timeKind for the kind a calendar trades.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, expiry, strategy, legsKey, builderKey, qtyNum, qtyOk, pricedLimit, limitEdited, market, ctx.timeKind, replayAsOf]);
  // Priced again with every refresh of the live chain, quietly: the button
  // stays usable, and an unedited limit follows the market. Not while the
  // order is being confirmed -- what is read there is what is sent.
  const holdPrice = confirming || submitting;
  const chainAsOf = chain && chain.feed !== "replay" ? chain.as_of : null;
  useEffect(() => {
    // After a refused preview too ("No market on a leg"): the quotes come back.
    const refused = !preview && rejection != null;
    if (!chainAsOf || holdPrice || pricing || (!preview && !refused)) return;
    const ticket = ticketToPrice();
    if (!ticket) return;
    const seq = ++previewSeq.current;
    previewSpread(ticket)
      .then((res) => {
        if (seq !== previewSeq.current) return;
        setPreview(res);
        if (refused) setRejection(null);
        if (!limitEdited && res.spread.order_type !== "market") {
          setLimit(prefillLimit(res.spread.limit_price, res.spread.net_natural).toFixed(2));
        }
      })
      // A missed refresh keeps the last price; the next one tries again.
      .catch(() => {});
    // Only the refresh is the trigger; everything else has the effect above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chainAsOf]);
  useEffect(() => {
    if (holdPrice) previewSeq.current += 1;
  }, [holdPrice]);

  // The strikes on the chart, for as long as this ticket is showing them.
  useEffect(() => {
    if (building) {
      setLevels(builder.length ? { symbol, strikes: builderLevels(builder) } : null);
      return;
    }
    if (!legs) {
      setLevels(null);
      return;
    }
    setLevels({ symbol, strikes: legLevels(strategy, legs, ctx) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, strategy, legsKey, builderKey, building, setLevels]);
  useEffect(() => () => setLevels(null), [setLevels]);

  // A preview still on its way back from the other order type prices the
  // wrong order; don't submit off it.
  const spread = preview && (preview.spread.order_type ?? "limit") === orderType ? preview.spread : null;
  // The dock's own Risk chart panel draws the same payoff, larger.
  const ticketPayoff = spread?.payoff ?? null;
  useEffect(() => {
    if (!ticketPayoff || !symbol) {
      publishTicketPayoff(null);
      return;
    }
    publishTicketPayoff({
      symbol,
      title: `${STRATEGY_LABELS[strategy]} · ${formatExpiry(ticketPayoff.expiry)}`,
      payoff: ticketPayoff,
      expiryLabel: time ? `at short expiry ${formatExpiry(ticketPayoff.expiry)}` : "at expiry",
    });
  }, [ticketPayoff, symbol, strategy, time]);
  useEffect(() => () => publishTicketPayoff(null), []);
  // Stop and target on the underlying's price. Live arms them by hand, with
  // confirmation; a package on shares goes out leg by leg.
  const exitsOffered = mode !== "live" && !(building && withShares);
  const exitPrice = (field: ExitField) => (exitsOffered && Number(exits[field]) > 0 ? Number(exits[field]) : null);
  const exitPrices = { close_below: exitPrice("close_below"), close_above: exitPrice("close_above") };
  const spot = spread?.spot ?? null;
  const exitProblem =
    (exitPrices.close_below != null
      ? exitError("close_below", exitPrices.close_below, exitPrices.close_above, spot)
      : null) ?? (exitPrices.close_above != null ? exitError("close_above", exitPrices.close_above, null, spot) : null);
  const sides = exitSides(ticketPayoff);
  const setExit = (field: ExitField, value: string) => {
    setExits((cur) => ({ ...cur, [field]: value }));
    if (sides?.target === field) setOwnTarget(true);
  };
  const stopAt = sides ? exitPrices[sides.stop] : null;
  const targetAt = sides ? exitPrices[sides.target] : null;
  const wanted = sides && stopAt != null && !ownTarget ? targetForRatio(ticketPayoff, sides.target, stopAt, ratio) : null;
  const actualRatio = stopAt != null && targetAt != null ? exitRatio(ticketPayoff, stopAt, targetAt) : null;
  const wantedValue = wanted?.price != null ? wanted.price.toFixed(2) : "";
  const followedRef = useRef("");
  useEffect(() => {
    if (!exitsOffered || !sides || ownTarget) return;
    // A repricing alone moves the target only once it is noticeably off, so
    // the line does not twitch with every quote.
    const asked = `${sides.target}|${exits[sides.stop]}|${ratio}`;
    const near = actualRatio != null && Math.abs(actualRatio / ratio - 1) < 0.05;
    if (asked === followedRef.current && near) return;
    followedRef.current = asked;
    setExits((cur) => (cur[sides.target] === wantedValue ? cur : { ...cur, [sides.target]: wantedValue }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exitsOffered, sides?.target, exits, ratio, ownTarget, wantedValue, actualRatio]);
  const dragExit = async (field: ExitField, dropped: number): Promise<string | null> => {
    const price = Math.round(dropped * 100) / 100;
    const refusal = exitError(field, price, exitPrices[field === "close_below" ? "close_above" : "close_below"], spot);
    if (refusal === null) setExit(field, price.toFixed(2));
    return refusal;
  };
  const dragExitRef = useRef(dragExit);
  dragExitRef.current = dragExit;
  const exitLines = EXIT_FIELDS.flatMap((field) => {
    const price = exitPrices[field];
    if (price == null) return [];
    return [
      {
        id: `ticket:${field}`,
        symbol,
        price,
        title: exitTitle(ticketPayoff, field, price, " · ticket"),
        role: exitAt(ticketPayoff, price)?.role ?? null,
        onDrag: (dropped: number) => dragExitRef.current(field, dropped),
      },
    ];
  });
  const exitLinesKey = JSON.stringify(exitLines);
  useEffect(() => {
    publishExits("ticket", exitLines);
    // exitLinesKey stands in for the lines; their onDrag reads through a ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exitLinesKey, publishExits]);
  useEffect(() => () => publishExits("ticket", []), [publishExits]);
  // Alpaca supports no uncovered short option at any level, and takes a
  // multi-leg order only if every leg is covered inside it. The simulated
  // book is our own and still takes one. Against shares, a short call may
  // be covered by stock this side cannot see; the backend counts the
  // shares, so its verdict decides.
  const bareLegs =
    building && !(withShares && spread != null && !spread.naked) ? nakedLegs(builder, expiry) : [];
  const nakedRefused = bareLegs.length > 0 && mode !== "simulation";
  const covered = !spread?.coverage || spread.coverage.ok;
  const canSubmit = Boolean(spread && preview?.can_submit) && covered && !nakedRefused && !exitProblem && !submitting && !pricing;
  const badge = modeBadge(mode);

  const toggleRisk = () => {
    setRiskOpen((v) => {
      setStored(RISK_OPEN_KEY, v ? "closed" : "open");
      return !v;
    });
  };

  const openConfirm = () => {
    clientOrderIdRef.current = randomUUID();
    setLiveTyped("");
    setPlaced(null);
    setConfirming(true);
  };

  const doSubmit = async () => {
    if (!spread || (building ? builder.length === 0 : !legs)) return;
    if (!liveConfirmed(mode, liveTyped)) return;
    setSubmitting(true);
    try {
      const ticket = building
        ? builderTicket(symbol, expiry, spread.qty, builder, withShares)
        : ticketFor(symbol, strategy, expiry, spread.qty, legs!, ctx);
      if (spread.order_type === "market") ticket.order_type = "market";
      else {
        ticket.limit_price = spread.limit_price;
        if (tif === "gtc") ticket.time_in_force = "gtc";
      }
      ticket.client_order_id = clientOrderIdRef.current ?? undefined;
      if (exitPrices.close_below != null) ticket.exit_below = exitPrices.close_below;
      if (exitPrices.close_above != null) ticket.exit_above = exitPrices.close_above;
      const result = await submitSpread(ticket, mode === "live" ? liveTyped.trim() : undefined);
      const legError = (result.order as { leg_error?: string | null } | undefined)?.leg_error;
      setPlaced(
        legError
          ? `${result.order?.id ?? "first leg"} -- but the next leg was refused: ${legError}. The package is incomplete; check Open spreads.`
          : (result.order?.id ?? "submitted"),
      );
      setRejection(null);
      setError(result.exits_error ?? null);
      clearExits();
      setConfirming(false);
      onSubmitted();
    } catch (err: unknown) {
      if (err instanceof OrderRejectedError) setRejection(err.detail);
      else setError(err instanceof Error ? err.message : String(err));
      setConfirming(false);
    } finally {
      setSubmitting(false);
    }
  };

  const level = account?.options_trading_level ?? account?.options_approved_level ?? null;
  const levelNeeded = building ? levelForBuilder(builder) : optionsLevelRequired(strategy);
  const levelWarning =
    level != null && level < levelNeeded
      ? `This account has options level ${level}; ${STRATEGY_LABELS[strategy].toLowerCase()} needs level ${levelNeeded}.`
      : null;

  const actionLabel = (() => {
    if (building) return spread ? `${spread.direction === "debit" ? "Buy" : "Sell"} this package on ${symbol}` : "Place package";
    if (!spread) return income ? "Write option" : single ? "Buy option" : "Place spread";
    if (strategy === "covered_call") return `Write covered call on ${symbol}`;
    if (strategy === "cash_secured_put") return `Write cash-secured put on ${symbol}`;
    if (strategy === "long_call" || strategy === "long_put") return `Buy ${strategy === "long_call" ? "call" : "put"} on ${symbol}`;
    return `${spread.direction === "debit" ? "Buy" : "Sell"} ${STRATEGY_LABELS[strategy].toLowerCase()} on ${symbol}`;
  })();

  const longExpiryChoices = expiries.filter((e) => e.expiry > expiry);

  return (
    <div className="spread-ticket">
      <div className="spread-strategy-groups">
        {STRATEGY_GROUPS.map((group) => (
          <div key={group.label} className="spread-strategy-group">
            <span className="spread-strategy-group-label">{group.label}</span>
            <div className="timeframe-selector spread-strategies">
              {group.strategies.map((s) => (
                <button
                  key={s}
                  type="button"
                  className="timeframe-button"
                  aria-pressed={strategy === s}
                  onClick={() => onStrategy(s)}
                  title={
                    mode === "live" || STRATEGY_HOTKEY[s] == null
                      ? STRATEGY_LABELS[s]
                      : `${STRATEGY_LABELS[s]} (hotkey ${STRATEGY_HOTKEY[s]})`
                  }
                >
                  {STRATEGY_LABELS[s]}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="order-ticket-row spread-legs-row">
        <span className="order-ticket-symbol">
          {symbol} {expiry}
          {building
            ? builder.length
              ? ` · ${builderLabel(builder)}`
              : " · click strikes in the chain, or add a leg"
            : legs
              ? ` · ${legsLabel(strategy, legs, ctx)}`
              : single
                ? " · pick a strike in the chain"
                : " · pick strikes in the chain"}
        </span>
        {building && (
          <button type="button" className="row-action" onClick={onAddLeg} disabled={!chain || builder.length >= MAX_BUILDER_LEGS}>
            Add leg
          </button>
        )}
        {building && (
          <select
            className="builder-template"
            value=""
            disabled={!chain}
            onChange={(e) => {
              if (e.target.value) onTemplate(e.target.value as BuilderTemplate);
            }}
            title="Start from a shape: every leg stays editable afterwards."
          >
            <option value="">Template…</option>
            {BUILDER_TEMPLATES.map((t) => (
              <option key={t.key} value={t.key} title={t.title}>
                {t.label}
              </option>
            ))}
          </select>
        )}
        {building && (
          <label
            title="Written against shares you hold: 100 per contract cover a short call (a collar), and the risk chart carries the shares. At Alpaca such a package is sent leg by leg -- bought legs first -- since a multi-leg order counts only its own legs as cover."
          >
            <input type="checkbox" checked={withShares} onChange={(e) => onWithShares(e.target.checked)} /> against shares
          </label>
        )}
        {showWidth && (
          <label>
            {BUTTERFLY_STRATEGIES.has(strategy) ? "Wings" : "Width"}{" "}
            <input
              type="number"
              min={1}
              max={20}
              step={1}
              value={width}
              onChange={(e) => onWidth(Math.max(1, Math.floor(Number(e.target.value) || 1)))}
              title={
                BUTTERFLY_STRATEGIES.has(strategy)
                  ? "Strikes between the body and each wing for the default pick"
                  : "Strikes between the long and the short leg for the default pick"
              }
            />
          </label>
        )}
        {shortTarget && onShortTarget && shortTargetGroup(strategy) && (
          <label
            className="short-target"
            title={
              shortTarget.mode === "delta"
                ? "Delta the short leg(s) aim for in the auto-pick: smaller = further out of the money"
                : "Strikes from the spot for the short leg(s): 0 = the first strike outside the spot (the tightest corridor)"
            }
          >
            Short{" "}
            <span className="timeframe-selector">
              <button
                type="button"
                className="timeframe-button"
                aria-pressed={shortTarget.mode === "delta"}
                onClick={() => onShortTarget({ mode: "delta", value: shortTarget.mode === "delta" ? shortTarget.value : 0.2 })}
              >
                Δ
              </button>
              <button
                type="button"
                className="timeframe-button"
                aria-pressed={shortTarget.mode === "offset"}
                onClick={() => onShortTarget({ mode: "offset", value: shortTarget.mode === "offset" ? shortTarget.value : 1 })}
              >
                Strikes
              </button>
            </span>
            <input
              type="number"
              min={shortTarget.mode === "delta" ? SHORT_DELTA_MIN : 0}
              max={shortTarget.mode === "delta" ? SHORT_DELTA_MAX : SHORT_OFFSET_MAX}
              step={shortTarget.mode === "delta" ? 0.05 : 1}
              value={shortTarget.value}
              onChange={(e) => {
                const raw = Number(e.target.value);
                if (!Number.isFinite(raw)) return;
                onShortTarget({ mode: shortTarget.mode, value: raw });
              }}
            />
          </label>
        )}
        {legs && isCondor(legs) && (
          <span className="order-hint" title="Distance between the short put and the short call">
            corridor {formatStrike(legs.call_short - legs.put_short)}
          </span>
        )}
        {legs && isStrangle(legs) && (
          <span className="order-hint" title="Distance between the put and the call">
            corridor {formatStrike(legs.call - legs.put)}
          </span>
        )}
        {!building && (
          <button type="button" className="row-action" onClick={onResetLegs} disabled={!chain}>
            Auto-pick
          </button>
        )}
      </div>
      {time && (
        <div className="order-ticket-row spread-time-row">
          <div className="timeframe-selector">
            {(["call", "put"] as OptionKind[]).map((kind) => (
              <button
                key={kind}
                type="button"
                className="timeframe-button"
                aria-pressed={(ctx.timeKind ?? "call") === kind}
                onClick={() => onTimeKind(kind)}
              >
                {kind === "call" ? "Calls" : "Puts"}
              </button>
            ))}
          </div>
          <label>
            Long expiry{" "}
            <select value={ctx.longExpiry ?? ""} onChange={(e) => onLongExpiry(e.target.value)}>
              {longExpiryChoices.length === 0 && <option value="">none later</option>}
              {longExpiryChoices.map((e) => (
                <option key={e.expiry} value={e.expiry}>
                  {formatExpiry(e.expiry)} ({e.dte}d)
                </option>
              ))}
            </select>
          </label>
          <span className="order-hint">chain shows</span>
          <div className="timeframe-selector">
            <button type="button" className="timeframe-button" aria-pressed={ctx.picking !== "long"} onClick={() => onPicking("short")}>
              short {formatExpiry(expiry)}
            </button>
            <button
              type="button"
              className="timeframe-button"
              aria-pressed={ctx.picking === "long"}
              onClick={() => onPicking("long")}
              disabled={!ctx.longExpiry}
            >
              long {ctx.longExpiry ? formatExpiry(ctx.longExpiry) : "—"}
            </button>
          </div>
        </div>
      )}
      {building && builder.length > 0 && (
        <div className="builder-legs">
          {builder.map((leg) => {
            const rows = chain ? chain.rows.filter((r) => (leg.kind === "put" ? r.put : r.call)) : [];
            const quote = chain?.rows.find((r) => r.strike === leg.strike);
            const mid = leg.kind === "put" ? quote?.put?.mid : quote?.call?.mid;
            return (
              <div key={leg.id} className="builder-leg">
                <span className="timeframe-selector">
                  <button
                    type="button"
                    className="timeframe-button"
                    aria-pressed={leg.side === "buy"}
                    onClick={() => onUpdateLeg(leg.id, { side: "buy" })}
                    title="Buy this leg"
                  >
                    Buy
                  </button>
                  <button
                    type="button"
                    className="timeframe-button"
                    aria-pressed={leg.side === "sell"}
                    onClick={() => onUpdateLeg(leg.id, { side: "sell" })}
                    title="Sell this leg"
                  >
                    Sell
                  </button>
                </span>
                <span className="timeframe-selector">
                  {(["call", "put"] as OptionKind[]).map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      className="timeframe-button"
                      aria-pressed={leg.kind === kind}
                      onClick={() => onUpdateLeg(leg.id, { kind })}
                    >
                      {kind === "call" ? "C" : "P"}
                    </button>
                  ))}
                </span>
                <select
                  value={leg.strike}
                  onChange={(e) => onUpdateLeg(leg.id, { strike: Number(e.target.value) })}
                  title="Strike"
                >
                  {rows.map((row) => (
                    <option key={row.strike} value={row.strike}>
                      {formatStrike(row.strike)}
                    </option>
                  ))}
                </select>
                <label title="Contracts of this leg per package -- a butterfly's body is 2">
                  ×{" "}
                  <input
                    type="number"
                    min={1}
                    max={MAX_BUILDER_RATIO}
                    step={1}
                    value={leg.ratio}
                    onChange={(e) =>
                      onUpdateLeg(leg.id, {
                        ratio: Math.min(MAX_BUILDER_RATIO, Math.max(1, Math.floor(Number(e.target.value) || 1))),
                      })
                    }
                  />
                </label>
                <select
                  value={leg.expiry ?? expiry}
                  onChange={(e) => onUpdateLeg(leg.id, { expiry: e.target.value === expiry ? undefined : e.target.value })}
                  title="This leg's expiry -- a later one than the ticket's makes it a diagonal"
                >
                  {expiries.map((e) => (
                    <option key={e.expiry} value={e.expiry}>
                      {formatExpiry(e.expiry)}
                    </option>
                  ))}
                </select>
                <span className="order-hint">{mid != null ? mid.toFixed(2) : "—"}</span>
                <button type="button" className="row-action" onClick={() => onRemoveLeg(leg.id)} title="Remove this leg">
                  ×
                </button>
              </div>
            );
          })}
        </div>
      )}

      <div className="order-ticket-row">
        <label>
          {perContract ? "Contracts" : "Spreads"}{" "}
          <input type="number" min={1} step={1} value={qty} onChange={(e) => setQty(e.target.value)} />
        </label>
        <OrderTypeToggle value={orderType} onChange={setOrderType} />
        {!market && <TimeInForceToggle value={tif} onChange={setTif} />}
        {!market && (
          <label>
            {income ? "Min premium" : single ? "Max premium" : direction === "debit" ? "Max debit" : "Min credit"}{" "}
            <input
              type="number"
              min={0.01}
              step={0.01}
              value={limit}
              placeholder={spread ? spread.net_mid.toFixed(2) : "mid"}
              onChange={(e) => {
                setLimit(e.target.value);
                setLimitEdited(true);
              }}
            />
          </label>
        )}
        {!market && (
          <LimitModeToggle
            disabled={!spread}
            onChange={(mode) => {
              // Switching the mode also re-prefills, even after a manual edit:
              // the click is the "put me at the mid / the natural" request.
              setLimitEdited(false);
              if (spread) setLimit(prefillLimit(spread.net_mid, spread.net_natural, mode).toFixed(2));
            }}
          />
        )}
        {market && (
          <span className="order-hint" title="No price is sent. The estimate is the natural: what taking every leg's bid or offer costs right now.">
            fills at the market, ≈ {spread ? spread.limit_price.toFixed(2) : "…"}
          </span>
        )}
        {!market && limitEdited && (
          <button
            type="button"
            className="row-action"
            onClick={() => {
              setLimitEdited(false);
              if (spread) setLimit(prefillLimit(spread.net_mid, spread.net_natural).toFixed(2));
            }}
          >
            Reset
          </button>
        )}
      </div>

      {exitsOffered && (
        <div className="order-ticket-row">
          {EXIT_FIELDS.map((field) => (
            <label
              key={field}
              title={`Closes the position at the market once ${symbol} trades ${field === "close_below" ? "at or below" : "at or above"} this price. Shown as a line on ${symbol}'s chart, draggable there. Armed when the order fills; the dashboard itself watches it, so it has to be running.`}
            >
              {roleLabel(sideRole(ticketPayoff, field), field)}{" "}
              <input
                type="number"
                min={0.01}
                step={0.01}
                value={exits[field]}
                placeholder={`${symbol} price`}
                onChange={(e) => setExit(field, e.target.value)}
              />
              {exitPrices[field] != null && <ExitEstimate payoff={ticketPayoff} price={exitPrices[field]!} />}
            </label>
          ))}
          {exits.close_below === "" && exits.close_above === "" ? (
            <button
              type="button"
              className="row-action"
              disabled={!spread}
              title="Puts the stop on the chart a quarter of a usual day's move from the price, the target at the chosen ratio to it, for you to drag. A place to grab them, not a suggestion."
              onClick={() => {
                if (!spread) return;
                const start = startingExits(spread.spot, spread.atm_iv ?? null);
                setExits({ close_below: start.below.toFixed(2), close_above: start.above.toFixed(2) });
              }}
            >
              Put on chart
            </button>
          ) : (
            <button type="button" className="row-action" onClick={clearExits}>
              Clear
            </button>
          )}
          {(sides || !spread) && (
            <RatioSelect
              value={ratio}
              own={ownTarget}
              actual={actualRatio}
              title="Estimated gain at the target against the loss at the stop, in money. The target follows the stop at this ratio until you set it yourself; choose a ratio again to put it back."
              onChange={(next) => {
                setRatio(next);
                setOwnTarget(false);
              }}
            />
          )}
        </div>
      )}
      {exitProblem && <p className="order-rejection">{exitProblem}</p>}
      {exitsOffered && wanted && wanted.price === null && (
        <p className="order-hint">
          No target at {ratio}:1: this position cannot gain {ratio}× what it loses at that stop. Move the stop closer, choose a
          smaller ratio or type a target.
        </p>
      )}

      {nakedRefused && (
        <p className="order-rejection">
          {bareLegs.map((leg) => `${leg.strike}${leg.kind === "put" ? "P" : "C"}`).join(", ")} {bareLegs.length > 1 ? "are" : "is"} an
          uncovered short: Alpaca supports no uncovered short option at any level, and takes a multi-leg order only if
          every leg is covered inside it. Cover it with a long of the same kind, or switch to Simulation.
        </p>
      )}
      {levelWarning && <p className="order-rejection">{levelWarning}</p>}
      {rejection && (
        <p className="order-rejection">
          {rejection.message}
          {rejection.field ? ` (${rejection.field})` : ""}
        </p>
      )}
      {error && <p className="order-rejection">{error}</p>}
      {pricing && !spread && <p className="order-hint">Pricing…</p>}
      {placed && <p className="order-hint">Order placed: {placed}</p>}

      {spread && (
        <div className="order-preview spread-summary">
          <strong>
            {spread.direction === "debit" ? "Pay" : "Receive"} {market ? "≈ " : ""}
            {money(spread.limit_price)} × 100 × {spread.qty} = {market ? "≈ " : ""}
            {money(spread.limit_price * 100 * spread.qty)}
            {market ? " (market)" : ""}
          </strong>
          <span>
            <LivePrices spread={spread} chain={chain} limit={market ? null : limit} />
          </span>
          <KeyFigures figures={keyFigures(spread, events, account?.equity ?? null, spread.direction === "credit")} />
          <span>
            Max profit {spread.max_profit == null ? "unlimited" : money(spread.max_profit)} · max loss{" "}
            {spread.max_loss == null ? "unbounded" : money(spread.max_loss)}
            {spread.breakevens.length > 0 ? ` · breakeven ${spread.breakevens.map((b) => b.toFixed(2)).join(" / ")}` : ""}
          </span>
          {(spread.chance != null || spread.touch != null) && (
            <span>
              {spread.chance != null && (
                <span title={withBook("The chance of any profit at expiry under the distribution the chain's own strikes price -- skew included: put skew makes a crash likelier and a modest dip less likely than the at-the-money IV alone says. Assuming a fill at the natural: a limit better than the natural is charged the part of the gap it has not paid, so a limit at mid reads the same as one at the natural. A model number, not a forecast.", NATENBERG.probability, NATENBERG.impliedDistributions)}>
                  {(spread.chance * 100).toFixed(0)}% chance of profit
                </span>
              )}
              {spread.touch != null && spread.touch_at != null && (
                <span
                  title={`The chance the underlying trades at ${spread.touch_at.toFixed(2)} -- the nearest breakeven -- at any point before expiry. Roughly twice the odds of finishing beyond it, and the number a position is actually managed against.`}
                >
                  {spread.chance != null ? " · " : ""}
                  {(spread.touch * 100).toFixed(0)}% touch {spread.touch_at.toFixed(2)}
                </span>
              )}
            </span>
          )}
          {spread.greeks && <GreeksLine greeks={spread.greeks} />}
          {spread.breakeven_vol != null && (
            <VolMargin
              breakevenVol={spread.breakeven_vol}
              forecast={spread.vol_forecast ?? null}
              realisedVol={spread.realised_vol ?? null}
              vega={spread.greeks?.vega ?? null}
            />
          )}
          <span>
            {income ? "Cover" : single ? "Premium" : "Collateral"}{" "}
            {spread.coverage
              ? spread.coverage.kind === "shares"
                ? `${spread.coverage.have.toLocaleString()} of ${spread.coverage.need.toLocaleString()} shares`
                : `${money(spread.coverage.have)} of ${money(spread.coverage.need)} buying power`
              : money(spread.collateral)}
            {!spread.coverage && spread.options_buying_power != null ? ` of ${money(spread.options_buying_power)} options BP` : ""}{" "}
            · ceilings {preview!.limits.max_contracts} {perContract ? "contracts" : "spreads"} /{" "}
            {money(preview!.limits.max_order_notional)}
          </span>
          {spread.coverage && !spread.coverage.ok && (
            <p className="order-rejection">
              Not covered:{" "}
              {spread.coverage.kind === "shares"
                ? `${spread.coverage.need} shares needed`
                : `${money(spread.coverage.need)} buying power needed`}
              .
            </p>
          )}
          <span className="spread-legs">
            {spread.legs.map((leg) => (
              <span key={leg.symbol} className={`spread-leg ${leg.side}`} {...symbolDragProps(leg.symbol)}>
                {leg.side === "buy" ? "+" : "−"}
                {leg.ratio_qty > 1 ? `${leg.ratio_qty}×` : ""}{" "}
                {onSelectSymbol ? (
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => onSelectSymbol(leg.symbol)}
                    title={`Chart this contract's premium (${leg.symbol})`}
                  >
                    {formatLeg(leg.symbol)}
                  </button>
                ) : (
                  formatLeg(leg.symbol)
                )}{" "}
                @ {leg.mid?.toFixed(2) ?? "—"}
                {leg.delta != null ? ` Δ${leg.delta.toFixed(2)}` : ""}
              </span>
            ))}
          </span>
          {spread.warnings.map((w) => (
            <p key={w} className="order-warning">
              {w}
            </p>
          ))}
          {spread.payoff && (
            <div className="spread-risk">
              <button type="button" className="row-action" onClick={toggleRisk} aria-expanded={riskOpen}>
                Risk {riskOpen ? "▾" : "▸"}
              </button>
              {riskOpen && (
                <PayoffChart
                  payoff={spread.payoff}
                  expiryLabel={time ? `at short expiry ${formatExpiry(spread.payoff.expiry)}` : "at expiry"}
                />
              )}
            </div>
          )}
        </div>
      )}

      <p className="order-summary" aria-live="polite">
        {orderSummary({
          market,
          tif,
          limit: limit.trim() !== "" && Number.isFinite(Number(limit)) ? Number(limit) : null,
          mid: spread?.net_mid ?? null,
          natural: spread?.net_natural ?? null,
          direction: spread?.direction ?? null,
        })}
      </p>
      <button
        type="button"
        className={`generate-button${mode === "live" ? " live-action" : ""}`}
        disabled={!canSubmit}
        onClick={openConfirm}
        title={
          !preview?.can_submit && spread
            ? "Submitting is switched off server-side (TRADING_ENABLED / live switch)"
            : !covered
              ? "Not covered -- see the preview"
              : undefined
        }
      >
        {actionLabel}
      </button>

      <Modal open={confirming} title={single ? "Confirm order" : "Confirm spread"} onClose={() => setConfirming(false)}>
        {spread && (
          <div className="order-confirm">
            <p className="order-confirm-line">
              <strong>
                {STRATEGY_LABELS[strategy]} {symbol} {expiry} × {spread.qty}
              </strong>{" "}
              {spread.order_type === "market"
                ? `${spread.direction} ≈ ${money(spread.limit_price)} per ${unit} (market, day)`
                : `${spread.direction} ${money(spread.limit_price)} per ${unit} (limit ${spread.alpaca_limit_price.toFixed(2)}, ${tif === "gtc" ? "good till cancelled" : "day"})`}
            </p>
            <ul className="spread-legs">
              {spread.legs.map((leg) => (
                <li key={leg.symbol}>
                  {leg.side === "buy" ? "Buy" : "Sell"} {leg.ratio_qty > 1 ? `${leg.ratio_qty}× ` : ""}
                  {formatLeg(leg.symbol)} · mid {leg.mid?.toFixed(2) ?? "—"}
                </li>
              ))}
            </ul>
            <p className="order-confirm-line">
              Max profit {spread.max_profit == null ? "unlimited" : money(spread.max_profit)} · max loss{" "}
              {spread.max_loss == null ? "unbounded" : money(spread.max_loss)} ·{" "}
              {income ? "cover" : single ? "premium" : "collateral"}{" "}
              {spread.coverage ? `${spread.coverage.have.toLocaleString()} ${spread.coverage.kind}` : money(spread.collateral)}
            </p>
            {exitLines.length > 0 && (
              <p className="order-confirm-line">
                {EXIT_FIELDS.filter((field) => exitPrices[field] != null)
                  .map((field) => `${exitTitle(ticketPayoff, field, exitPrices[field]!)} at ${symbol} ${exitPrices[field]!.toFixed(2)}`)
                  .join(" · ")}{" "}
                -- armed when the order fills, watched by the dashboard while it runs.
              </p>
            )}
            {spread.warnings.map((w) => (
              <p key={w} className="order-warning">
                {w}
              </p>
            ))}
            <p className="order-confirm-mode">{badge.confirmLine}</p>
            <LiveConfirmField mode={mode} value={liveTyped} onChange={setLiveTyped} />
            <div className="order-confirm-actions">
              <button type="button" className="timeframe-button" onClick={() => setConfirming(false)}>
                Cancel
              </button>
              <button
                type="button"
                className={`generate-button${mode === "live" ? " live-action" : ""}`}
                disabled={submitting || !liveConfirmed(mode, liveTyped)}
                onClick={() => void doSubmit()}
              >
                {submitting ? "Submitting…" : income ? "Write option" : single ? "Buy option" : "Place spread"}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
