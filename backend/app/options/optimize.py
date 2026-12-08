"""Gather, enumerate, price, rank, then preview the finalists -- the whole
Optimizer in one call, the way app.ai.options_suggest is the whole
suggestion. Four steps, three of them pure (app.options.optimizer):

    chains        what is listed, condensed to what can be traded
    enumerate     every shape worth pricing within the bounds
    price + rank  P/L at the target on the horizon, return on risk
    preview       the finalists through OptionsService.preview

Only the last step touches the account, and only for the dozen shapes
that survive: previewing every candidate would mean a broker round trip
per candidate for numbers that differ from the cheap pass only in the
account's collateral check. The finalists' card numbers are recomputed
from the previewed legs (their IVs, the ticket's own limit price), so a
card can never disagree with the ticket it loads into.

Nothing here asks a model. The ranking is a return on risk at one
assumed price and date with implied volatility held still; it is not a
probability and the response says so in as many words.
"""

from __future__ import annotations

import asyncio
import logging
import math
from datetime import date, datetime, time, timezone
from typing import Literal

from pydantic import BaseModel, Field, model_validator

from app.ai.options_context import _chain_block, pick_expiries
from app.ai.options_resolve import _quote_payload
from app.options.chain import ExpiryInfo
from app.options.custom import chance_of_touch, nearest_breakeven
from app.options.distribution import Distribution
from app.options.models import STRATEGY_LABELS, Strategy
from app.options.optimizer import (
    CONDOR_SHORT_DELTA,
    MIN_WIDTH_PCT,
    VERTICAL_WIDTH_SIGMAS,
    PER_STRATEGY_CAP,
    DEFAULT_STRATEGIES,
    FINALISTS,
    OUTLOOK_STRATEGIES,
    Candidate,
    Skipped,
    Target,
    candidate_ticket,
    chance_of_profit,
    scenario_matrix,
    enumerate_candidates,
    filter_and_rank,
    legs_label,
    pinned_raw,
    position_pnl,
    price_candidate,
    rank_score,
    represent_each_family,
)
from app.options.payoff import PayoffLeg, years_between
from app.services.market_clock import ET
from app.trading.errors import OrderRejected, TradingError

logger = logging.getLogger(__name__)

# Expiries to load around the horizon: the horizon's own, and two later
# ones so calendars and a longer-dated leg have something to price on.
EXPIRY_OFFSETS = (0, 14, 35)
MAX_EXPIRIES = 3

DISCLAIMER = (
    "Structures enumerated from the listed chain and priced through the ticket's own path. "
    "Return on risk is the P/L if the underlying is at the target on the horizon date with each "
    "leg's implied volatility unchanged, divided by what the account puts up. Chance is the share of "
    "the option market's own implied distribution (at-the-money IV, lognormal, no drift) under which the "
    "position is profitable at the horizon -- a model number, not a forecast. Neither is advice; check "
    "every quote yourself before acting on any of it."
)


# What a package may cost to cross, as a share of its own price, before it
# is dropped: a card whose numbers exist only at a mid nobody trades at is
# worse than no card. A request may raise or lower it; the event path sets
# its own.
DEFAULT_MAX_CROSS_FRACTION = 0.25
# How many times the next-ranked candidates are previewed to fill seats the
# finalists' previews turned away. Each round is one broker preview per
# open seat, so it is bounded.
BACKFILL_ROUNDS = 2
# ...and what it may cost against the money put up. The fraction above is
# blind to a package that is simply expensive: a deep-in-the-money 20-point
# put spread quoted 19 wide either way crosses at 15 % of its own price and
# still costs 5,740 dollars against 1,000 of risk. Measured against the
# risk, that is the same trade told honestly.
# How many strikes per expiry the optimizer keeps. condense_chain's own
# default is 24, which is a *prompt* budget: the Idea tab shows a model the
# chain and pays by the token. This path prices candidates itself, and 24
# strikes around the money is ~12 dollars either side on a dollar-strike
# chain -- narrower than one implied move, so every vertical it could build
# hugged the spot however wide the width bound allowed.
OPTIMIZER_MAX_STRIKES = 60
DEFAULT_MAX_CROSS_OF_RISK = 0.20


class PinnedStructure(BaseModel):
    """One structure named by its family, expiry and strikes."""

    strategy: Strategy
    expiry: date
    strikes: list[float] = Field(min_length=1, max_length=4)

    def matches(self, cand: Candidate) -> bool:
        return (
            cand.strategy == self.strategy
            and cand.expiry == self.expiry
            and sorted({leg.strike for leg in cand.legs}) == sorted(set(self.strikes))
        )


