import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { NATENBERG, withBook } from "./bookRefs";
import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from "react";

import { TICKET_MAX_WIDTH, TICKET_MIN_WIDTH, clampShortTarget, getSettings, updateSettings } from "../../api/settings";
import { modeBadge, setTradingMode, type TradingMode } from "../../api/tradingMode";
import { useOptionChain } from "../../hooks/useOptionChain";
import { useOptionEvents } from "../../hooks/useOptionEvents";
import { useCot } from "../../hooks/useCot";
import { useOptionsIdeas } from "../../hooks/useOptionsIdeas";
import { useOptionsOptimizer } from "../../hooks/useOptionsOptimizer";
import { useReplaySession } from "../../hooks/useReplaySession";
import { useHeldExits } from "../../hooks/useHeldExits";
import { useUntradedExpiries } from "../../hooks/useUntradedExpiries";
import { useSpreads } from "../../hooks/useSpreads";
import {
  SHORT_DELTA_MAX,
  SHORT_DELTA_MIN,
  SHORT_OFFSET_MAX,
  TIME_STRATEGIES,
  shortTargetGroup,
  type OptionKind,
  type ShortTarget,
  type ShortTargetGroup,
  type Strategy,
} from "../../types/options";
import { atmIv, chainOf } from "../../utils/atmIv";
import { isSymbolDrag, readDroppedSymbol } from "../../utils/dragSymbol";
import type { ParsedOcc } from "../../utils/occ";
import { formatDateTime } from "../../utils/time";
import type { LoadableStructure, OptionsAccountResponse } from "../../types/options";
import { AiIdeaTab } from "./AiIdeaTab";
import { ExpiryAxis } from "./ExpiryAxis";
import { OptimizerTab } from "./OptimizerTab";
import { CONE_TITLE, coneSentence, earningsSentence, eventMarks, IV_PREMIUM_TITLE, ivPremiumSentence, ivPremiumTone, ivRankSentence, ivTone, macroInWindow, macroSentence, vixSentence } from "./eventMarks";
import { useMarketConditions } from "../../hooks/useMarketConditions";
import { subscribeOptimizerIntent, type OptimizerIntent } from "./optimizerIntent";
import { ChainTable } from "./ChainTable";
import {
  applyPick,
  defaultLegs,
  legsFromTicket,
  moveLeg,
  selectionOf,
  shiftLegs,
  strategyKind,
  type LegHandleId,
  type Legs,
  type PickContext,
} from "./legPicker";
import { StrikeRail } from "./StrikeRail";
import { BrokerMissing } from "../common/BrokerMissing";
import { OpenSpreads } from "./OpenSpreads";
import { RollTicket, type RollTarget } from "./RollTicket";
import { PlaybooksTab } from "./PlaybooksTab";
import { subscribePlaybookIntent, type PlaybookIntent } from "./playbookIntent";
import { IvCurve } from "./IvCurve";
import { subscribeTicketIntent, type TicketIntent } from "./ticketIntent";
import { useCampaigns } from "../../hooks/useCampaigns";
import { OptionsHelp } from "./OptionsHelp";
import { TrackRecordTab } from "./TrackRecordTab";
import { ClosedSpreadsTab } from "./ClosedSpreadsTab";
import { ScreenerTab } from "./ScreenerTab";
import { OptionOrders } from "./OptionOrders";
import { SpreadTicket } from "./SpreadTicket";
import { useTicketTarget } from "./ticketTarget";
import { DEVICE_CLASS } from "../../utils/deviceClass";
import {
  builderHandles,
  builderSelection,
  moveBuilderLeg,
  nextLeg,
  removeLeg,
  shiftBuilderLegs,
  toggleLeg,
  updateLeg,
  type BuilderLeg,
  templateLegs,
} from "./builderLegs";

export type OptionsTab = "chain" | "spreads" | "closed" | "idea" | "optimizer" | "screener" | "playbooks" | "record";

interface OptionsWidgetProps {
  symbol: string | null;
  mode: TradingMode;
  onSelectSymbol?: (symbol: string) => void;
  /** The contract on the chart, if the chart shows a premium chart: the
   * widget follows it -- its expiry, and the strike as a long call/put. */
  focusContract?: ParsedOcc | null;
}

const STRATEGY_HOTKEYS: Strategy[] = ["bull_call", "bear_put", "bull_put", "bear_call", "iron_condor"];
/** A calendar's long leg defaults to the first expiry at least this many
 * days after the short one. */
const LONG_EXPIRY_MIN_GAP_DAYS = 7;
/** The strike bands on offer, mirroring STRIKE_WIDTHS in
 * app/options/chain_fetch.py. The first is the default every poll pays
 * for; the wider ones exist because an iron condor's wings sit outside
 * ±10 % on a volatile name, and the strikes were simply never fetched. */
const STRIKE_WIDTHS = [0.1, 0.25, 0.5] as const;

/** The Options widget: the chain picker with the ticket beside it, and
 * the open positions with their close and trigger controls. In Simulation
 * mode the same widget trades the local options book (live prices, or the
 * replayed moment during a history replay); in Live mode every action
 * asks for the typed confirmation. */
/** 1st, 2nd, 3rd, 4th... 11th-13th are the exceptions that make a naive
 * "th" read as a typo, which is exactly what a percentile does not need. */
function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
}