class OptimizeRequest(BaseModel):
    underlying: str = Field(min_length=1, max_length=12)
    # The target: one price (target_low), a range (low..high), or explicit
    # points -- a directional view names a price on each side of the spot.
    target_low: float | None = Field(default=None, gt=0)
    target_high: float | None = Field(default=None, gt=0)
    target_points: list[float] | None = Field(default=None, min_length=1, max_length=8)
    # Or the target in implied moves, signed: +1 is one implied move above
    # the spot, -2 two below, 0 the spot itself. The price it means is the
    # horizon's own (spot x ATM IV x sqrt(T)), which is what makes a
    # comparison across expiries fair: an implied move grows with the root
    # of time, so "+1 sigma" is a different price at every horizon and the
    # same claim at each. `target_moves_both` names both sides, the
    # directional view. See sweep_horizons.
    target_moves: float | None = Field(default=None, ge=-4.0, le=4.0)
    target_moves_both: bool = False
    # Which view produced the target; sets the default strategy families
    # when `strategies` is not given. Informational otherwise.
    outlook: Literal["very_bearish", "bearish", "neutral", "directional", "bullish", "very_bullish"] | None = None
    # 0 = Max Return, 1 = Max Chance -- the slider.
    preference: float = Field(default=0.0, ge=0.0, le=1.0)
    # Exactly one of the two: the horizon is a listed expiry, or a date
    # (which excludes expiries before it).
    horizon_expiry: date | None = None
    horizon_date: date | None = None
    # Per position, in dollars: the most the account puts up (debit or
    # collateral), and the largest defined loss to accept.
    budget: float | None = Field(default=None, gt=0)
    max_loss: float | None = Field(default=None, gt=0)
    strategies: list[Strategy] | None = None
    # Leave out every expiry on or after the next earnings report, so no
    # structure is held through it. Needs the earnings calendar; without
    # one the switch is a no-op and the response says so.
    avoid_earnings: bool = False
    top_n: int = Field(default=8, ge=1, le=FINALISTS)
    # Three knobs the event path needs and nothing else sets. Left None,
    # every one of them keeps the module default, so an ordinary request
    # behaves exactly as it did.
    #
    # `strike_pct_range` is the window condense_chain keeps around spot
    # (default 12 %); `condor_short_delta_max` the top of the band a
    # condor may sell (default 0.40). Into a print both defaults exclude
    # the only strikes a condor could be built from -- the deltas shift
    # toward the money and the wings sit further out in percent terms.
    #
    # `horizon_only` loads the horizon's expiry alone. Every leg then
    # expires on the horizon, so the P/L is intrinsic and the "implied
    # volatility unchanged" assumption in the ranking does no work --
    # which is the honest way to value a structure across an event that
    # will collapse the IV in its price. It also makes calendars
    # unenumerable, by construction: they need two expiries.
    strike_pct_range: float | None = Field(default=None, ge=0.05, le=0.5)
    condor_short_delta_max: float | None = Field(default=None, gt=0.1, le=0.5)
    horizon_only: bool = False
    # Which holding periods a comparison walks, in days to expiry -- see
    # compare_horizons. Left out, SWEEP_DTES.
    sweep_dtes: list[int] | None = Field(default=None, min_length=1, max_length=8)
    # Drop a finalist whose market costs more than this share of its own
    # price to cross -- the distance from the package's mid to its
    # natural, over the mid. A structure quoted so wide that taking it
    # eats half the credit is not one a limit order fills at anything
    # like the number on the card, and the card should not carry it.
    # None leaves every priced finalist in, as before.
    # Left out, DEFAULT_MAX_CROSS_FRACTION applies; 1.0 switches every cross
    # rule off (show everything the market quotes).
    max_cross_fraction: float | None = Field(default=None, gt=0.0, le=1.0)
    # What crossing may cost against what the position puts up. Left out,
    # DEFAULT_MAX_CROSS_OF_RISK; ignored once the rules are switched off.
    max_cross_of_risk: float | None = Field(default=None, gt=0.0)
    # The narrowest multi-strike structure to offer, in dollars. Left out,
    # the width slider below decides it; 0 offers every width the chain
    # lists.
    min_width: float | None = Field(default=None, ge=0.0)
    # The width slider. At 0 the floor stays at MIN_WIDTH_PCT of spot and
    # the tightest pair around the target wins, because return per dollar
    # is what the ranking reads and a narrow spread risks little; at 1 a
    # structure has to span the whole implied move, which pays on the way
    # to the target instead of only at it. In between it is that share of
    # the move. `min_width`, when given, overrides the slider outright.
    width_preference: float = Field(default=0.0, ge=0.0, le=1.0)
    # A structure the caller already found -- the Screener's row -- kept in
    # the list whatever the ranking, the width floor or the seat cap say,
    # so the reader compares the alternatives against it rather than losing
    # it. Still priced and previewed like any other: one the market will
    # not fill is rejected with its reason.
    pinned: "PinnedStructure | None" = None

    @model_validator(mode="after")
    def _check(self) -> "OptimizeRequest":
        if (self.horizon_expiry is None) == (self.horizon_date is None):
            raise ValueError("give either horizon_expiry or horizon_date")
        if self.target_points is None and self.target_low is None and self.target_moves is None:
            raise ValueError("give target_low (and optionally target_high), target_points, or target_moves")
        if self.target_points is not None and any(p <= 0 for p in self.target_points):
            raise ValueError("target_points must be positive prices")
        if self.target_high is not None and self.target_low is not None and self.target_high < self.target_low:
            raise ValueError("target_high must be at or above target_low")
        return self

    def target_for(self, spot: float, implied_move: float | None) -> Target:
        """The target as a price, once the horizon's own implied move is
        known. Falls back to the price fields when no move was asked for
        (or none could be computed -- no IV in the chain)."""
        if self.target_moves is None or implied_move is None or implied_move <= 0:
            return self.target
        reach = self.target_moves * implied_move
        if self.target_moves_both:
            span = abs(reach) or implied_move
            return Target(low=spot - span, high=spot + span, explicit=(spot - span, spot + span))
        price = spot + reach
        return Target(low=price, high=price)

    @property
    def target(self) -> Target:
        if self.target_points:
            pts = tuple(sorted(self.target_points))
            return Target(low=pts[0], high=pts[-1], explicit=pts)
        low = self.target_low or 0.0
        return Target(low=low, high=self.target_high if self.target_high is not None else low)

    @property
    def strategy_set(self) -> frozenset[str]:
        if self.strategies:
            return frozenset(self.strategies)
        if self.outlook is not None:
            return OUTLOOK_STRATEGIES[self.outlook]
        return DEFAULT_STRATEGIES

    @property
    def horizon(self) -> date:
        return self.horizon_expiry if self.horizon_expiry is not None else self.horizon_date  # type: ignore[return-value]


def _expiry_infos(raw: list) -> list[ExpiryInfo]:
    return [
        e
        if isinstance(e, ExpiryInfo)
        else ExpiryInfo(expiry=date.fromisoformat(e["expiry"]), dte=e["dte"], contract_count=e["contract_count"])
        for e in raw
    ]


def _alive(e: ExpiryInfo, now: datetime | None) -> bool:
    """Listed and not yet settled: a day or more left, or -- given `now` --
    today's own expiry before the 16:00 ET close. Expiring contracts carry
    no IV from Alpaca, but the chain solves one from the mids, minute by
    minute (chain.with_solved_iv), so a same-day horizon prices like any
    other."""
    if e.contract_count <= 0:
        return False
    if e.dte >= 1:
        return True
    return now is not None and e.dte == 0 and years_between(now, e.expiry) > 0


_PINNED_MISSES = {
    "no_market": "a leg has no two-sided quote in today's chain",
    "wrong_way_market": "its legs price the wrong way round (a credit structure quoted at a debit)",
    "risk_shape": "its strikes do not make the shape its family names",
}


async def _price_pinned(
    service,
    underlying: str,
    pin: PinnedStructure,
    chains: list,
    rows_by_expiry: dict[date, list[dict]],
    spot: float,
    target: Target,
    horizon: datetime,
    *,
    sigma: float | None,
    years: float | None,
    dist,
) -> Candidate | str:
    """The pinned structure priced off the full chain, for a pin the
    enumeration did not reach: its strikes may lie outside the window
    condense_chain keeps (Barchart sells 40 % out of the money), and the
    enumeration only builds condors on its own delta band and wing widths.
    The legs are read straight from the chain -- the liquidity filter set
    aside, since the preview and the cross rules judge the fill anyway.
    Returns the reason, in words, when it cannot be priced."""
    raw = pinned_raw(pin.strategy, pin.expiry, pin.strikes)
    if raw is None:
        return "its strikes do not name the legs of this family"
    chain = next((c for c in chains if c.expiry == pin.expiry), None)
    if chain is None:
        return "its expiry is not among those loaded for this horizon"
    wanted = {leg.strike for leg in raw.legs}
    if not wanted <= {row.strike for row in chain.rows} and spot:
        # The chain was fetched at the default width around the spot;
        # Barchart's legs reach 40 % out. Fetched again as wide as they
        # need, the way the import fetches it (STRIKE_WIDTHS).
        from app.options.chain_fetch import STRIKE_WIDTHS

        need = max(abs(k / spot - 1) for k in wanted) + 0.01
        width = next((w for w in STRIKE_WIDTHS if w >= need), STRIKE_WIDTHS[-1])
        try:
            chain = await service.chain(underlying, pin.expiry, width)
        except Exception:
            logger.warning("Optimizer: the wider %s chain for the pinned structure failed", underlying, exc_info=True)
            return "its strikes lie outside the loaded chain, and the wider one could not be fetched"
    extra = [
        {
            "strike": row.strike,
            "call": _quote_payload(row.call) if row.call is not None else None,
            "put": _quote_payload(row.put) if row.put is not None else None,
        }
        for row in chain.rows
        if row.strike in wanted
    ]
    rows = {**rows_by_expiry, pin.expiry: [*extra, *(r for r in rows_by_expiry.get(pin.expiry, []) if r["strike"] not in wanted)]}
    priced = price_candidate(raw, rows, spot, target, horizon, sigma=sigma, years=years, dist=dist)
    return priced if isinstance(priced, Candidate) else _PINNED_MISSES.get(priced, priced)


def choose_expiries(infos: list[ExpiryInfo], horizon: date, today: date, now: datetime | None = None) -> list[date]:
    """The horizon's own expiry when it is listed, plus the listed expiries
    nearest the offsets after it -- never one before the horizon, since a
    leg that has expired by then has nothing to be worth."""
    usable = [e for e in infos if e.expiry >= horizon and _alive(e, now)]
    if not usable:
        return []
    h_dte = (horizon - today).days
    chosen = pick_expiries(usable, targets=tuple(h_dte + off for off in EXPIRY_OFFSETS), limit=MAX_EXPIRIES)
    if horizon in {e.expiry for e in usable} and horizon not in chosen:
        chosen = sorted([horizon, *chosen])[:MAX_EXPIRIES]
    return chosen


def _signed_limit(spread) -> float:
    return spread.limit_price if spread.direction == "debit" else -spread.limit_price


def atm_sigma(rows: list[dict], spot: float) -> float | None:
    """The at-the-money implied volatility of one expiry's condensed rows:
    the mean of the call and put IV at the strike nearest the spot that
    has both, else whichever side is quoted there -- bid quotes only, as
    screener.bid_iv explains. None when no bid quote carries an IV."""

    def iv(q: dict | None) -> float | None:
        if not q or not q.get("iv") or q["iv"] <= 0 or not q.get("bid") or q["bid"] <= 0:
            return None
        return q["iv"]

    quoted = [r for r in rows if iv(r.get("call")) or iv(r.get("put"))]
    if not quoted:
        return None
    row = min(quoted, key=lambda r: abs(r["strike"] - spot))
    ivs = [v for v in (iv(row.get("call")), iv(row.get("put"))) if v]
    return sum(ivs) / len(ivs) if ivs else None