export function OptionsWidget({ symbol, mode, onSelectSymbol, focusContract }: OptionsWidgetProps) {
  const enabled = true;
  const [tab, setTab] = useState<OptionsTab>("chain");
  // The Idea tab's request lives here so "Load into ticket" (which shows
  // the Chain tab) does not throw away an answer that took minutes.
  const ideas = useOptionsIdeas();
  // Same arrangement for the Optimizer: the answer outlives the tab switch
  // that "Load into ticket" causes.
  const optimizer = useOptionsOptimizer();
  const [helpOpen, setHelpOpen] = useState(false);
  // The volatility curve under the expiry strip: off by default, since
  // the chain below it is what the tab is for, and remembered per
  // session rather than persisted.
  const [ivCurveOpen, setIvCurveOpen] = useState(false);
  // The roll ticket: opened from a row's "Roll…" (defaults) or a playbook
  // proposal (expiry and strike preset). Lives here, above the tabs, so a
  // roll can be started from any of them.
  const [rollTarget, setRollTarget] = useState<RollTarget | null>(null);
  // Playbook campaigns (Simulation only): polled while the tab shows, and
  // a "Wheel…" from the Positions tab opens it with the start form.
  const campaigns = useCampaigns(tab === "playbooks" && mode !== "live", mode === "paper" ? "paper" : "sim");
  const [playbookIntent, setPlaybookIntent] = useState<PlaybookIntent | null>(null);
  useEffect(
    () =>
      subscribePlaybookIntent((next) => {
        setPlaybookIntent(next);
        setTab("playbooks");
      }),
    [],
  );
  // A replay only reaches this widget in Simulation mode: Paper and Live
  // keep showing the real account's chain, which next to a replayed chart
  // reads as "the chain does not move". Say so, and offer the switch.
  const replaySession = useReplaySession();
  const replayButLive = replaySession !== null && mode !== "simulation";
  // The Idea tab goes away when a replay starts (see the button below); a
  // widget left on it would otherwise keep showing cards for a live chain
  // beside a replayed one.
  useEffect(() => {
    if (replaySession !== null && tab === "idea") setTab("chain");
  }, [replaySession, tab]);
  const [strategy, setStrategy] = useState<Strategy>("bull_put");
  const [width, setWidth] = useState(2);
  const [legs, setLegs] = useState<Legs | null>(null);
  // The builder keeps its own list: legPicker's shapes all know their own
  // arrangement, and a free package has none (see builderLegs.ts).
  const [builder, setBuilder] = useState<BuilderLeg[]>([]);
  // The built package is written against held shares (a collar).
  const [builderShares, setBuilderShares] = useState(false);
  const building = strategy === "custom";
  // Calendar/diagonal: the kind traded and which expiry a chain click sets.
  const [timeKind, setTimeKind] = useState<OptionKind>("call");
  const [picking, setPicking] = useState<"short" | "long">("short");
  // Set once the user has clicked a strike; the auto-pick then leaves the
  // legs alone until symbol/expiry/strategy changes.
  const manualRef = useRef(false);

  const isTime = TIME_STRATEGIES.has(strategy);
  // How far either side of spot the chain is fetched. The default is what
  // every poll costs; a condor's wings sit outside it, so
  // the wider bands are asked for per symbol rather than paid for always.
  const [chainWidth, setChainWidth] = useState<number>(STRIKE_WIDTHS[0]);
  const chainState = useOptionChain(symbol, enabled, chainWidth);
  // The later expiry's chain for a calendar/diagonal: a second instance of
  // the same hook (its expiries fetch is served from the server cache).
  const longChainState = useOptionChain(symbol, enabled && isTime, chainWidth);
  // A new symbol starts narrow again: a wide band asked for on one name
  // should not quietly make every later symbol's poll eight times bigger.
  useEffect(() => {
    setChainWidth(STRIKE_WIDTHS[0]);
  }, [symbol]);
  const spreads = useSpreads(enabled);
  const untraded = useUntradedExpiries(symbol, enabled && mode === "simulation");
  useHeldExits(spreads, mode);
  const badge = modeBadge(mode);
  const replayFeed = spreads.account?.feed === "replay";
  const { chain, expiries, expiry, setExpiry, loading: chainLoading } = chainState;
  // What the expiries are held through (earnings, FOMC, CPI) and where the
  // chain's ATM IV sits in its history; the strip and the Optimizer show it.
  // Only this symbol's chain: what the events call sends is recorded into
  // the IV history (see chainOf).
  const ownChain = chainOf(symbol, chain);
  const eventsState = useOptionEvents(symbol, atmIv(ownChain), expiries.find((e) => e.expiry === ownChain?.expiry)?.dte ?? null);
  const events = eventsState.events && eventsState.events.underlying === symbol ? eventsState.events : null;
  // Positioning behind a commodity ETF; null for everything else.
  const cot = useCot(symbol);
  const marks = useMemo(() => eventMarks(expiries, events), [expiries, events]);
  // The market's own weather beside this chain's: polled once for the
  // widget, the same reading the header badge shows.
  const conditions = useMarketConditions();
  const vixLine = vixSentence(events?.iv.atm_iv, conditions.available ? (conditions.vix?.price ?? null) : null);
  const macroShown = useMemo(() => macroInWindow(events?.macro ?? [], expiries), [events, expiries]);
  // A scanner row's "Options" button: open the Optimizer on that symbol with
  // the view the move suggests. The tab receives it and runs once the
  // chain is in; the symbol itself arrives through props from App.
  const [intent, setIntent] = useState<OptimizerIntent | null>(null);
  useEffect(
    () =>
      subscribeOptimizerIntent((next) => {
        setIntent(next);
        setTab("optimizer");
      }),
    [],
  );

  // The long expiry: the first one a week or more after the short expiry,
  // unless the user chose one that still lies after the short expiry.
  useEffect(() => {
    if (!isTime || !expiry || longChainState.expiries.length === 0) return;
    const current = longChainState.expiry;
    if (current && current > expiry) return;
    const shortDte = expiries.find((e) => e.expiry === expiry)?.dte ?? 0;
    const preferred =
      longChainState.expiries.find((e) => e.expiry > expiry && e.dte >= shortDte + LONG_EXPIRY_MIN_GAP_DAYS) ??
      longChainState.expiries.find((e) => e.expiry > expiry) ??
      null;
    if (preferred && preferred.expiry !== current) longChainState.setExpiry(preferred.expiry);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTime, expiry, expiries, longChainState.expiries, longChainState.expiry]);

  // How far out the auto-pick puts short legs, per strategy group; kept in
  // the settings so the corridor a user likes survives a reload.
  const [shortTargets, setShortTargets] = useState<Record<ShortTargetGroup, ShortTarget>>(
    () => getSettings().optionsShortTargets,
  );
  const shortGroup = shortTargetGroup(strategy);
  const shortTarget = shortGroup ? shortTargets[shortGroup] : undefined;
  const setShortTarget = (target: ShortTarget) => {
    if (!shortGroup) return;
    const next = { ...shortTargets, [shortGroup]: clampShortTarget(target) };
    setShortTargets(next);
    updateSettings({ optionsShortTargets: next });
    // A new distance is a request for a new default pick.
    manualRef.current = false;
  };
  const stepShortTarget = (direction: 1 | -1) => {
    if (!shortTarget) return;
    // "Further out" is a smaller delta but a larger strike offset.
    if (shortTarget.mode === "delta") {
      setShortTarget({ mode: "delta", value: Math.min(SHORT_DELTA_MAX, Math.max(SHORT_DELTA_MIN, shortTarget.value - 0.05 * direction)) });
    } else {
      setShortTarget({ mode: "offset", value: Math.min(SHORT_OFFSET_MAX, Math.max(0, shortTarget.value + direction)) });
    }
  };

  const ctx = useMemo<PickContext>(
    () => ({
      timeKind,
      longExpiry: isTime ? longChainState.expiry : null,
      longChain: isTime ? longChainState.chain : null,
      picking,
      shortTarget: shortTarget ?? null,
    }),
    [timeKind, isTime, longChainState.expiry, longChainState.chain, picking, shortTarget],
  );

  // Auto-pick on a new symbol/expiry/strategy/width, or the first chain.
  useEffect(() => {
    manualRef.current = false;
    setPicking("short");
  }, [symbol, expiry, strategy, timeKind]);
  // What the legs on the ticket were picked for. A refresh of the same live
  // chain leaves them alone: the nearest strike to a target delta changes
  // with every few cents, and the legs must not move under a ticket being
  // read or confirmed. A replay step is a new market and picks again.
  const pickedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!chain) {
      pickedForRef.current = null;
      setLegs(null);
      return;
    }
    // The builder is never auto-picked: its legs are the ones put there.
    if (building) return;
    if (manualRef.current) return;
    const pickFor =
      chain.feed === "replay"
        ? null
        : JSON.stringify([
            chain.underlying, chain.expiry, strategy, width, ctx.timeKind, ctx.longExpiry, ctx.longChain?.expiry, ctx.shortTarget,
          ]);
    if (pickFor !== null && pickFor === pickedForRef.current) return;
    const picked = defaultLegs(strategy, chain, width, ctx);
    // Nothing to pick from yet (no quotes): the next refresh tries again.
    pickedForRef.current = picked ? pickFor : null;
    setLegs(picked);
    // Only the inputs of the default pick, not `legs` itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chain, strategy, width, building, ctx.timeKind, ctx.longExpiry, ctx.longChain, ctx.shortTarget]);

  // A different underlying is a different set of contracts; the expiry is
  // not, since a leg carries its own and the ticket's is only the default.
  useEffect(() => {
    setBuilder([]);
    setBuilderShares(false);
  }, [symbol]);

  // Following the chart's contract happens in three steps as the data
  // arrives: strategy at once, the expiry once the list holds it, the
  // strike once that expiry's chain is in. The pending ref carries the
  // request across those renders and is cleared when the strike lands.
  const pendingFocusRef = useRef<ParsedOcc | null>(null);
  const focusKey = focusContract
    ? `${focusContract.underlying}:${focusContract.expiry}:${focusContract.kind}:${focusContract.strike}`
    : null;
  useEffect(() => {
    if (!focusContract || focusContract.underlying !== symbol) return;
    pendingFocusRef.current = focusContract;
    setStrategy(focusContract.kind === "call" ? "long_call" : "long_put");
    setTab("chain");
    // focusKey stands in for the object, which is rebuilt every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey, symbol]);
  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending || expiries.length === 0) return;
    if (expiry !== pending.expiry && expiries.some((e) => e.expiry === pending.expiry)) setExpiry(pending.expiry);
  }, [expiries, expiry, setExpiry]);
  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending || !chain || chain.expiry !== pending.expiry || chain.underlying !== pending.underlying) return;
    manualRef.current = true;
    setLegs({ strike: pending.strike });
    pendingFocusRef.current = null;
  }, [chain]);

  // Loading a suggested structure (the Idea tab) is the same three-step
  // dance as following the chart's contract above, and for the same reason:
  // the auto-pick effect clears manualRef on every strategy/expiry change,
  // so the legs can only be planted once the chain for that expiry is
  // actually in. Setting them any earlier means watching the auto-pick
  // overwrite them a render later.
  const [qtyPreset, setQtyPreset] = useState<{ qty: number; seq: number } | null>(null);
  const pendingIdeaRef = useRef<{ legs: Legs; expiry: string; longExpiry?: string } | null>(null);
  // One loader for anything that arrives as {strategy, ticket}: the Idea
  // tab's suggestions and the Optimizer's results.
  const loadStructure = (idea: LoadableStructure): boolean => {
    if (!symbol || idea.ticket.underlying !== symbol) return false;
    const resolved = legsFromTicket(idea.strategy, idea.ticket);
    if (!resolved) return false;
    if (!expiries.some((e) => e.expiry === idea.ticket.expiry)) {
      // Beyond the strip (a LEAPS a playbook proposes): the far expiries
      // are fetched and merged in; the pending idea then lands the way it
      // does for a listed expiry, once the strip has it.
      void chainState.ensureExpiry(idea.ticket.expiry).then((ok) => {
        if (!ok) pendingIdeaRef.current = null;
      });
    }

    pendingIdeaRef.current = { ...resolved, expiry: idea.ticket.expiry };
    // The size comes along: the Optimizer sizes a structure to the risk
    // budget, and its P/L is for that many -- a ticket left at 1 shows a
    // different profit for the same structure.
    if (Number.isInteger(idea.ticket.qty) && idea.ticket.qty > 0) {
      setQtyPreset((prev) => ({ qty: idea.ticket.qty, seq: (prev?.seq ?? 0) + 1 }));
    }
    // A calendar or diagonal is traded in one kind; the ticket's legs say
    // which, and the widget's own toggle has to agree or the pick context
    // describes a different spread.
    if (TIME_STRATEGIES.has(idea.strategy) && idea.ticket.legs?.[0]) {
      setTimeKind(idea.ticket.legs[0].kind);
    }
    setStrategy(idea.strategy);
    setTab("chain");
    return true;
  };
  // A structure sent from another widget (the Earnings screen). It cannot
  // just call loadStructure: that widget selects the symbol at the same
  // moment, so this one is still on the old one for a render or two. Hold
  // the structure until the symbol prop catches up, then plant it the
  // ordinary way.
  const pendingTicketRef = useRef<TicketIntent | null>(null);
  useEffect(
    () =>
      subscribeTicketIntent((next) => {
        pendingTicketRef.current = next;
        setTicketSeq(next.seq);
      }),
    [],
  );
  const [ticketSeq, setTicketSeq] = useState(0);
  useEffect(() => {
    const pending = pendingTicketRef.current;
    if (!pending || !symbol || pending.symbol !== symbol || expiries.length === 0) return;
    if (loadStructure(pending.structure)) {
      pendingTicketRef.current = null;
      // A structure sent here is meant to be traded: show its ticket.
      setStackView("ticket");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticketSeq, symbol, expiries.length]);
  // Which half shows while the widget is too narrow for the two side by side
  // (the @container rule in styles.css); ignored when they are.
  const [stackView, setStackView] = useState<"chain" | "ticket">("chain");
  // The event and IV notes above the chain: on an iPad they are folded
  // under a "Notes" button, so the chain has the height.
  const onTablet = DEVICE_CLASS === "tablet";
  const [notesOpen, setNotesOpen] = useState(!onTablet);
  // The dock's Ticket panel, when open: the ticket is drawn there instead
  // of beside (or under) the chain.
  const ticketTarget = useTicketTarget();
  const placeTicket = (node: ReactNode) => (ticketTarget ? createPortal(node, ticketTarget) : node);

  useEffect(() => {
    const pending = pendingIdeaRef.current;
    if (!pending) return;
    if (expiry !== pending.expiry) setExpiry(pending.expiry);
    if (pending.longExpiry && longChainState.expiry !== pending.longExpiry) {
      longChainState.setExpiry(pending.longExpiry);
    }
  }, [expiry, setExpiry, longChainState]);
  useEffect(() => {
    const pending = pendingIdeaRef.current;
    if (!pending || !chain || chain.expiry !== pending.expiry || chain.underlying !== symbol) return;
    // A time spread also needs its far chain, or its legs mean nothing.
    if (pending.longExpiry && longChainState.chain?.expiry !== pending.longExpiry) return;
    manualRef.current = true;
    setLegs(pending.legs);
    pendingIdeaRef.current = null;
  }, [chain, symbol, longChainState.chain]);

  const selection = useMemo(
    () => (building ? builderSelection(builder) : selectionOf(strategy, legs, ctx)),
    [building, builder, strategy, legs, ctx],
  );

  // The chain on screen: the long expiry's while picking the long leg of
  // a calendar/diagonal, the ticket's expiry otherwise.
  const shownChain = isTime && picking === "long" ? longChainState.chain : chain;

  const pick = (kind: OptionKind, strike: number) => {
    const target = shownChain;
    if (!target) return;
    manualRef.current = true;
    if (building) {
      // Buy, then sell, then gone -- see toggleLeg.
      setBuilder((current) => toggleLeg(current, kind, strike));
      return;
    }
    setLegs((current) => applyPick(strategy, current, target, kind, strike, ctx));
  };

  const addBuilderLeg = () => {
    const leg = nextLeg(builder, chain);
    if (leg) setBuilder((current) => [...current, leg]);
  };

  // The strike rail's drags: one leg to a strike, or every leg by a step.
  // Manual like a chain click, so the auto-pick leaves the result alone.
  const moveHandle = (id: LegHandleId | string, strike: number) => {
    if (!shownChain) return;
    manualRef.current = true;
    if (building) {
      // A builder handle carries its leg's own id; the kind comes from the
      // leg, so a dragged handle stays a call or a put.
      const leg = builder.find((l) => l.id === id);
      if (leg) setBuilder((current) => moveBuilderLeg(current, leg.id, leg.kind, strike, leg.expiry));
      return;
    }
    setLegs((current) => moveLeg(strategy, current, shownChain, id as LegHandleId, strike, ctx));
  };
  const shiftHandles = (deltaSteps: number) => {
    if (!shownChain) return;
    manualRef.current = true;
    if (building) {
      setBuilder((current) => shiftBuilderLegs(current, shownChain, deltaSteps));
      return;
    }
    setLegs((current) => (current ? shiftLegs(strategy, current, shownChain, deltaSteps, ctx) : current));
  };
  const resetLegs = () => {
    manualRef.current = false;
    if (chain) setLegs(defaultLegs(strategy, chain, width, ctx));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (mode === "live" || !enabled) return;
    const target = e.target as HTMLElement;
    if (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable) return;
    if (e.key === "[" || e.key === "]") {
      if (!expiry || expiries.length === 0) return;
      const i = expiries.findIndex((x) => x.expiry === expiry);
      const next = expiries[i + (e.key === "]" ? 1 : -1)];
      if (next) setExpiry(next.expiry);
      e.preventDefault();
    } else if (e.key >= "5" && e.key <= "9") {
      setStrategy(STRATEGY_HOTKEYS[Number(e.key) - 5]);
      e.preventDefault();
    } else if (e.key === "+" || e.key === "=") {
      if (e.shiftKey) stepShortTarget(1);
      else setWidth((w) => Math.min(20, w + 1));
      e.preventDefault();
    } else if (e.key === "-" || e.key === "_") {
      if (e.shiftKey) stepShortTarget(-1);
      else setWidth((w) => Math.max(1, w - 1));
      e.preventDefault();
    }
  };

  const openCount = spreads.spreads.length;

  // The ticket column's width: dragged at the splitter between the chain
  // and the ticket (left = wider ticket, so the risk chart grows), kept in
  // the settings. Pointer capture keeps the drag alive over the chain.
  const [ticketWidth, setTicketWidth] = useState(() => getSettings().optionsTicketWidth);
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const onSplitterDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const layout = layoutRef.current;
    if (!layout) return;
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    const right = layout.getBoundingClientRect().right;
    let latest = ticketWidth;
    const move = (ev: PointerEvent) => {
      latest = Math.min(TICKET_MAX_WIDTH, Math.max(TICKET_MIN_WIDTH, Math.round(right - ev.clientX)));
      setTicketWidth(latest);
    };
    const up = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      target.removeEventListener("pointercancel", up);
      updateSettings({ optionsTicketWidth: latest });
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
    target.addEventListener("pointercancel", up);
  };

  return (
    <div
      className={`widget options-widget${mode === "live" ? " live-frame" : ""}`}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onDragOver={(e) => {
        if (!onSelectSymbol || !isSymbolDrag(e)) return;
        e.preventDefault();
        // See ChartWidget: forcing "copy" against a held shift can leave
        // the drag with no allowed operation.
        if (!e.shiftKey) e.dataTransfer.dropEffect = "copy";
      }}
      onDrop={(e) => {
        if (!onSelectSymbol) return;
        const dropped = readDroppedSymbol(e);
        if (!dropped) return;
        e.preventDefault();
        onSelectSymbol(dropped);
      }}
    >
      <div className="widget-header">
        <h2>Options</h2>
        <span
          className={`trading-mode-badge ${badge.className}`}
          title={replayFeed ? `Simulated book priced from the replay clock${spreads.account?.replay_as_of ? ` (${formatDateTime(spreads.account.replay_as_of)})` : ""}` : undefined}
        >
          {badge.label}
          {replayFeed ? " · REPLAY" : ""}
        </span>
        <div className="timeframe-selector">
          <button type="button" className="timeframe-button" aria-pressed={tab === "chain"} onClick={() => setTab("chain")}>
            Chain
          </button>
          <button
            type="button"
            className="timeframe-button"
            aria-pressed={tab === "spreads"}
            onClick={() => setTab("spreads")}
          >
            Open spreads{openCount > 0 ? ` (${openCount})` : ""}
          </button>
          {/* Not offered during a history replay: that chain is synthetic
            * (bid/ask derived from the last print, IV solved back out of it,
            * no open interest) and GEX/news/earnings would be today's, so a
            * structure suggested on it would look far better founded than
            * it is. Plain Simulation mode shows the live chain and is fine;
            * only the fill is simulated. */}
          {replaySession === null && (
            <button
              type="button"
              className="timeframe-button"
              aria-pressed={tab === "idea"}
              onClick={() => setTab("idea")}
              title="Ask Claude for option structures on this chain"
              aria-busy={ideas.loading}
            >
              {ideas.loading ? "Idea…" : "Idea"}
            </button>
          )}
          {/* Offered in a replay too, unlike Idea: nothing enters the ranking
            * but the chain the ticket itself is priced from at the replayed
            * moment, and the response says what that chain is. */}
          <button
            type="button"
            className="timeframe-button"
            aria-pressed={tab === "optimizer"}
            onClick={() => setTab("optimizer")}
            title="Structures for a price target, ranked by return on risk"
            aria-busy={optimizer.loading}
          >
            {optimizer.loading ? "Optimizer…" : "Optimizer"}
          </button>
          <button
            type="button"
            className="timeframe-button"
            aria-pressed={tab === "screener"}
            onClick={() => setTab("screener")}
            title="Which of your watchlist's underlyings suit a strategy: implied against realised volatility, open interest, quote width, expiry and the short strikes' deltas"
          >
            Screener
          </button>
          <button
            type="button"
            className="timeframe-button"
            aria-pressed={tab === "closed"}
            onClick={() => setTab("closed")}
            title="Closed option spreads -- how each ended, what it made or lost, day and week totals -- and the options journal"
          >
            Closed
          </button>
          <button
            type="button"
            className="timeframe-button"
            aria-pressed={tab === "record"}
            onClick={() => setTab("record")}
            title="Whether the predictions came true: Screener rows and your tickets settled after expiry, and the past year rebuilt from stored implied volatility"
          >
            Record
          </button>
          {/* Simulation and Paper: the runner reconciles the simulated book's
            * orders, or the paper account's orders and activities. Not Live:
            * a campaign there would propose real orders on a real account. */}
          {mode !== "live" && (
            <button
              type="button"
              className="timeframe-button"
              aria-pressed={tab === "playbooks"}
              onClick={() => setTab("playbooks")}
              title="Campaigns run by playbook scripts -- the Wheel first: sell a put, get assigned, sell calls, repeat"
            >
              Playbooks{campaigns.campaigns.length > 0 ? ` (${campaigns.campaigns.length})` : ""}
            </button>
          )}
          <button
            type="button"
            className="timeframe-button options-help-button"
            onClick={() => setHelpOpen(true)}
            title="What everything in this widget means"
            aria-label="Help"
          >
            ?
          </button>
        </div>
        <OptionsHelp open={helpOpen} onClose={() => setHelpOpen(false)} tab={tab} strategy={strategy} />
        <RollTicket
          target={rollTarget}
          mode={mode}
          onRolled={() => {
            setRollTarget(null);
            spreads.refresh();
          }}
          onClose={() => setRollTarget(null)}
        />
        {spreads.account && (
          <span
            className="widget-count"
            title="Account equity · today's change against yesterday's close · cash · options buying power · options trading level · data feed"
          >
            <AccountBalance account={spreads.account} /> · BP{" "}
            {spreads.account.options_buying_power?.toLocaleString(undefined, { maximumFractionDigits: 0 }) ?? "—"} ·
            L{spreads.account.options_trading_level ?? "?"} · {spreads.account.feed}
          </span>
        )}
      </div>
      <div className="widget-body">
        {replayButLive && (
          <div className="widget-empty replay-mode-hint">
            A replay is running, but this chain is the live {mode === "live" ? "Live" : "Paper"} account's.{" "}
            <button type="button" className="row-action" onClick={() => setTradingMode("simulation")}>
              Switch to Simulation
            </button>{" "}
            to see the chain as it was at the replayed moment.
          </div>
        )}
        {mode !== "simulation" && spreads.brokerMissing ? (
          <BrokerMissing mode={mode} />
        ) : tab === "spreads" ? (
          <>
            <OptionOrders mode={mode} onChanged={spreads.afterAction} onSelectSymbol={onSelectSymbol} />
            <OpenSpreads
              spreads={spreads.spreads}
              triggers={spreads.triggers}
              totals={spreads.totals}
              account={spreads.account}
              mode={mode}
              symbol={symbol}
              loading={spreads.loading}
              error={spreads.error}
              onClose={spreads.close}
              onArm={spreads.armTrigger}
              onCancelTrigger={spreads.cancelTrigger}
              onSelectSymbol={onSelectSymbol}
              onRoll={(group, preset) => setRollTarget({ group, ...preset })}
            />
          </>
        ) : tab === "idea" ? (
          <AiIdeaTab symbol={symbol} ideas={ideas} onLoad={loadStructure} />
        ) : tab === "optimizer" ? (
          <OptimizerTab
            symbol={symbol}
            chain={chain}
            expiries={expiries}
            chainLoading={chainLoading}
            events={events}
            optimizer={optimizer}
            untraded={untraded}
            intent={intent}
            onIntentHandled={(seq) => setIntent((cur) => (cur && cur.seq === seq ? null : cur))}
            onLoad={loadStructure}
          />
        ) : tab === "screener" ? (
          <ScreenerTab onSelectSymbol={onSelectSymbol} />
        ) : tab === "closed" ? (
          <ClosedSpreadsTab mode={mode} />
        ) : tab === "record" ? (
          <TrackRecordTab />
        ) : tab === "playbooks" ? (
          <PlaybooksTab
            symbol={symbol}
            mode={mode}
            campaigns={campaigns}
            spreads={spreads.spreads}
            intent={playbookIntent}
            onIntentHandled={(seq) => setPlaybookIntent((cur) => (cur && cur.seq === seq ? null : cur))}
            onLoad={loadStructure}
            onSelectSymbol={onSelectSymbol}
            onRoll={setRollTarget}
            onCloseSpread={spreads.close}
          />
        ) : !symbol ? (
          <div className="widget-empty">Select a symbol in a scanner or the watchlist to load its option chain.</div>
        ) : (
          <>
            <ExpiryAxis
              expiries={expiries}
              expiry={expiry}
              longExpiry={isTime ? longChainState.expiry : null}
              picking={picking}
              marks={marks}
              earningsDate={events?.earnings?.report_date ?? null}
              untraded={untraded}
              onSelect={setExpiry}
              onSelectLong={(value) => {
                manualRef.current = false;
                longChainState.setExpiry(value);
              }}
              hint={mode !== "live" ? "[ ] expiry · 5–9 strategy · + − width · drag a leg on the rail, ⇧ moves all" : null}
            />
            {notesOpen && cot && (
              <div className="expiry-events order-hint">
                <span
                  className={`expiry-event${cot.note ? " wide" : ""}`}
                  title={`Commitments of Traders (CFTC, weekly): the net position of ${cot.spec_label} in the futures this ETF tracks, as a share of open interest, and where that sits over three years (${cot.hedge_label} are the other side). Published Friday for the Tuesday before, so it is days old by design -- context on whether a move is crowded, not an entry.${cot.caveat ? ` ${cot.caveat}` : ""}`}
                >
                  <span className="expiry-mark macro">C</span> {cot.contract}: {cot.spec_label} net{" "}
                  {cot.spec_net >= 0 ? "long" : "short"} {Math.abs(cot.spec_net).toLocaleString()} (
                  {cot.spec_net_pct_oi == null ? "—" : `${Math.abs(cot.spec_net_pct_oi * 100).toFixed(0)} % of OI`}
                  {cot.spec_net_percentile != null
                    ? `, ${ordinal(Math.round(cot.spec_net_percentile * 100))} pct of 3y`
                    : ", too little history to rank"}
                  ) · {cot.report_date}
                  {cot.note ? ` · ${cot.note}` : ""}
                </span>
              </div>
            )}
            {notesOpen && events && (events.earnings || events.macro.length > 0 || events.iv.atm_iv != null) && (
              <div className="expiry-events order-hint">
                {events.earnings && (
                  <span className="expiry-event" title="The next report FMP lists, and the stock's close-to-close move across its past reports (the close before to the first close after, so a before-open and an after-close report are measured alike).">
                    <span className="expiry-mark earnings">E</span> {earningsSentence(events.earnings)}
                  </span>
                )}
                {macroShown.length > 0 && (
                  <span className="expiry-event" title="Scheduled US releases in the strip's window: FOMC decision, CPI, payrolls, PCE, GDP. Marked on the first expiry held through each.">
                    <span className="expiry-mark macro">M</span> {macroSentence(macroShown)}
                  </span>
                )}
                {vixLine && (
                  <span
                    className="expiry-event vix"
                    title="The CBOE Volatility Index: the S&P 500's expected volatility over the next 30 days, annualised -- the same scale as the chain's at-the-money IV beside it. Under 20 the market is calm, from 25 it is not. A broad-index reading: against a single stock's own IV the gap says little, against SPY or QQQ it says whether this chain is priced above or below the market's weather."
                  >
                    <span className="expiry-mark vix">V</span> {vixLine}
                  </span>
                )}
                {events.iv.atm_iv != null && (
                  <span className={`expiry-event ivrank ${ivTone(events.iv.rank?.percent) ?? "none"}`} title={withBook("Where today's at-the-money IV sits between the lowest and highest recorded over the past year of sessions. Above 60 % premium is rich against its own history, below 30 % cheap. A comparison with the past, not a forecast.", NATENBERG.ivAsPredictor)}>
                    <span className="opt-ivrank-dot" aria-hidden="true" /> {ivRankSentence(events.iv)}
                  </span>
                )}
                {coneSentence(events.iv) && (
                  <span className="expiry-event ivrank none" title={CONE_TITLE}>
                    <span className="opt-ivrank-dot" aria-hidden="true" /> {coneSentence(events.iv)}
                  </span>
                )}
                {ivPremiumSentence(events.iv) && (
                  <span className={`expiry-event ivrank ${ivPremiumTone(events.iv.iv_over_realized) ?? "none"}`} title={IV_PREMIUM_TITLE}>
                    <span className="opt-ivrank-dot" aria-hidden="true" /> {ivPremiumSentence(events.iv)}
                  </span>
                )}
              </div>
            )}
            <div className="opt-chain-tools">
            {onTablet && (cot || events) && (
              <button
                type="button"
                className="row-action"
                aria-expanded={notesOpen}
                onClick={() => setNotesOpen((open) => !open)}
                title="Earnings, macro dates, VIX and the IV readings for this chain"
              >
                Notes {notesOpen ? "▴" : "▾"}
              </button>
            )}
            {shownChain && (
              <div className="iv-curve-block">
                <button
                  type="button"
                  className="row-action iv-curve-toggle"
                  aria-expanded={ivCurveOpen}
                  onClick={() => setIvCurveOpen((open) => !open)}
                  title="Implied volatility across this expiry's strikes, calls against puts -- the shape the single skew number is read off"
                >
                  IV curve {ivCurveOpen ? "▴" : "▾"}
                </button>
                {ivCurveOpen && <IvCurve chain={shownChain} />}
              </div>
            )}
            {shownChain && (
              <div className="opt-strike-width">
                <span className="opt-strike-width-label">Strikes</span>
                {STRIKE_WIDTHS.map((w) => (
                  <button
                    key={w}
                    type="button"
                    className={`row-action${w === chainWidth ? " is-active" : ""}`}
                    aria-pressed={w === chainWidth}
                    onClick={() => setChainWidth(w)}
                    title={`Fetch strikes within ±${Math.round(w * 100)} % of spot. Wider reaches the wings of a condor; it also makes every refresh bigger.`}
                  >
                    ±{Math.round(w * 100)} %
                  </button>
                ))}
                {shownChain.strike_low != null && shownChain.strike_high != null && (
                  <span className="opt-strike-width-band">
                    {shownChain.strike_low.toFixed(0)} – {shownChain.strike_high.toFixed(0)}
                  </span>
                )}
              </div>
            )}
            </div>
            {shownChain && (
              <StrikeRail
                chain={shownChain}
                longChain={isTime ? longChainState.chain : null}
                strategy={strategy}
                legs={legs}
                ctx={ctx}
                handles={building ? builderHandles(builder) : undefined}
                onMove={moveHandle}
                onShift={shiftHandles}
              />
            )}
            {chainState.error && <p className="order-rejection">{chainState.error}</p>}
            {isTime && longChainState.error && <p className="order-rejection">{longChainState.error}</p>}
            {!ticketTarget && (
            <div className="options-stack-switch" role="tablist" aria-label="Chain or ticket">
              {(["chain", "ticket"] as const).map((view) => (
                <button
                  key={view}
                  type="button"
                  role="tab"
                  className={`row-action${stackView === view ? " is-active" : ""}`}
                  aria-selected={stackView === view}
                  onClick={() => setStackView(view)}
                >
                  {view === "chain" ? "Chain" : "Ticket"}
                </button>
              ))}
            </div>
            )}
            <div
              className="options-chain-layout"
              data-stack-view={stackView}
              data-ticket-elsewhere={ticketTarget ? "" : undefined}
              ref={layoutRef}
              // A variable rather than gridTemplateColumns, so the narrow
              // layout in styles.css (ticket under the chain) can override it.
              style={{ "--ticket-width": `${ticketWidth}px` } as CSSProperties}
            >
              {shownChain ? (
                <ChainTable
                  chain={shownChain}
                  selection={selection}
                  pickable={strategyKind(strategy, timeKind)}
                  onPick={pick}
                  onMoveLeg={
                    building
                      ? (from, to) => {
                          const leg = builder.find((l) => l.kind === from.kind && l.strike === from.strike);
                          if (leg) setBuilder((current) => moveBuilderLeg(current, leg.id, to.kind, to.strike, leg.expiry));
                        }
                      : undefined
                  }
                />
              ) : (
                <div className="widget-empty">
                  {chainState.loading || longChainState.loading ? "Loading chain…" : "No chain."}
                </div>
              )}
              <div
                className="options-splitter"
                role="separator"
                aria-orientation="vertical"
                title="Drag to resize the ticket (and its risk chart)"
                onPointerDown={onSplitterDown}
                onDoubleClick={() => {
                  setTicketWidth(360);
                  updateSettings({ optionsTicketWidth: 360 });
                }}
              />
              {expiry &&
                placeTicket(
                <SpreadTicket
                  symbol={symbol}
                  expiry={expiry}
                  chain={chain}
                  strategy={strategy}
                  onStrategy={setStrategy}
                  width={width}
                  onWidth={setWidth}
                  legs={legs}
                  onResetLegs={resetLegs}
                  builder={builder}
                  withShares={builderShares}
                  onWithShares={setBuilderShares}
                  onTemplate={(template) => {
                    if (!chain) return;
                    const later = expiries.filter((e) => e.expiry > chain.expiry).map((e) => e.expiry);
                    const made = templateLegs(template, chain, later);
                    if (!made) return;
                    setBuilder(made.legs);
                    setBuilderShares(made.withShares);
                  }}
                  onAddLeg={addBuilderLeg}
                  onUpdateLeg={(id, patch) => setBuilder((current) => updateLeg(current, id, patch))}
                  onRemoveLeg={(id) => setBuilder((current) => removeLeg(current, id))}
                  account={spreads.account}
                  events={events}
                  mode={mode}
                  onSubmitted={spreads.afterAction}
                  onSelectSymbol={onSelectSymbol}
                  qtyPreset={qtyPreset}
                  ctx={ctx}
                  expiries={expiries}
                  onTimeKind={setTimeKind}
                  onLongExpiry={(value) => {
                    manualRef.current = false;
                    if (value) longChainState.setExpiry(value);
                  }}
                  onPicking={setPicking}
                  shortTarget={shortTarget}
                  onShortTarget={setShortTarget}
                />,
                )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** Equity, today's change and cash for the widget header. The day's change
 * is absent in the simulation, which keeps no daily close. */
export function AccountBalance({ account }: { account: OptionsAccountResponse }) {
  const fmt = (v: number) => `$${Math.round(v).toLocaleString()}`;
  const day = account.day_pl;
  return (
    <>
      Equity {account.equity == null ? "—" : fmt(account.equity)}
      {day != null && (
        <>
          {" "}
          <span className={day > 0 ? "delta-up" : day < 0 ? "delta-down" : undefined}>
            ({day >= 0 ? "+" : "−"}
            {fmt(Math.abs(day))} today)
          </span>
        </>
      )}
      {account.cash != null && ` · cash ${fmt(account.cash)}`}
    </>
  );
}