def cross_rejection(
    cross: float | None,
    cross_total: float,
    risk: float,
    pnl_min: float,
    *,
    max_cross: float = DEFAULT_MAX_CROSS_FRACTION,
    max_of_risk: float = DEFAULT_MAX_CROSS_OF_RISK,
) -> str | None:
    """Why a card is turned away for what crossing the market costs, or None.
    `cross` is the natural's distance from the mid as a share of the mid,
    `cross_total` that distance in dollars for the whole package. Both
    rules answer to the same knob: at 1.0 the caller has asked to see
    everything the market quotes, wide or not. Shared with the Barchart
    import's pre-check, so a row it lets through is one the Optimizer keeps."""
    if max_cross >= 1.0:
        return None
    # A card whose numbers only exist at a mid nobody trades at is worse
    # than no card.
    if cross is not None and cross > max_cross:
        return f"costs {cross:.0%} of its own price to cross -- quoted too wide to fill near these numbers"
    if risk > 0 and cross_total > risk * max_of_risk:
        return (
            f"crossing the market costs {cross_total:,.0f}, {cross_total / risk:.0%} of the "
            f"{risk:,.0f} it puts up -- priced at a mid this package will not fill near"
        )
    if risk > 0 and pnl_min > 0 and pnl_min - cross_total <= 0:
        return f"crossing the market costs {cross_total:,.0f}, more than the {pnl_min:,.0f} it makes at the target"
    return None


def _repriced(
    cand: Candidate,
    spread,
    target: Target,
    horizon: datetime,
    *,
    sigma: float | None = None,
    years: float | None = None,
    cross_total: float = 0.0,
    dist=None,
) -> tuple[list[float], float, float | None, list[PayoffLeg], float] | None:
    """The card's P/L points, risk and chance from the previewed legs and
    limit -- the same arithmetic as the cheap pass, on the numbers the
    ticket will actually carry. Returns the valued legs and the signed net
    with them, so the scenario grid runs on exactly these. None when a
    previewed leg lacks an IV."""
    legs = [
        PayoffLeg(kind=leg.kind, strike=leg.strike, side=leg.side, ratio=leg.ratio_qty, expiry=leg.expiry, iv=leg.iv)
        for leg in spread.legs
    ]
    if cand.strategy == "covered_call":
        legs.append(PayoffLeg(kind="stock", strike=spread.spot, side="buy"))
    net = _signed_limit(spread)
    points = []
    for point in target.points():
        pnl = position_pnl(legs, net, point, horizon, spread.qty)
        if pnl is None:
            return None
        points.append(pnl)
    risk = spread.collateral if spread.collateral > 0 else (spread.max_loss or 0.0)
    chance = None
    if sigma is not None and years is not None and years > 0:
        # Net of the cross, like the rest of the card: a position that has
        # to make back what it paid to get in is not ahead at zero.
        chance = chance_of_profit(
            legs, net, horizon, spread.spot, sigma, years, spread.qty, threshold=cross_total, dist=dist
        )
    return points, risk, chance, legs, net


async def optimize_structures(
    service,
    underlying: str,
    req: OptimizeRequest,
    *,
    today: date | None = None,
    now: datetime | None = None,
    warnings: list[str] | None = None,
    earnings_calendar=None,
) -> dict:
    """Ranked structures for `req.target` on `req.horizon`, each with the
    ticket the widget loads and the preview the ticket would show.

    Raises OrderRejected -- a 422 with a reason -- when there is nothing to
    enumerate from: no price, no listed expiry on or after the horizon, a
    horizon that is today (no greeks, no IV for a contract expiring today),
    or no tradable two-sided strikes."""
    underlying = underlying.upper()
    now = now or datetime.now(timezone.utc)
    today = today or now.astimezone(ET).date()
    warnings = list(warnings or [])

    spot = await service.spot(underlying)
    if not spot:
        raise OrderRejected(f"No price for {underlying}", field="underlying")

    # The board, not the picker's strip: the strip stops a couple of months
    # out, while the expiry axis the reader picks from runs years. A horizon
    # they can click has to be one this can price.
    infos = _expiry_infos((await service.expiries(underlying, board=True)).get("expiries", []))
    horizon = req.horizon
    # Today's expiry is a horizon until the 16:00 ET close (0DTE); after it,
    # or any earlier day, there is nothing left to price.
    if horizon < today or years_between(now, horizon) <= 0:
        raise OrderRejected(
            "The horizon has already settled: today's expiry can be priced until the 16:00 ET close, "
            "an earlier one not at all.",
            field="horizon",
        )
    if req.horizon_expiry is not None and req.horizon_expiry not in {e.expiry for e in infos}:
        raise OrderRejected(f"{req.horizon_expiry.isoformat()} is not a listed expiry for {underlying}", field="horizon")

    # Earnings inside the horizon: said, or -- on request -- avoided by
    # dropping every expiry the report falls on or before.
    earnings_block, infos = await _apply_earnings(earnings_calendar, underlying, horizon, infos, req.avoid_earnings, warnings)
    if req.horizon_only or horizon == today:
        # Only the horizon's own expiry: every leg expires there. A same-day
        # (0DTE) horizon always reads this way: a later expiry's leg would be
        # valued at today's close by the model rather than settled, and a
        # far-OTM one-day call bought for a dime then "returns" 140 % on a
        # move the 0DTE contracts price at nothing -- not a 0DTE trade.
        expiries = [e.expiry for e in infos if e.expiry == horizon and _alive(e, now)]
    else:
        expiries = choose_expiries(infos, horizon, today, now)
    if not expiries:
        raise OrderRejected(f"No listed expiry on or after {horizon.isoformat()} for {underlying}", field="horizon")

    rows_by_expiry_payload, _strikes, chains = await _chain_block(
        service, underlying, expiries, today, strike_pct_range=req.strike_pct_range, max_strikes=OPTIMIZER_MAX_STRIKES
    )
    rows_by_expiry = {expiry: block["strikes"] for expiry, block in rows_by_expiry_payload.items()}
    horizon_moment = datetime.combine(horizon, time(16, 0), tzinfo=ET)
    strategies = req.strategy_set

    # The volatility the chance of profit is measured against: the
    # at-the-money IV of the horizon's own expiry (the first loaded), and
    # with it the one-sigma implied move to the horizon.
    years = years_between(now, horizon)
    sigma = atm_sigma(rows_by_expiry.get(expiries[0], []), spot)
    # The distribution the chance is read under: that expiry's smile, scaled
    # to the horizon. Exact when the horizon is the expiry; before it, an
    # approximation -- the smile of a later date standing in for the
    # horizon's, which is not quoted. Fitted once here, read by every
    # candidate.
    dist = (
        Distribution.from_chain(rows_by_expiry.get(expiries[0], []), spot, sigma, years)
        if sigma and years > 0
        else None
    )
    implied_move = round(spot * sigma * math.sqrt(years), 2) if sigma and years > 0 else None
    # After the implied move, because a target named in implied moves is
    # only a price once this horizon's own move is known.
    target = req.target_for(spot, implied_move)
    if req.target_moves is not None and implied_move is None:
        if req.target_low is None and not req.target_points:
            # Nothing to fall back on: running against a zero target would
            # answer "no structure reaches it", which is true of a price
            # that was never meant.
            raise OrderRejected(
                f"No at-the-money implied volatility in {underlying}'s {expiries[0].isoformat()} chain, so a target "
                "in implied moves cannot be sized for this horizon.",
                field="target_moves",
            )
        warnings.append(
            "The target was asked for in implied moves, but this chain carries no at-the-money IV to size one; "
            "the target price given with the request was used instead."
        )

    short_delta = CONDOR_SHORT_DELTA if req.condor_short_delta_max is None else (CONDOR_SHORT_DELTA[0], req.condor_short_delta_max)
    # A vertical may be as wide as the move the market prices to the
    # horizon (see VERTICAL_WIDTH_SIGMAS); with no implied move to measure
    # against, the strike-count cap inside enumerate_candidates applies.
    max_vertical_width = round(implied_move * VERTICAL_WIDTH_SIGMAS, 2) if implied_move else None
    raws, skipped = enumerate_candidates(
        rows_by_expiry, spot, target, strategies, short_delta=short_delta, max_vertical_width=max_vertical_width
    )
    # The chance is a 201-point integration per candidate, and thousands of
    # candidates are enumerated since the strike window was widened. At Max
    # Return the ranking does not read it (rank_score uses the return alone
    # at preference 0), and every finalist has it recomputed from its
    # previewed legs anyway -- so the cheap pass only pays for it when the
    # slider actually asks.
    cheap_sigma = sigma if req.preference > 0 else None
    cheap_years = years if req.preference > 0 else None
    candidates: list[Candidate] = []
    for raw in raws:
        priced = price_candidate(
            raw, rows_by_expiry, spot, target, horizon_moment, sigma=cheap_sigma, years=cheap_years, dist=dist
        )
        if isinstance(priced, str):
            skipped.add(priced)
        else:
            candidates.append(priced)
    skipped.scored = len(candidates)
    # The floor on a structure's width: the slider's share of the implied
    # move, never below the fat-finger floor of MIN_WIDTH_PCT, and set
    # aside entirely when the caller names a width of its own.
    min_width = (
        req.min_width
        if req.min_width is not None
        else round(max(spot * MIN_WIDTH_PCT, req.width_preference * (implied_move or 0.0)), 2)
    )
    finalists, drop_reasons = filter_and_rank(
        candidates,
        budget=req.budget,
        max_loss=req.max_loss,
        top_k=FINALISTS,
        preference=req.preference,
        min_width=min_width,
    )
    for reason, n in drop_reasons.items():
        skipped.add(reason, n)
    # The caller's own structure goes through to the preview whatever the
    # ranking and the width floor made of it.
    pinned = next((c for c in candidates if req.pinned is not None and req.pinned.matches(c)), None)
    if req.pinned is not None and pinned is None:
        built = await _price_pinned(
            service, underlying, req.pinned, chains, rows_by_expiry, spot, target, horizon_moment,
            sigma=sigma, years=years, dist=dist,
        )
        if isinstance(built, Candidate):
            pinned = built
        else:
            warnings.append(
                f"The screened {STRATEGY_LABELS.get(req.pinned.strategy, req.pinned.strategy)} "
                f"({'/'.join(f'{s:g}' for s in req.pinned.strikes)}, {req.pinned.expiry.isoformat()}) "
                f"could not be priced here: {built}."
            )
    if pinned is not None and not any(c is pinned for c in finalists):
        finalists = [pinned, *finalists]

    results: list[dict] = []
    rejected: list[dict] = []
    tried: set[int] = set()
    account: dict | None = None

    async def settle(batch: list[Candidate]) -> None:
        """Preview `batch`, appending each to `results` or `rejected`."""
        nonlocal account
        if account is None:
            account = await service.account()
        quantities = [qty_for_budget(cand.risk, req.budget) for cand in batch]
        previews = await asyncio.gather(
            *(_preview_one(service, underlying, cand, account, qty) for cand, qty in zip(batch, quantities))
        )
        for cand, qty, (ticket, spread, reason) in zip(batch, quantities, previews):
            tried.add(id(cand))
            if spread is None:
                rejected.append(
                    {
                        "strategy": cand.strategy,
                        "strategy_label": cand.label,
                        "expiry": cand.expiry.isoformat(),
                        "legs_label": cand.legs_label(),
                        "rejected_because": reason,
                    }
                )
                continue
            # Priced before the P/L, because the chance has to clear it too.
            cross_total = 0.0 if spread.net_natural is None else abs(spread.net_natural - spread.net_mid) * 100 * qty
            repriced = _repriced(
                cand, spread, target, horizon_moment, sigma=sigma, years=years, cross_total=cross_total, dist=dist
            )
            if repriced is None:
                rejected.append(
                    {
                        "strategy": cand.strategy,
                        "strategy_label": cand.label,
                        "expiry": cand.expiry.isoformat(),
                        "legs_label": cand.legs_label(),
                        "rejected_because": "a leg has no implied volatility to value it at the horizon",
                    }
                )
                continue
            points, risk, chance, payoff_legs, net_signed = repriced
            touch_at = nearest_breakeven(spread.breakevens, spread.spot)
            touch = (
                chance_of_touch(spread.spot, touch_at, sigma, years)
                if touch_at is not None and sigma is not None and years is not None and years > 0
                else None
            )
            pnl_min = min(points)
            # What the market charges to take this package, against its
            # own price. A card whose numbers only exist at a mid nobody
            # trades at is worse than no card.
            cross = None
            if spread.net_natural is not None and spread.net_mid:
                cross = abs(spread.net_natural - spread.net_mid) / abs(spread.net_mid)
            max_cross = DEFAULT_MAX_CROSS_FRACTION if req.max_cross_fraction is None else req.max_cross_fraction
            max_of_risk = DEFAULT_MAX_CROSS_OF_RISK if req.max_cross_of_risk is None else req.max_cross_of_risk
            too_wide = cross_rejection(cross, cross_total, risk, pnl_min, max_cross=max_cross, max_of_risk=max_of_risk)
            if too_wide is not None:
                rejected.append(
                    {
                        "strategy": cand.strategy,
                        "strategy_label": cand.label,
                        "expiry": cand.expiry.isoformat(),
                        "legs_label": cand.legs_label(),
                        "rejected_because": too_wide,
                    }
                )
                continue
            if risk <= 0 or pnl_min <= 0:
                rejected.append(
                    {
                        "strategy": cand.strategy,
                        "strategy_label": cand.label,
                        "expiry": cand.expiry.isoformat(),
                        "legs_label": cand.legs_label(),
                        "rejected_because": "does not pay off at the target once priced at the ticket's limit",
                    }
                )
                continue
            results.append(
                {
                    "strategy": cand.strategy,
                    "strategy_label": cand.label,
                    "pinned": cand is pinned,
                    "expiry": cand.expiry.isoformat(),
                    "qty": qty,
                    "legs_label": legs_label([leg for leg in _ticket_legs(spread)], cand.expiry),
                    "direction": spread.direction,
                    "net_price": round(_signed_limit(spread), 2),
                    # Distance from the mid to the natural, per share and
                    # as a share of the mid: what a limit at the mid is
                    # waiting for, and what taking the market costs.
                    "cross_cost": None
                    if spread.net_natural is None
                    else round(abs(spread.net_natural - spread.net_mid), 4),
                    "cross_fraction": None if cross is None else round(cross, 4),
                    # What crossing costs this package once, in dollars, and
                    # the numbers with it paid: entry only (an exit may be a
                    # fill at the mid, an expiry, or nothing at all), which
                    # is the conservative half to charge for.
                    "cross_total": round(cross_total, 2),
                    "risk": round(risk, 2),
                    "pnl_at_target": round(sum(points) / len(points), 2),
                    "pnl_min": round(pnl_min, 2),
                    "pnl_mean": round(sum(points) / len(points), 2),
                    "pnl_max": round(max(points), 2),
                    "return_on_risk": round(pnl_min / risk, 4),
                    "pnl_at_target_after_cross": round(sum(points) / len(points) - cross_total, 2),
                    "return_on_risk_after_cross": round((pnl_min - cross_total) / risk, 4),
                    "chance": chance,
                    # The chance the market trades at the nearest breakeven
                    # at any point before the horizon -- what a stop is
                    # managed against, roughly twice the odds of ending
                    # beyond it. Same reflection formula as the ticket's.
                    "touch": touch,
                    "touch_at": touch_at,
                    # Price x volatility at the horizon -- see
                    # optimizer.scenario_matrix. The middle IV row is the
                    # card's own number; the rows around it are what the
                    # "implied volatility unchanged" assumption is worth.
                    "scenario": scenario_matrix(
                        payoff_legs, net_signed, spread.spot, horizon_moment, implied_move or 0.0, spread.qty
                    ),
                    "max_profit": spread.max_profit,
                    "max_loss": spread.max_loss,
                    "breakevens": spread.breakevens,
                    "ticket": ticket.model_dump(mode="json", exclude_none=True),
                    "spread": spread.model_dump(mode="json"),
                }
            )

    if finalists:
        await settle(finalists)
    # A finalist the preview turns away (a quote too wide to cross, a leg
    # with no IV) leaves its seat empty, and with one family asked for that
    # can be every seat: at Max Chance the far shapes rank first and are
    # exactly the ones quoted wide, so the list came back empty while
    # hundreds of priced candidates sat behind them. The next-ranked take
    # the empty seats, a bounded number of rounds.
    if finalists and len(results) < len(finalists):
        everything = max(len(candidates), 1)
        ordered, _ = filter_and_rank(
            candidates,
            budget=req.budget,
            max_loss=req.max_loss,
            top_k=everything,
            per_strategy_cap=everything,
            preference=req.preference,
            min_width=min_width,
        )
        for _round in range(BACKFILL_ROUNDS):
            open_seats = len(finalists) - len(results)
            if open_seats <= 0:
                break
            seats: dict[str, int] = {}
            for r in results:
                seats[r["strategy"]] = seats.get(r["strategy"], 0) + 1
            batch: list[Candidate] = []
            for cand in ordered:
                if id(cand) in tried or seats.get(cand.strategy, 0) >= PER_STRATEGY_CAP:
                    continue
                seats[cand.strategy] = seats.get(cand.strategy, 0) + 1
                batch.append(cand)
                if len(batch) >= open_seats:
                    break
            if not batch:
                break
            await settle(batch)

    # The same blend as the cheap pass, on the final numbers.
    scored = [
        Candidate(
            strategy=r["strategy"], expiry=date.fromisoformat(r["expiry"]), legs=(), net_price=r["net_price"],
            direction=r["direction"], risk=r["risk"], max_profit=r["max_profit"], max_loss=r["max_loss"],
            breakevens=r["breakevens"],
            # Ranked net of the cross: the shapes that win on return alone
            # are the razor-thin ones, whose edge is exactly what crossing
            # eats (a one-wide vertical quoted 0.05 either side).
            pnl_points=[p - r["cross_total"] for p in (r["pnl_min"], r["pnl_mean"], r["pnl_max"])],
            chance=r["chance"],
        )
        for r in results
    ]
    scores = rank_score(scored, req.preference)
    order = sorted(
        range(len(results)),
        key=lambda i: (-scores[id(scored[i])], -results[i]["return_on_risk_after_cross"], results[i]["risk"]),
    )
    ranked = [results[i] for i in order]
    # Same rule as the cheap pass: every family that priced gets a seat
    # before any family takes a second one, or a shape whose collateral is
    # the position itself never survives a list ranked on return on risk.
    results, _ = represent_each_family(ranked, lambda r: r["strategy"], top_k=req.top_n, per_strategy_cap=PER_STRATEGY_CAP)
    # The pinned structure keeps its card even where it ranked out: it
    # takes the last seat of its own family, or the last seat overall.
    held = next((r for r in ranked if r["pinned"]), None)
    if held is not None and not any(r is held for r in results):
        same = [i for i, r in enumerate(results) if r["strategy"] == held["strategy"]]
        if same and len(same) >= PER_STRATEGY_CAP:
            results[same[-1]] = held
        elif len(results) >= req.top_n:
            results[-1] = held
        else:
            results.append(held)
        position = {id(r): i for i, r in enumerate(ranked)}
        results.sort(key=lambda r: position[id(r)])
    for i, r in enumerate(results, start=1):
        r["rank"] = i

    return {
        "underlying": underlying,
        "spot": round(spot, 2),
        "as_of": now.isoformat(timespec="seconds"),
        "target": {"low": target.low, "high": target.high, "points": target.points()},
        "outlook": req.outlook,
        "preference": req.preference,
        "implied_move": implied_move,
        "max_vertical_width": max_vertical_width,
        "min_width": min_width,
        "width_preference": req.width_preference,
        "atm_iv": round(sigma, 4) if sigma else None,
        "horizon": {"date": horizon.isoformat(), "expiries_considered": [e.isoformat() for e in expiries]},
        "earnings": earnings_block,
        "results": results,
        "rejected": rejected,
        "skipped": skipped.to_dict(),
        "warnings": warnings,
        "disclaimer": DISCLAIMER,
    }


async def _apply_earnings(calendar, underlying: str, horizon: date, infos: list[ExpiryInfo], avoid: bool, warnings: list[str]):
    """(earnings block, expiries to consider). With the calendar silent the
    block is None and the list is untouched; `avoid` then cannot do
    anything, and the warning says so rather than letting the switch look
    honoured."""
    if calendar is None:
        if avoid:
            warnings.append("Avoid earnings was asked for, but no earnings calendar is configured; nothing was excluded.")
        return None, infos
    try:
        earnings = await calendar.next_earnings(underlying)
    except Exception:
        logger.exception("Earnings lookup failed for %s", underlying)
        earnings = None
    if earnings is None:
        if avoid:
            warnings.append("Avoid earnings: no upcoming report is known for this symbol; nothing was excluded.")
        return None, infos
    held_through = earnings.before(horizon)
    block = {**earnings.to_dict(), "held_through": held_through, "avoided": False}
    if not avoid:
        if held_through:
            warnings.append(
                f"Earnings on {earnings.report_date.isoformat()} fall inside this horizon: every structure below is held "
                "through the report, and the IV in its price will not survive it."
            )
        return block, infos
    if held_through:
        raise OrderRejected(
            f"The horizon {horizon.isoformat()} is on or after the earnings report on {earnings.report_date.isoformat()}; "
            "pick an earlier expiry, or allow holding through earnings.",
            field="horizon",
        )
    kept = [e for e in infos if not earnings.before(e.expiry)]
    dropped = len(infos) - len(kept)
    block["avoided"] = True
    if dropped:
        warnings.append(
            f"Avoid earnings: {dropped} expir{'y' if dropped == 1 else 'ies'} on or after the report on "
            f"{earnings.report_date.isoformat()} left out."
        )
    return block, kept


def _ticket_legs(spread):
    """The previewed legs as TicketLegs, for the label (ratio and expiry
    included)."""
    from app.options.models import TicketLeg

    return [
        TicketLeg(kind=leg.kind, strike=leg.strike, side=leg.side, ratio=leg.ratio_qty, expiry=leg.expiry)
        for leg in spread.legs
    ]


def qty_for_budget(risk: float, budget: float | None) -> int:
    """How many packages a budget buys. One when no budget was named --
    the old behaviour, and the only honest answer when nothing says how
    much to deploy.

    Without this the list is decided by the size of its denominator: a
    one-strike-wide call spread risking 46 dollars shows a fine return on
    risk and makes 54 dollars, and it outranks the spread that would have
    made a thousand. Sizing every candidate to the same money is what
    makes their profits comparable at all.
    """
    if budget is None or risk <= 0:
        return 1
    return max(1, int(budget // risk))


async def _preview_one(service, underlying: str, cand: Candidate, account: dict, qty: int = 1):
    """(ticket, spread, reason) -- spread None with the reason when the
    finalist cannot be built or priced, same convention as the Idea tab's
    _price_one."""
    try:
        ticket = candidate_ticket(underlying, cand, qty)
    except ValueError as exc:
        logger.warning("Optimizer candidate %s rejected by SpreadTicket: %s", cand.strategy, exc)
        return None, None, f"could not be built into a valid {STRATEGY_LABELS.get(cand.strategy, cand.strategy)} ticket"
    try:
        spread = await service.preview(ticket, account=account)
    except TradingError as exc:
        return ticket, None, str(exc)
    except Exception:
        logger.exception("Optimizer preview failed for %s %s", cand.strategy, underlying)
        return ticket, None, "could not be priced right now"
    return ticket, spread, None


# --- comparing expiries ---------------------------------------------------

# The horizons a sweep walks, in days to expiry: the listed expiry nearest
# each. A week, a fortnight, a month, six weeks, a quarter -- the span most
# structures are opened over, and few enough that a sweep is five runs, not
# forty. A caller wanting further out (LEAPS, a year) names its own; the
# ceiling is the board's, since every horizon is a listed expiry.
SWEEP_DTES: tuple[int, ...] = (7, 14, 30, 45, 90)
# Per horizon, so a sweep costs a handful of previews rather than a dozen
# per run: the reader is comparing horizons here, not picking a structure.
SWEEP_TOP_N = 3


def sweep_horizons(
    infos: list[ExpiryInfo], today: date, dtes: tuple[int, ...] = SWEEP_DTES, now: datetime | None = None
) -> list[date]:
    """The expiries a sweep runs, one per requested distance. Pure, and
    deduplicated: a board listing only monthlies answers with the monthlies
    it has rather than the same expiry four times.

    A distance of 0 asks for today's expiry (0DTE), which is a horizon only
    while it is alive -- listed and before the 16:00 ET close (see _alive).
    It is taken by that request alone: the other distances still pick from
    a day out, so a "week" never lands on a contract expiring this afternoon."""
    usable = [e for e in infos if e.dte >= 1 and e.contract_count > 0]
    later = [d for d in dtes if d > 0]
    picked = pick_expiries(usable, targets=later, limit=len(later)) if later else []
    if 0 in dtes:
        same_day = next((e for e in infos if e.dte == 0 and e.contract_count > 0 and _alive(e, now)), None)
        if same_day is not None:
            picked = [same_day.expiry, *picked]
    return picked


async def compare_horizons(
    service,
    underlying: str,
    req: OptimizeRequest,
    *,
    dtes: tuple[int, ...] | None = None,
    today: date | None = None,
    now: datetime | None = None,
    earnings_calendar=None,
) -> dict:
    """One optimizer run per horizon, so the reader can see where a view
    pays best rather than re-running the panel by hand.

    The target travels as implied moves (req.target_moves), which is what
    makes the rows comparable: a fixed price would hand the longest horizon
    the win every time, for having the most time to reach it. Each run
    prices its own horizon's implied move into its own target.

    Runs are sequential on purpose. Each one fetches chains and previews
    its finalists through the broker; four of them at once is a burst of
    option-chain requests for a comparison nobody is watching by the
    millisecond.
    """
    underlying = underlying.upper()
    now = now or datetime.now(timezone.utc)
    today = today or now.astimezone(ET).date()
    wanted = tuple(dtes or req.sweep_dtes or SWEEP_DTES)

    spot = await service.spot(underlying)
    if not spot:
        raise OrderRejected(f"No price for {underlying}", field="underlying")
    # The board: a comparison out to a year has to see the expiries a year
    # out, which the picker's strip (a couple of months) does not carry.
    infos = _expiry_infos((await service.expiries(underlying, board=True)).get("expiries", []))
    horizons = sweep_horizons(infos, today, wanted, now)
    if not horizons:
        raise OrderRejected(f"{underlying} has no listed expiry to compare", field="horizon")

    runs: list[dict] = []
    for horizon in horizons:
        update = {"horizon_expiry": horizon, "horizon_date": None, "top_n": min(req.top_n, SWEEP_TOP_N)}
        if req.target_moves is not None:
            # In moves mode the price fields are dropped on purpose: a
            # horizon whose chain cannot size an implied move must say so,
            # not quietly fall back to a price that means something else
            # here and leave one row incomparable with the rest.
            update |= {"target_low": None, "target_high": None, "target_points": None}
        one = req.model_copy(update=update)
        try:
            result = await optimize_structures(
                service, underlying, one, today=today, now=now, earnings_calendar=earnings_calendar
            )
        except TradingError as exc:
            # One horizon that cannot be built (earnings avoided it, no
            # two-sided strikes) is a row with a reason, not the end of the
            # comparison.
            runs.append({"expiry": horizon.isoformat(), "dte": (horizon - today).days, "unavailable": exc.to_detail()["message"]})
            continue
        best = (result.get("results") or [None])[0]
        runs.append(
            {
                "expiry": horizon.isoformat(),
                "dte": (horizon - today).days,
                "implied_move": result.get("implied_move"),
                "atm_iv": result.get("atm_iv"),
                "target": result.get("target"),
                "best": best,
                "results": result.get("results") or [],
                "skipped": result.get("skipped"),
                "warnings": result.get("warnings") or [],
                "earnings": result.get("earnings"),
            }
        )
    return {
        "underlying": underlying,
        "spot": spot,
        "target_moves": req.target_moves,
        "target_moves_both": req.target_moves_both,
        "runs": runs,
        "dtes": list(wanted),
        "disclaimer": DISCLAIMER,
    }
