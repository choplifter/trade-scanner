"""Which underlyings are worth writing premium on, and which are worth
buying it -- the Optimizer's question one level up.

The Optimizer takes a symbol and finds the structure; this takes a list of
symbols and finds the ones whose chain is suited to a strategy at all. The
criteria are the ones a premium seller screens on: enough open interest to
get out again, quotes tight enough that crossing does not eat the credit,
an expiry 30-60 days out, no earnings inside it, and short strikes near a
given delta.

Two of the usual criteria are not available here and the rows say so
rather than guessing:

*Contract volume* was once out of reach -- a day bar per contract is
hundreds of calls -- until the chain itself started carrying it
(`fetch_day_volumes` asks for a whole expiry in one request). The screen
now sums it across the screened expiry and judges it like open interest:
the two answer different questions, since a strike can carry ten thousand
open contracts and trade none of them today.

*IV percentile* needs a year of readings per symbol, and the store fills
only for symbols someone looked at (app.options.iv_history_store). Where
a rank exists it is reported; the measure that always works is implied
against **realised** volatility -- the close-to-close deviation of the last
20 sessions, which needs only the daily bars the app already fetches. IV
well above RV is the premium seller's edge; below it, the buyer's.

Nothing here decides anything. Every row carries the numbers, which
criteria they pass, and a one-line reason; the ranking is by how many
criteria pass and then by the IV/RV ratio, in the direction the strategy
asks for.
"""

from __future__ import annotations

import asyncio
import logging
import math
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta, timezone
from typing import Literal

from pydantic import BaseModel, Field, model_validator

from app.options.chain import Chain, StrikeRow
from app.options.distribution import Distribution
from app.options.iv_context import bid_iv, cone_reading
from app.options.chain_fetch import CHAIN_DAYS_AHEAD, STRIKE_PCT_RANGE
from app.options.optimizer import CHANCE_GRID_POINTS, CHANCE_SIGMA_REACH, _norm_cdf, position_pnl, profit_mass
from app.options.payoff import PayoffLeg, years_between
from app.services.market_clock import ET
from app.trading.errors import OrderRejected

logger = logging.getLogger(__name__)

Bias = Literal["sell_premium", "buy_premium", "long_vega", "neutral"]

# What to do about a report inside the expiry. Not a boolean, because
# *when* it falls decides everything for a short premium structure:
#
#   early -- the implied volatility that made the credit fat collapses
#   within days, and weeks of quiet decay follow on strikes that were
#   chosen for the whole period. The crush is most of the edge.
#
#   late -- the same jump lands on a position with little time left, high
#   gamma and strikes the market has since walked up to. Nothing recovers
#   a gap two days before expiry.
#
# "early" is the default for the credit structures for that reason. It is
# not a free lunch: the market prices the jump, and the edge is the
# variance premium on average, not the absence of a tail.
EarningsPolicy = Literal["avoid", "early", "ignore"]
# Where the line between early and late sits, as a share of the position's
# life. A third leaves two thirds of the period to recover in.
EARLY_EARNINGS_FRACTION = 1 / 3

# What is being screened for. The shared criteria (open interest, quote
# width, expiry, earnings, the short deltas) describe a chain and apply to
# all of them; each strategy adds what its own shape needs, because a
# chain that suits a cash-secured put can still be useless for a vertical
# -- five-dollar strikes on a fifteen-dollar stock leave no wing to buy.
Strategy = Literal[
    "cash_secured_put",
    "covered_call",
    "credit_spread",
    "iron_condor",
    "debit_spread",
    "long_option",
    "calendar",
]

# Which policy each strategy gets when the request does not name one. The
# credit structures are the ones whose whole thesis is the crush; a long
# option bought before a print pays for the event and then watches its own
# volatility collapse, so those avoid it.
EARNINGS_POLICY: dict[str, EarningsPolicy] = {
    "cash_secured_put": "early",
    "covered_call": "early",
    "credit_spread": "early",
    "iron_condor": "early",
    "debit_spread": "avoid",
    "long_option": "avoid",
    "calendar": "avoid",
}

STRATEGY_BIAS: dict[str, Bias] = {
    "cash_secured_put": "sell_premium",
    "covered_call": "sell_premium",
    "credit_spread": "sell_premium",
    "iron_condor": "sell_premium",
    "debit_spread": "buy_premium",
    "long_option": "buy_premium",
    # A calendar sells the front and buys the back. It wants a slope between
    # the two (its own criterion, term_ratio) -- and, being long vega and
    # short gamma, a low level against the symbol's own year: it gains
    # when implied volatility rises and the stock sits still (Natenberg,
    # Option Volatility and Pricing, 2nd ed., ch. 11 "Calendar Spread").
    # So the IV rank is judged as for a buyer; IV/RV is reported and not
    # judged, because the front it is read on is rich by design.
    "calendar": "long_vega",
}

def sides_for(strategy: str, side: str = "put") -> tuple[str, ...]:
    """The sides a strategy actually trades, and so the only ones it picks,
    judges and shows. A cash-secured put is the puts alone, a covered call
    the calls, a vertical the side asked for, a condor both. The two that
    judge a chain rather than a structure (long option, calendar) read
    both, as before."""
    if strategy == "cash_secured_put":
        return ("put",)
    if strategy == "covered_call":
        return ("call",)
    if strategy in ("credit_spread", "debit_spread"):
        return (side,)
    return ("put", "call")


VERTICAL_NAMES = {
    ("credit_spread", "put"): "bull put",
    ("credit_spread", "call"): "bear call",
    ("debit_spread", "put"): "bear put",
    ("debit_spread", "call"): "bull call",
}


# Strategies whose shape needs a wing beyond the short strike.
SPREAD_STRATEGIES = frozenset({"credit_spread", "iron_condor", "debit_spread"})
# What a credit structure must bring in against the width it risks. The
# number belongs to the delta band it is screened at: a 30-delta short
# brings back about a third of the width, a 15-delta one -- the middle of
# SHORT_DELTA_BAND -- nearer a tenth. Measured on the watchlist at a
# 3 %-of-spot width the real spread is 7-11 % (IWM 253/261 at 9 %, AAPL
# 305/310 at 11 %), so the bar sits at 10 % and separates those from the
# far-out strikes that bring back a rounding error.
MIN_CREDIT_TO_WIDTH = 0.10
# How wide the wing is aimed at, as a share of spot, and how far out one
# is accepted at all. Aimed rather than nearest: the strike next to the
# short is half a point away on an ETF chain, and a 0.50-wide vertical is
# not a trade -- it also reads as a failure on credit-to-width, since the
# ratio falls with the width. Three percent of spot is ~8 points on a 260
# ETF, the width these are actually written at.
WING_TARGET_PCT = 0.03
WING_REACH_PCT = 0.06
# A floor in points, so the aim never lands under one strike increment. 3 %
# of a 78-dollar ETF is 2.30 and reads as "a bit over two points"; on a
# chain listing whole dollars the picker then takes 2. 3 % of a 39-dollar
# one is 1.18 and the nearest listed width is 1 -- a vertical whose whole
# risk is a dollar, where the commission on eight legs is a real share of
# the credit. Seen on TLT and XLU on 2026-10-01, both of which came back
# with one-point wings and an expectancy a hair under zero because of it.
WING_MIN_POINTS = 1.0
# The time the wing percentages are sized for, and the shortest the
# scaling counts (an hour), so the last minutes do not shrink it to nothing.
WING_FULL_YEARS = 30 / 365
WING_MIN_YEARS = 1 / (365 * 24)
# How far the chain must be fetched. The default band is ten percent of
# spot, which is the right cost for a chain being polled every fifteen
# seconds and nowhere near what this screen looks for: a short strike
# around fifteen delta sits roughly one standard deviation out, and a wing
# is bought beyond it. Measured 2026-10-01 on NVDA at 230.72 -- 43 days,
# 32 % implied -- the fetched band ended at 253.79 while the wing for the
# 250 call had to be found between 250 and 263.8. The band held nine
# strikes, no wing existed in it, and the row failed as though the market
# offered none.
#
# So the band is sized per symbol from the realised volatility, which is
# already in hand before the chain is fetched: a move of this many sigma
# over the holding period, plus the wing's own reach. Calm names stay
# cheap -- an index ETF at 11 % realised over 43 days asks for 12 % -- and
# only the volatile ones pay for the width they actually need.
CHAIN_SIGMA_REACH = 1.5
# With no usable closes there is nothing to size from, and the failure
# mode being fixed here is a band that is too narrow.
CHAIN_WIDTH_UNKNOWN = 0.25
CHAIN_WIDTH_MAX = 0.60
# A calendar wants the front expiry priced above the back one. Below this
# the slope is not worth the two commissions.
MIN_TERM_RATIO = 1.03

# The screen's defaults, which are the conventional premium-selling ones.
DTE_RANGE = (30, 60)
# Open interest across the *screened expiry's* strikes, not the whole
# chain: that is what one fetch can see, and the two numbers differ by an
# order of magnitude. Measured this way the liquid index ETFs come in
# around 6-14k (QQQ 7.5k, TLT 13.7k, IWM 5.7k on a 38-day expiry) and a
# single name around 1k, so the bar for "deep enough to get out of" sits
# at 5k. A screen written against a whole-chain number like 50k would
# reject everything and look broken.
MIN_OPEN_INTEREST = 5_000
# Contracts traded today across the screened expiry, not the whole chain
# and not a whole session's worth for every expiry -- the same narrowing
# that put the open-interest bar at 5,000 rather than a published 50,000.
# Zero by default: a screen run before the open has no volume yet, and a
# criterion that fails everything at 09:00 is noise, not a filter.
MIN_OPTION_VOLUME = 0
# What one position may risk against the account, as a share of equity.
# The screen can only judge this when it knows the account; without one it
# reports the dollars and leaves the verdict out. Two percent is the
# conventional line, and it is the one the MU condor missed by a factor of
# fourteen (13,487 a contract against 97,000 of equity).
MAX_RISK_PCT = 2.0
MAX_SPREAD_FRACTION = 0.10
SHORT_DELTA_BAND = (0.10, 0.20)
# Sessions of closes behind the realised volatility. Twenty is a trading
# month: long enough to be a measure, short enough to still describe now.
REALISED_SESSIONS = 20
# What counts as implied volatility being rich or cheap against realised.
# The gap is normally positive -- the variance risk premium is why selling
# options pays at all -- so "rich" has to mean more than "positive".
RICH_IV_RATIO = 1.20
CHEAP_IV_RATIO = 0.95
# And against its own past year: where today's IV sits in its 52-week
# range, the bands the IV-rank light uses everywhere else (ivTone in the
# frontend's eventMarks.ts). A row without the history for a rank is not
# judged on it -- unknown, not failed.
RICH_IV_RANK = 60.0
CHEAP_IV_RANK = 30.0
# Daily bars fetched per screen, in calendar days: a year of cone spells
# (252 sessions) plus the longest spell before the first of them (126) --
# 378 sessions, about 550 calendar days.
CONE_BARS_LOOKBACK_DAYS = 560
# How many symbols one run may price. Each costs three calls (contracts,
# snapshots, day bars) and about 0.4 s, so the cap is what keeps a screen
# off the broker's rate limit rather than an opinion about breadth.
#
# It was 60, which is where the breadth was actually being lost: measured
# 2026-10-01, 829 names cleared price and liquidity and 769 of them were
# dropped by this number alone. 300 is about two minutes cold and seconds
# warm, in line with the other click-to-run tools here; the default stays
# well under it so the common run is quick.
MAX_SYMBOLS = 300
# Stage one: which of the universe's thousands are worth a chain at all.
# The universe already carries last price and 20-day dollar volume, so
# this costs nothing -- the expensive part is deliberately downstream.
#
# Dollar volume rather than share volume, because a liquid *stock* is the
# only cheap proxy for a liquid *chain*: the screen cannot see quote
# widths before it fetches them. 20 million a day is roughly where option
# quotes stop being a penny wide.
MIN_DOLLAR_VOLUME = 20_000_000.0
# A cash-secured put on a 1,000-dollar stock puts up 100,000, and a
# covered call needs the hundred shares first. Above this the structures a
# screen finds are ones the account cannot take -- but that is an argument
# about *committing capital*, and it was being applied to every strategy.
# A defined-risk spread on the same stock risks the width between its
# wings, which has nothing to do with the share price: an iron condor on a
# 1,070-dollar underlying can risk 150 dollars. So the ceiling belongs to
# the strategies that tie up the underlying, and the rest only need a
# price high enough for strikes to be spaced usefully.
MAX_UNDERLYING_PRICE = 500.0
MAX_UNDERLYING_PRICE_DEFINED_RISK = 5000.0
MIN_UNDERLYING_PRICE = 15.0
# Strategies that put up the underlying rather than a width.
CAPITAL_STRATEGIES = frozenset({"cash_secured_put", "covered_call"})


class ScreenRequest(BaseModel):
    # The list to price. Left out with `scan_universe`, stage one picks it.
    symbols: list[str] | None = Field(default=None, max_length=MAX_SYMBOLS)
    # Screen the whole tradable universe instead of a named list: stage one
    # narrows it to `limit` on price and dollar volume, which the universe
    # already carries, and only those get a chain. The default, because the
    # question this answers is "where is there something worth writing",
    # and a watchlist cannot answer it. A caller that passes `symbols` is
    # screening that list regardless -- see screen_underlyings.
    scan_universe: bool = True
    limit: int = Field(default=100, ge=1, le=MAX_SYMBOLS)
    min_dollar_volume: float = Field(default=MIN_DOLLAR_VOLUME, ge=0.0)
    min_price: float = Field(default=MIN_UNDERLYING_PRICE, gt=0.0)
    max_price: float = Field(default=MAX_UNDERLYING_PRICE, gt=0.0)
    # Defined risk, both sides, and the shape the rest of the app is
    # built to price. A cash-secured put ties up the underlying, which is
    # a different decision and rarely the one being asked here.
    strategy: Strategy = "iron_condor"
    # Which side a vertical is written on: a credit spread on the puts is a
    # bull put, on the calls a bear call; a debit spread on the puts is a
    # bear put, on the calls a bull call. Ignored by the other strategies,
    # whose side is fixed (see sides_for).
    side: Literal["put", "call"] = "put"
    # What the structure's credit, expectancy and extremes are priced at:
    # the mids (the default, as before) or the natural -- every leg filled
    # at its bid or ask, Barchart's convention and the honest number for a
    # limit meant to fill at once. The chance of profit is net of the cross
    # either way.
    price_at: Literal["mid", "natural"] = "mid"
    # Besides the row's own structure, the same one at CANDIDATE_DELTAS
    # (no extra fetch), and with `candidate_expiries` 2 on a second expiry
    # in the window too (one more chain a symbol).
    candidates: bool = True
    candidate_expiries: int = Field(default=1, ge=1, le=2)
    # 0 screens today's expiry (0DTE).
    dte_min: int = Field(default=DTE_RANGE[0], ge=0, le=400)
    dte_max: int = Field(default=DTE_RANGE[1], ge=0, le=400)
    min_open_interest: int = Field(default=MIN_OPEN_INTEREST, ge=0)
    min_option_volume: int = Field(default=MIN_OPTION_VOLUME, ge=0)
    # Share of equity one position may risk, in percent. None uses
    # MAX_RISK_PCT; 0 leaves the criterion out.
    max_risk_pct: float | None = Field(default=None, ge=0.0, le=100.0)
    max_spread_fraction: float = Field(default=MAX_SPREAD_FRACTION, gt=0.0, le=1.0)
    # How wide the wing is aimed at, as a share of spot, and how far out one
    # is accepted at all. Worth varying per run: the width sets the whole
    # risk of the vertical, and with it the credit-to-width ratio and the
    # expectancy, so the same chain can be a trade at one width and not at
    # another.
    wing_target_pct: float = Field(default=WING_TARGET_PCT, gt=0.0, le=0.5)
    wing_reach_pct: float = Field(default=WING_REACH_PCT, gt=0.0, le=0.5)
    # Or name the width in points outright, which is how a chain with fixed
    # strike increments is actually read. Wins over the percentage.
    wing_points: float | None = Field(default=None, gt=0.0)
    # Take the monthly expiry when the window holds one. See pick_expiry
    # for why it is the default: a weekly's strike ladder is short, and a
    # wing that cannot be bought reads as a market offering none.
    prefer_monthly: bool = True
    short_delta_min: float = Field(default=SHORT_DELTA_BAND[0], gt=0.0, lt=1.0)
    short_delta_max: float = Field(default=SHORT_DELTA_BAND[1], gt=0.0, lt=1.0)
    # An earnings report inside the expiry is a different trade: the IV is
    # rich because of the print, and it collapses with it.
    # Left unset, each strategy's own default applies (see EARNINGS_POLICY):
    # the credit structures take an early report, the rest avoid one.
    earnings_policy: EarningsPolicy | None = None
    # Kept for callers written before the policy existed: True means
    # "avoid", False means "ignore", and `earnings_policy` wins when given.
    avoid_earnings: bool = True

    @property
    def bias(self) -> Bias:
        return STRATEGY_BIAS[self.strategy]

    @property
    def policy(self) -> EarningsPolicy:
        if self.earnings_policy is not None:
            return self.earnings_policy
        return EARNINGS_POLICY[self.strategy] if self.avoid_earnings else "ignore"

    @model_validator(mode="after")
    def _check(self) -> "ScreenRequest":
        # The price ceiling follows the strategy unless the caller named
        # one: capital-committing shapes keep the old limit, defined-risk
        # ones are not bounded by a share price they never put up.
        if "max_price" not in self.model_fields_set and self.strategy not in CAPITAL_STRATEGIES:
            object.__setattr__(self, "max_price", MAX_UNDERLYING_PRICE_DEFINED_RISK)
        if not self.symbols and not self.scan_universe:
            raise ValueError("give symbols, or ask for scan_universe")
        if self.min_price > self.max_price:
            raise ValueError("min_price must not exceed max_price")
        if self.dte_min > self.dte_max:
            raise ValueError("dte_min must not exceed dte_max")
        if self.short_delta_min > self.short_delta_max:
            raise ValueError("short_delta_min must not exceed short_delta_max")
        if self.wing_target_pct > self.wing_reach_pct:
            raise ValueError("wing_target_pct must not exceed wing_reach_pct")
        return self

    def wing_width_for(self, spot: float, years: float | None = None) -> tuple[float, float]:
        """(aimed width, furthest accepted) in points for this spot.

        The percentages are sized for a month or more. A shorter expiry has
        a smaller expected move -- it shrinks with the square root of the
        time left -- so the wing does too: 3 % of spot at 30 days, about
        1.4 % at 7, about 0.3 % on the morning of a 0DTE. Unscaled, a 0DTE
        put spread on SPY got a $23 wing against a 12-cent credit."""
        if self.wing_points is not None:
            # The reach keeps its proportion to the aim, so naming a width
            # in points does not also silently narrow what is accepted.
            ratio = self.wing_reach_pct / self.wing_target_pct
            return self.wing_points, self.wing_points * ratio
        scale = 1.0
        if years is not None and years < WING_FULL_YEARS:
            scale = math.sqrt(max(years, WING_MIN_YEARS) / WING_FULL_YEARS)
        target = max(spot * self.wing_target_pct * scale, WING_MIN_POINTS)
        return target, max(spot * self.wing_reach_pct * scale, target)


@dataclass
class Criterion:
    """One line of the screen: what was asked, what was found, and whether
    it passed. `value` is None when the number could not be had at all,
    which is reported as "unknown" and never as a pass."""

    key: str
    label: str
    value: float | None
    passed: bool | None
    detail: str


@dataclass
class Row:
    symbol: str
    expiry: date | None = None
    dte: int | None = None
    spot: float | None = None
    atm_iv: float | None = None
    realised_vol: float | None = None
    # The volatility expected over the expiry's life (iv_context.
    # forecast_vol) -- what the breakeven volatility is held against.
    forecast_vol: float | None = None
    # Set when the screened expiry is outside the comparable 20-90 DTE band:
    # the 30-60 day expiry the IV is judged on instead (see _judged_iv).
    ref_expiry: date | None = None
    ref_dte: int | None = None
    ref_iv: float | None = None
    iv_rv_ratio: float | None = None
    # The ATM straddle's move to the expiry's 16:00 ET close -- for a 0DTE,
    # the rest of today (see expected_move_of).
    expected_move: dict | None = None
    iv_rank: float | None = None
    iv_rank_samples: int = 0
    # Where the judged IV sits among the realised vols of past spells as
    # long as the expiry (0-100), and the spell length in sessions.
    cone_pct: float | None = None
    cone_window: int | None = None
    # None when the expiry reports none at all -- not knowable, as
    # opposed to zero. See where it is summed.
    open_interest: int | None = None
    # Contracts traded today across this expiry; None when the chain was
    # built without day bars (a replayed session).
    option_volume: int | None = None
    short_put: dict | None = None
    short_call: dict | None = None
    # A vertical built off each short leg, where the chain has a wing.
    put_spread: dict | None = None
    call_spread: dict | None = None
    # What the structure the screen names is worth: max profit and loss,
    # the chance of each, and the expected value across the distribution.
    outcome: dict | None = None
    # Each vertical valued on its own, under the volatility its own strikes
    # trade at. Deliberately not two halves of `outcome`: that is one
    # expectation under one distribution, and a terminal price cannot be
    # distributed one way for the puts and another for the calls. These
    # answer a different question -- whether a side is priced above or
    # below what its own corner of the smile implies -- and it is the
    # question that says which side is carrying the structure. See
    # _side_outcome.
    put_outcome: dict | None = None
    call_outcome: dict | None = None
    # The same structure at other deltas (and expiries): see _candidates.
    candidates: list = field(default_factory=list)
    # Set under the avoid policy when every expiry in the window holds the
    # next report: the symbol is left out of the table, counted instead.
    excluded_by_earnings: bool = False
    # A written structure that brings in nothing once every leg is crossed
    # (the short's bid at or under the wing's ask): not tradable for a
    # credit, so left out and named instead.
    excluded_no_credit: bool = False
    # The calendar's slope: the back expiry's ATM IV and front over back.
    back_expiry: date | None = None
    back_iv: float | None = None
    term_ratio: float | None = None
    earnings_date: date | None = None
    # The account this row is judged against, when the screen knows one.
    equity: float | None = None
    criteria: list[Criterion] = field(default_factory=list)
    note: str | None = None

    @property
    def risk_share(self) -> float | None:
        """What this structure's max loss is of the account's equity. The
        other "risk" on the row is the structure's own reward ratio; this
        one is the size decision, and they are easy to confuse, so both
        travel as their own field rather than as one word."""
        if not self.equity or self.equity <= 0 or not self.outcome:
            return None
        max_loss = self.outcome.get("max_loss")
        return None if max_loss is None else abs(max_loss) / self.equity

    @property
    def volume_oi_ratio(self) -> float | None:
        """Today's contracts against the positions already open. Above 1
        the expiry is being *built* today rather than carried: the open
        interest says a crowd is positioned, this says whether anyone is
        still trading it. None when no day bars were read."""
        if self.option_volume is None or not self.open_interest:
            return None
        return self.option_volume / self.open_interest

    @property
    def passed(self) -> int:
        return sum(1 for c in self.criteria if c.passed)

    @property
    def scored(self) -> int:
        return sum(1 for c in self.criteria if c.passed is not None)

    def to_dict(self) -> dict:
        return {
            "symbol": self.symbol,
            "expiry": self.expiry.isoformat() if self.expiry else None,
            "dte": self.dte,
            "spot": None if self.spot is None else round(self.spot, 2),
            "atm_iv": None if self.atm_iv is None else round(self.atm_iv, 4),
            "realised_vol": None if self.realised_vol is None else round(self.realised_vol, 4),
            "forecast_vol": None if self.forecast_vol is None else round(self.forecast_vol, 4),
            "ref_expiry": self.ref_expiry.isoformat() if self.ref_expiry else None,
            "ref_dte": self.ref_dte,
            "ref_iv": None if self.ref_iv is None else round(self.ref_iv, 4),
            "iv_rv_ratio": None if self.iv_rv_ratio is None else round(self.iv_rv_ratio, 3),
            "expected_move": self.expected_move,
            "iv_rank": self.iv_rank,
            "iv_rank_samples": self.iv_rank_samples,
            "cone_pct": self.cone_pct,
            "cone_window": self.cone_window,
            "open_interest": self.open_interest,
            "option_volume": self.option_volume,
            "volume_oi_ratio": None if self.volume_oi_ratio is None else round(self.volume_oi_ratio, 3),
            "short_put": self.short_put,
            "short_call": self.short_call,
            "put_spread": self.put_spread,
            "call_spread": self.call_spread,
            "outcome": self.outcome,
            "put_outcome": self.put_outcome,
            "call_outcome": self.call_outcome,
            "candidates": self.candidates,
            "risk_share": None if self.risk_share is None else round(self.risk_share, 4),
            "back_expiry": self.back_expiry.isoformat() if self.back_expiry else None,
            "back_iv": None if self.back_iv is None else round(self.back_iv, 4),
            "term_ratio": None if self.term_ratio is None else round(self.term_ratio, 3),
            "earnings_date": self.earnings_date.isoformat() if self.earnings_date else None,
            "criteria": [
                {"key": c.key, "label": c.label, "value": c.value, "passed": c.passed, "detail": c.detail}
                for c in self.criteria
            ],
            "passed": self.passed,
            "scored": self.scored,
            "note": self.note,
        }


def _number_or_none(value) -> float | None:
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def realised_vol(closes: list[float], sessions: int = REALISED_SESSIONS) -> float | None:
    """Annualised close-to-close volatility of the last `sessions` returns,
    or None short of a full window -- the screen judges every row on the
    same span. The one estimator the app uses (iv_context.realized_vol),
    so the Screener's IV/RV and the strip's agree."""
    from app.options.iv_context import realized_vol

    return realized_vol(closes, window=sessions, min_returns=sessions)


def atm_row(rows: list[StrikeRow], spot: float) -> StrikeRow | None:
    quoted = [r for r in rows if bid_iv(r.call) or bid_iv(r.put)]
    return min(quoted, key=lambda r: abs(r.strike - spot)) if quoted else None


def atm_iv_of(rows: list[StrikeRow], spot: float) -> float | None:
    row = atm_row(rows, spot)
    if row is None:
        return None
    ivs = [iv for iv in (bid_iv(row.call), bid_iv(row.put)) if iv]
    return sum(ivs) / len(ivs) if ivs else None


def spread_fraction(bid: float | None, ask: float | None) -> float | None:
    """What crossing this quote costs against its own mid. None when the
    contract is not two-sided -- which is worse than wide, not better."""
    if bid is None or ask is None or bid <= 0 or ask <= 0 or ask < bid:
        return None
    mid = (bid + ask) / 2
    return (ask - bid) / mid if mid > 0 else None


def pick_short(rows: list[StrikeRow], kind: str, band: tuple[float, float]) -> dict | None:
    """The strike whose |delta| sits nearest the middle of `band`, with the
    numbers a screen judges it by. None when no contract of that kind is
    quoted with a delta."""
    lo, hi = band
    target = (lo + hi) / 2
    best: tuple[float, StrikeRow] | None = None
    for row in rows:
        quote = row.call if kind == "call" else row.put
        if quote is None or quote.delta is None:
            continue
        delta = abs(quote.delta)
        if not 0 < delta < 1:
            continue
        distance = abs(delta - target)
        if best is None or distance < best[0]:
            best = (distance, row)
    if best is None:
        return None
    row = best[1]
    quote = row.call if kind == "call" else row.put
    assert quote is not None
    frac = spread_fraction(quote.bid, quote.ask)
    # Judged on the number that is shown: a delta the card prints as 0.10
    # must not be marked out of a band that starts at 0.10 because the
    # float behind it is 0.09999999998.
    delta = round(abs(quote.delta or 0.0), 4)
    return {
        "symbol": quote.symbol,
        "strike": row.strike,
        "delta": delta,
        "in_band": lo <= delta <= hi,
        "bid": quote.bid,
        "ask": quote.ask,
        "mid": quote.mid,
        "open_interest": quote.open_interest,
        "spread_fraction": None if frac is None else round(frac, 4),
    }


def chain_width_for(realised: float | None, dte: int, wing_reach_pct: float = WING_REACH_PCT) -> float:
    """The strike band to fetch for a screen of `dte` days, as a fraction
    of spot either side.

    Reaches CHAIN_SIGMA_REACH standard deviations -- far enough past the
    short strike that the delta band is covered -- plus WING_REACH_PCT for
    the wing bought beyond it. Never below the chain's own default, so a
    very quiet name is not screened on less than it would have had.
    """
    if realised is None or realised <= 0 or dte <= 0:
        return CHAIN_WIDTH_UNKNOWN
    sigma = realised * math.sqrt(dte / 365.0)
    needed = CHAIN_SIGMA_REACH * sigma + wing_reach_pct
    return round(min(max(needed, STRIKE_PCT_RANGE), CHAIN_WIDTH_MAX), 4)


def _reach_fraction(req: "ScreenRequest", spot: float | None) -> float:
    """The wing's reach as a share of spot, whichever way it was named --
    the chain has to be fetched wide enough to hold it."""
    if not spot or spot <= 0:
        return req.wing_reach_pct
    _target, reach = req.wing_width_for(spot)
    return reach / spot


def pick_wing(
    rows: list[StrikeRow],
    kind: str,
    short_strike: float,
    spot: float,
    *,
    target: float | None = None,
    reach: float | None = None,
) -> dict | None:
    """The long leg of a vertical: the listed strike further out of the
    money whose distance from the short is nearest `target` points,
    accepted out to `reach`, quoted on both sides. Left out, both come from
    WING_TARGET_PCT / WING_REACH_PCT of spot as before. None when the chain
    has no wing to buy -- the answer for a five-dollar-strike chain on a
    cheap stock, and the reason a vertical screen is not just a premium
    screen."""
    reach = spot * WING_REACH_PCT if reach is None else reach
    target = spot * WING_TARGET_PCT if target is None else target
    candidates = []
    for row in rows:
        quote = row.call if kind == "call" else row.put
        if quote is None or quote.mid is None:
            continue
        further = row.strike > short_strike if kind == "call" else row.strike < short_strike
        if not further or abs(row.strike - short_strike) > reach:
            continue
        candidates.append((abs(abs(row.strike - short_strike) - target), row, quote))
    if not candidates:
        return None
    _distance, row, quote = min(candidates, key=lambda c: c[0])
    return {
        "symbol": quote.symbol,
        "strike": row.strike,
        "mid": quote.mid,
        "bid": quote.bid,
        "ask": quote.ask,
        "open_interest": quote.open_interest,
        "spread_fraction": spread_fraction(quote.bid, quote.ask),
        "width": round(abs(row.strike - short_strike), 4),
    }


def _half_spread(leg: dict) -> float:
    """Per share, mid to natural on one leg. Zero when one side is not
    quoted: an unknown is not charged as a cost."""
    bid, ask = leg.get("bid"), leg.get("ask")
    if bid is None or ask is None or ask < bid:
        return 0.0
    return round((ask - bid) / 2, 4)


def vertical_of(short: dict | None, wing: dict | None) -> dict | None:
    """(credit, width, credit/width) for a short leg and its wing, or None
    when either is missing a price. The ratio is what says whether the
    premium is worth the width it risks."""
    if short is None or wing is None or short.get("mid") is None or wing.get("mid") is None:
        return None
    width = wing["width"]
    credit = round(short["mid"] - wing["mid"], 4)
    if width <= 0:
        return None
    return {
        "short_strike": short["strike"],
        "long_strike": wing["strike"],
        "width": width,
        "credit": credit,
        # Per share, what taking both legs at the natural costs against
        # their mids -- what the chance of profit has to clear.
        "cross": _half_spread(short) + _half_spread(wing),
        "credit_to_width": round(credit / width, 4),
        "wing_open_interest": wing["open_interest"],
        "wing_spread_fraction": wing["spread_fraction"],
    }


def is_monthly(expiry: date) -> bool:
    """The standard monthly expiry: the third Friday of its month.

    Approximated by the calendar rather than looked up, which is right
    except when the exchange is closed that Friday and the expiry moves to
    the Thursday (Good Friday, most years). Such an expiry is then read as
    a weekly and merely loses its preference -- it is not excluded.
    """
    return expiry.weekday() == 4 and 15 <= expiry.day <= 21


def expected_move_of(chain: Chain, now: datetime | None = None) -> dict | None:
    """What the chain's ATM straddle prices as the move to the expiry's
    16:00 ET close (app.market_data.gamma_exposure.compute_expected_move,
    the chart's EM lines): in dollars, as a share of spot, and the band.
    For a 0DTE it is the rest of today, so the hours left travel with it --
    the same dollars mean something else at 10:00 than at 15:30."""
    from app.market_data.gamma_exposure import expected_move_from_mids

    if not chain.spot or chain.spot <= 0:
        return None
    now = now or datetime.now(ET)
    calls = {r.strike: r.call.mid for r in chain.rows if r.call is not None and r.call.mid}
    puts = {r.strike: r.put.mid for r in chain.rows if r.put is not None and r.put.mid}
    em = expected_move_from_mids(chain.spot, chain.expiry, calls, puts, now)
    if em is None:
        return None
    hours = years_between(now, chain.expiry) * 365 * 24
    return {
        "move": em.move,
        "pct": round(em.move / chain.spot, 5),
        "one_sigma": em.one_sigma,
        "low": em.low,
        "high": em.high,
        "strike": em.strike,
        "hours_left": round(max(hours, 0.0), 2),
    }


def _years_left(expiry: date) -> float:
    """Time to the expiry's 16:00 close, counted in minutes: a same-day
    (0DTE) expiry has hours left, where whole days would make it zero."""
    return years_between(datetime.now(ET), expiry)


def pick_expiry(
    expiries: list[date], today: date, dte_min: int, dte_max: int, *, prefer_monthly: bool = True
) -> date | None:
    """The listed expiry inside the window, nearest its middle -- the one a
    screen means by "30 to 60 days".

    Monthlies first, where the window holds one: they are the primary
    series, where open interest accumulates and the quotes are tightest,
    and a screen that silently lands on the weekly two days earlier is
    reading a thinner market for no reason the reader asked for.

    What this is *not* based on, because it was checked and did not hold:
    the idea that a weekly's strike ladder is shorter. TLT's 13 November
    weekly came back with 24 strikes from 72 to 83.5 on the afternoon of
    2026-10-01 and with 35 from 65 to 92 the next morning -- same symbol,
    same expiry, and on that second reading the weekly listed *more* than
    the monthly beside it (29). Whatever moved there was Alpaca's contract
    listing, not the difference between a weekly and a monthly, and the
    preference does not rest on it.
    """
    target = (dte_min + dte_max) / 2
    inside = [e for e in expiries if dte_min <= (e - today).days <= dte_max]
    if not inside:
        return None
    monthlies = [e for e in inside if is_monthly(e)]
    candidates = monthlies if (prefer_monthly and monthlies) else inside
    return min(candidates, key=lambda e: abs((e - today).days - target))


def _criteria(row: Row, req: ScreenRequest, today: date) -> list[Criterion]:
    """The screen, read off a priced row. Each criterion answers with a
    number and a verdict, or None when the number is not knowable."""
    out: list[Criterion] = []
    out.append(
        Criterion(
            "open_interest",
            "Open interest",
            None if row.open_interest is None else float(row.open_interest),
            None if row.open_interest is None else row.open_interest >= req.min_open_interest,
            "not reported for this expiry right now"
            if row.open_interest is None
            else f"{row.open_interest:,} across this expiry's fetched strikes, wanted {req.min_open_interest:,}+",
        )
    )

    if req.min_option_volume > 0 or row.option_volume is not None:
        traded = row.option_volume
        out.append(
            Criterion(
                "option_volume",
                "Contracts traded",
                None if traded is None else float(traded),
                # Reported but not judged at a threshold of zero: a column
                # that passes for everything would only inflate the score.
                None if traded is None or req.min_option_volume <= 0 else traded >= req.min_option_volume,
                "no day bars for this expiry"
                if traded is None
                else f"{traded:,} traded today across this expiry"
                + (
                    f" against {row.open_interest:,} open ({row.volume_oi_ratio:.2f}x)"
                    if row.volume_oi_ratio is not None and row.open_interest is not None
                    else ""
                )
                + (f", wanted {req.min_option_volume:,}+" if req.min_option_volume > 0 else " -- not judged"),
            )
        )

    traded = sides_for(req.strategy, req.side)
    fracs = [
        leg["spread_fraction"]
        for leg in (row.short_put if "put" in traded else None, row.short_call if "call" in traded else None)
        if leg is not None and leg["spread_fraction"] is not None
    ]
    widest = max(fracs) if fracs else None
    out.append(
        Criterion(
            "spread",
            "Quote width",
            None if widest is None else round(widest, 4),
            None if widest is None else widest <= req.max_spread_fraction,
            "no two-sided quote at the short strikes"
            if widest is None
            else f"{widest:.1%} of mid at the wider short leg, wanted under {req.max_spread_fraction:.0%}",
        )
    )

    out.append(
        Criterion(
            "dte",
            "Days to expiry",
            None if row.dte is None else float(row.dte),
            row.dte is not None,
            f"{row.dte} days ({row.expiry})" if row.dte is not None else f"no expiry listed {req.dte_min}-{req.dte_max} days out",
        )
    )

    if req.policy != "ignore":
        out.append(_earnings_criterion(row, req, today))

    for leg, label in ((row.short_put, "Short put delta"), (row.short_call, "Short call delta")):
        key = "short_put_delta" if "put" in label.lower() else "short_call_delta"
        if ("put" if "put" in key else "call") not in traded:
            continue
        out.append(
            Criterion(
                key,
                label,
                None if leg is None else leg["delta"],
                None if leg is None else bool(leg["in_band"]),
                "no quoted delta on that side"
                if leg is None
                else f"{leg['delta']:.2f} at {leg['strike']:g}, wanted {req.short_delta_min:.2f}-{req.short_delta_max:.2f}",
            )
        )

    if req.strategy in SPREAD_STRATEGIES:
        # An iron condor needs both wings; a vertical the one on its side.
        pairs = [row.put_spread if side == "put" else row.call_spread for side in traded]
        found = [p for p in pairs if p is not None]
        out.append(
            Criterion(
                "wing",
                "Wing to buy",
                None if not found else float(min(p["width"] for p in found)),
                len(found) == len(pairs),
                "no listed strike further out within "
                f"{_reach_fraction(req, row.spot):.0%} of spot -- nothing to cap the risk with"
                if len(found) < len(pairs)
                else " and ".join(f"{p['long_strike']:g} against {p['short_strike']:g} ({p['width']:g} wide)" for p in found),
            )
        )
        if req.strategy == "debit_spread":
            # A debit vertical pays the credit rather than taking it, so
            # what matters is that the same pair is quoted at all.
            pass
        else:
            ratios = [p["credit_to_width"] for p in found]
            worst = min(ratios) if ratios else None
            out.append(
                Criterion(
                    "credit_to_width",
                    "Credit vs width",
                    None if worst is None else round(worst, 4),
                    None if worst is None else worst >= MIN_CREDIT_TO_WIDTH,
                    "no priced pair to measure"
                    if worst is None
                    else f"{worst:.0%} of the width comes back as credit, wanted {MIN_CREDIT_TO_WIDTH:.0%}+",
                )
            )

    if req.strategy == "calendar":
        out.append(
            Criterion(
                "term_structure",
                "Front over back",
                row.term_ratio,
                None if row.term_ratio is None else row.term_ratio >= MIN_TERM_RATIO,
                "no second expiry to compare"
                if row.term_ratio is None
                else f"front IV {row.atm_iv:.0%} against {row.back_expiry} at {row.back_iv:.0%} = {row.term_ratio:.2f}x, "
                f"wanted {MIN_TERM_RATIO:.2f}+",
            )
        )

    if row.outcome is not None and row.outcome.get("max_loss") is not None:
        at_risk = abs(row.outcome["max_loss"])
        limit = MAX_RISK_PCT if req.max_risk_pct is None else req.max_risk_pct
        share = at_risk / row.equity if row.equity else None
        if limit > 0:
            out.append(
                Criterion(
                    "position_risk",
                    "Risk vs account",
                    None if share is None else round(share, 4),
                    None if share is None else share <= limit / 100,
                    f"{at_risk:,.0f} at risk per structure"
                    + (
                        f", {share:.1%} of the account's {row.equity:,.0f} equity (wanted under {limit:.0f} %)"
                        if share is not None
                        else " -- no account to measure it against"
                    ),
                )
            )

    if row.outcome is not None:
        ev = row.outcome["expected_value"]
        out.append(
            Criterion(
                "expected_value",
                "Expected value",
                ev,
                ev > 0,
                f"{ev:+,.0f} per structure: {row.outcome['win_probability']:.0%} of the distribution wins up to "
                f"{row.outcome['max_profit']:,.0f}, the rest loses down to {row.outcome['max_loss']:,.0f}",
            )
        )

    ratio = row.iv_rv_ratio
    if row.dte == 0:
        # Same-day expiry: the ratio is read on the 20-90 day IV (see
        # ref_iv) against 20 sessions of realised vol -- the weeks ahead,
        # not today. Reported, not judged, like the IV rank below.
        passed = None
        want = "not judged on a same-day expiry (read on the 30-60 day IV, not today's)"
    elif req.bias == "buy_premium":
        passed = None if ratio is None else ratio <= CHEAP_IV_RATIO
        want = f"wanted at or under {CHEAP_IV_RATIO:.2f} (implied cheap against realised)"
    elif req.bias == "sell_premium":
        passed = None if ratio is None else ratio >= RICH_IV_RATIO
        want = f"wanted {RICH_IV_RATIO:.2f}+ (implied rich against realised)"
    else:
        passed = ratio is not None
        want = "reported, not judged"
    out.append(
        Criterion(
            "iv_vs_rv",
            "IV vs realised",
            ratio,
            passed,
            "no implied or realised volatility to compare"
            if ratio is None
            else (
                f"IV {row.ref_iv:.0%} on {row.ref_expiry} ({row.ref_dte} d; the {row.dte}-day chain is outside the band IV is judged on)"
                if row.ref_iv is not None
                else f"IV {row.atm_iv:.0%}"
            )
            + f" against RV {row.realised_vol:.0%} = {ratio:.2f}x; {want}",
        )
    )

    rank = row.iv_rank
    if row.dte == 0:
        # A same-day expiry: IV rank places the 30-day IV in its year, the
        # regime of the next weeks -- a 0DTE structure lives hours, priced
        # off today's IV and today's calendar (a CPI print, a 14:00 FOMC),
        # and its delta-picked strikes already sit further out on a jumpy
        # day. Reported, not judged; the 0DTE backtest found the IV at entry
        # separated nothing either.
        passed = None
        want = "not judged on a same-day expiry (it measures the 30-day regime, not today)"
    elif req.bias in ("buy_premium", "long_vega"):
        passed = None if rank is None else rank <= CHEAP_IV_RANK
        want = f"wanted at or under {CHEAP_IV_RANK:.0f} % (implied cheap against its own year)"
    elif req.bias == "sell_premium":
        passed = None if rank is None else rank >= RICH_IV_RANK
        want = f"wanted {RICH_IV_RANK:.0f} %+ (implied rich against its own year)"
    else:
        passed = None
        want = "reported, not judged"
    out.append(
        Criterion(
            "iv_rank",
            "IV rank",
            rank,
            passed,
            f"no rank yet: {row.iv_rank_samples} sessions recorded, 20 needed"
            if rank is None
            else f"today's IV at {rank:.0f} % of its 52-week range ({row.iv_rank_samples} sessions); {want}",
        )
    )
    return out


def earnings_position(row: Row, today: date) -> float | None:
    """Where the next report falls in the position's life, 0 to 1. None
    when there is no report inside the expiry, or nothing to measure
    against -- a report *after* the expiry is not in the position at all."""
    if row.earnings_date is None or row.expiry is None or row.dte is None or row.dte <= 0:
        return None
    if row.earnings_date > row.expiry:
        return None
    days_in = (row.earnings_date - today).days
    return max(0.0, min(1.0, days_in / row.dte))


def _earnings_criterion(row: Row, req: ScreenRequest, today: date) -> Criterion:
    """Avoid: any report inside the expiry fails. Early: one in the first
    EARLY_EARNINGS_FRACTION of the position's life passes -- the crush
    arrives while the strikes are still far away and weeks of decay
    follow -- and one in the rest fails."""
    where = earnings_position(row, today)
    label = "Earnings clear" if req.policy == "avoid" else "Earnings early or clear"
    if row.earnings_date is None:
        return Criterion("earnings", label, None, None, "no report date known")
    if where is None:
        return Criterion("earnings", label, None, True, f"next report {row.earnings_date}, after this expiry")
    share = f"{where:.0%} into the position ({row.earnings_date}, {row.dte} days to expiry)"
    if req.policy == "avoid":
        return Criterion("earnings", label, round(where, 4), False, f"reports {share}")
    early = where <= EARLY_EARNINGS_FRACTION
    return Criterion(
        "earnings",
        label,
        round(where, 4),
        early,
        f"reports {share} -- the crush lands early and the position has time to recover"
        if early
        else f"reports {share} -- late, where a gap meets high gamma and no time",
    )


def rank_rows(rows: list[Row], bias: Bias) -> list[Row]:
    """Most criteria passed first; ties broken by the IV/RV ratio in the
    direction the bias asks for, then by open interest. A row that could
    not be priced sorts last however few criteria it failed."""

    def key(row: Row):
        ratio = row.iv_rv_ratio
        if ratio is None:
            vol_key = 0.0
        else:
            vol_key = ratio if bias == "sell_premium" else (-ratio if bias == "buy_premium" else 0.0)
        # Open interest only breaks ties, and it is None where the
        # expiry reported none -- which sorts with the unknowns, not
        # ahead of a chain that reported a real zero.
        return (-(row.expiry is not None), -row.passed, -vol_key, -(row.open_interest or 0))

    return sorted(rows, key=key)


def _comparable(dte: int | None) -> bool:
    from app.options.iv_history_store import COMPARABLE_DTE

    return dte is not None and COMPARABLE_DTE[0] <= dte <= COMPARABLE_DTE[1]


async def _judged_iv(service, symbol: str, row: Row, listed: list[date], today: date) -> float | None:
    """The IV that "is premium rich" is judged on. The screened chain's own
    when its expiry is in the comparable band; otherwise the 30-60 day
    expiry the IV recorder keeps the history on, because a chain a few days
    from expiry prices the next sessions rather than the stock (QQQ's 0-DTE
    read 12 % against 15 % realised while its 49-day stood at 20 %). One
    more chain fetch a symbol, and only for a screen set to such a window.
    Falls back to the screened chain when no reference can be had."""
    if row.atm_iv is None or _comparable(row.dte):
        return row.atm_iv
    from app.options.iv_recorder import DTE_RANGE as REFERENCE_DTE

    ref = pick_expiry(listed, today, *REFERENCE_DTE)
    if ref is None or ref == row.expiry:
        return row.atm_iv
    try:
        ref_chain = await service.chain(symbol, ref)
    except Exception:
        logger.debug("Screener: no reference chain for %s %s", symbol, ref, exc_info=True)
        return row.atm_iv
    iv = atm_iv_of(ref_chain.rows, ref_chain.spot)
    if not iv:
        return row.atm_iv
    row.ref_expiry, row.ref_dte, row.ref_iv = ref, (ref - today).days, iv
    return iv


async def _priced(
    service,
    symbol: str,
    req: ScreenRequest,
    today: date,
    closes: list[float],
    earnings_calendar,
    iv_store,
    equity: float | None = None,
) -> Row:
    """One symbol's row: its expiry in the window, that chain's numbers, and
    the criteria read off them. Never raises -- a symbol that cannot be
    priced comes back as a row with a note, because a screen of sixty names
    should not fail on one of them."""
    row = Row(symbol=symbol, equity=equity)
    try:
        # The picker's strip stops at CHAIN_DAYS_AHEAD (60 days), so a
        # window that reaches past it -- or a calendar, whose back leg
        # always does -- has to ask for the full board of listed expiries
        # instead. Without this a screen for 90-day structures answered
        # "no listed expiry" for every symbol, which reads as a market
        # that lists none.
        needs_board = req.strategy == "calendar" or req.dte_max > CHAIN_DAYS_AHEAD
        strip = await service.expiries(symbol, board=needs_board) if needs_board else await service.expiries(symbol)
    except Exception as exc:
        row.note = f"no expiries: {exc}"
        return row
    row.spot = strip.get("spot")
    listed = [date.fromisoformat(e["expiry"]) for e in strip.get("expiries", [])]
    # Under "avoid" the report decides the expiry: the window's expiries that
    # end before it are the only candidates, and a symbol with none is not a
    # row at all. Looked up first for that reason (once; reused below).
    report_known = False
    if req.policy == "avoid" and earnings_calendar is not None:
        try:
            earnings = await earnings_calendar.next_earnings(symbol)
            row.earnings_date = earnings.report_date if earnings is not None else None
        except Exception:
            logger.debug("Earnings lookup failed for %s", symbol, exc_info=True)
        report_known = True
        if row.earnings_date is not None and row.earnings_date >= today:
            in_window = [e for e in listed if req.dte_min <= (e - today).days <= req.dte_max]
            before = [e for e in listed if e < row.earnings_date]
            if in_window and not any(e < row.earnings_date for e in in_window):
                row.excluded_by_earnings = True
                row.note = f"every expiry {req.dte_min}-{req.dte_max} days out holds the report on {row.earnings_date}"
                return row
            listed = before + [e for e in listed if e >= row.earnings_date and (e - today).days > req.dte_max]
    expiry = pick_expiry(listed, today, req.dte_min, req.dte_max, prefer_monthly=req.prefer_monthly)
    if expiry is None:
        row.note = f"no listed expiry {req.dte_min}-{req.dte_max} days out"
        row.criteria = _criteria(row, req, today)
        return row
    row.expiry, row.dte = expiry, (expiry - today).days

    # Sized before the fetch from the closes already in hand: see
    # chain_width_for for the band the default could not reach.
    row.realised_vol = realised_vol(closes)
    from app.options.iv_context import forecast_vol

    forecast = forecast_vol(closes, row.dte)
    row.forecast_vol = forecast.forecast if forecast is not None else None
    try:
        width = chain_width_for(row.realised_vol, row.dte, _reach_fraction(req, row.spot))
        chain: Chain = await service.chain(symbol, expiry, width)
    except Exception as exc:
        row.note = f"no chain: {exc}"
        row.criteria = _criteria(row, req, today)
        return row

    row.spot = chain.spot or row.spot
    # None, not zero, when the whole expiry reports nothing: Alpaca's
    # contracts endpoint leaves open interest unset for stretches of the
    # session (seen 2026-10-01 at 09:45 ET -- every one of NVDA's 18
    # quotes read 0), and a chain where literally nothing is open does not
    # exist for a name like that. Reading it as zero failed every row on a
    # number nobody had, which is a different claim from "too few".
    total_oi = sum(
        q.open_interest for r in chain.rows for q in (r.call, r.put) if q is not None and q.open_interest
    )
    row.open_interest = total_oi if total_oi > 0 else None
    volumes = [q.volume for r in chain.rows for q in (r.call, r.put) if q is not None and q.volume is not None]
    row.option_volume = sum(volumes) if volumes else None
    row.atm_iv = atm_iv_of(chain.rows, chain.spot)
    row.expected_move = expected_move_of(chain)
    judged = await _judged_iv(service, symbol, row, listed, today)
    if judged and row.realised_vol:
        row.iv_rv_ratio = judged / row.realised_vol
    # The same reading in the stock's volatility cone: reported, not judged
    # (implied normally sits high in it -- see iv_context's cone notes).
    cone = cone_reading(judged, closes, row.ref_dte if row.ref_iv is not None else row.dte)
    if cone is not None:
        row.cone_pct, row.cone_window = round(cone.percentile, 1), cone.window
    band = (req.short_delta_min, req.short_delta_max)
    parts = structure_on(chain, req, band, expiry)
    row.short_put, row.short_call = parts["short_put"], parts["short_call"]
    row.put_spread, row.call_spread = parts["put_spread"], parts["call_spread"]
    # The chain's smile, fitted once for the row: every chance below is
    # read under it (app.options.distribution).
    years_left = _years_left(row.expiry) if row.expiry else 0.0
    dist = (
        Distribution.from_chain(chain.rows, chain.spot, row.atm_iv, years_left) if row.atm_iv and years_left > 0 else None
    )
    row.outcome = _outcome_for(row, req, chain, dist)
    row.excluded_no_credit = no_credit(row.outcome, req.strategy)
    if req.strategy in SPREAD_STRATEGIES and row.expiry:
        bought = req.strategy == "debit_spread"
        row.put_outcome = _side_outcome(row.put_spread, "put", chain, row.expiry, dist, bought=bought)
        row.call_outcome = _side_outcome(row.call_spread, "call", chain, row.expiry, dist, bought=bought)
    elif req.strategy in ("cash_secured_put", "covered_call") and row.expiry:
        row.put_outcome = _single_outcome(row.short_put, "put", chain, row.expiry, dist)
        row.call_outcome = _single_outcome(row.short_call, "call", chain, row.expiry, dist)
    # The same structure at other deltas, and on a second expiry if asked:
    # what Barchart lists as separate rows, kept under the symbol here.
    if req.candidates and row.outcome is not None and (req.strategy in SPREAD_STRATEGIES or req.strategy in ("cash_secured_put", "covered_call")):
        seen = {parts_key(expiry, parts)}
        row.candidates = candidates_on(chain, req, expiry, row.atm_iv, dist, seen)
        if req.candidate_expiries > 1:
            others = [e for e in listed if e != expiry]
            second = pick_expiry(others, today, req.dte_min, req.dte_max, prefer_monthly=req.prefer_monthly)
            if second is not None:
                try:
                    other_chain = await service.chain(symbol, second, width)
                except Exception:
                    logger.debug("Screener: no second chain for %s %s", symbol, second, exc_info=True)
                else:
                    other_iv = atm_iv_of(other_chain.rows, other_chain.spot)
                    other_years = _years_left(second)
                    other_dist = (
                        Distribution.from_chain(other_chain.rows, other_chain.spot, other_iv, other_years)
                        if other_iv and other_years > 0
                        else None
                    )
                    row.candidates += candidates_on(other_chain, req, second, other_iv, other_dist, seen)
    if req.strategy == "calendar":
        # The slope needs a second expiry, so this is the one strategy that
        # costs two chain fetches a symbol. Roughly twice the front's DTE,
        # which is where a calendar's back leg usually sits.
        back = pick_expiry(listed, today, req.dte_min * 2, req.dte_max * 3, prefer_monthly=req.prefer_monthly)
        if back is not None and back != expiry:
            try:
                back_chain = await service.chain(symbol, back)
            except Exception:
                logger.debug("Screener: no back chain for %s %s", symbol, back, exc_info=True)
            else:
                row.back_expiry = back
                row.back_iv = atm_iv_of(back_chain.rows, back_chain.spot)
                if row.atm_iv and row.back_iv:
                    row.term_ratio = row.atm_iv / row.back_iv

    # Only a reading from the band the history is kept on is placed in it:
    # with no reference expiry to be had, a 7-DTE chain gets no rank.
    if iv_store is not None and judged and (row.ref_iv is not None or _comparable(row.dte)):
        try:
            rank, samples = await iv_store.rank(symbol, judged)
            row.iv_rank = None if rank is None else round(rank.percent, 1)
            row.iv_rank_samples = samples
        except Exception:
            logger.debug("IV rank lookup failed for %s", symbol, exc_info=True)
    if earnings_calendar is not None and not report_known:
        try:
            earnings = await earnings_calendar.next_earnings(symbol)
            row.earnings_date = earnings.report_date if earnings is not None else None
        except Exception:
            logger.debug("Earnings lookup failed for %s", symbol, exc_info=True)

    row.criteria = _criteria(row, req, today)
    return row


@dataclass
class Preselection:
    """Stage one's answer: who gets a chain, and what the rest fell on."""

    symbols: list[str]
    considered: int
    reasons: dict[str, int] = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {
            "considered": self.considered,
            "selected": len(self.symbols),
            "dropped": dict(sorted(self.reasons.items())),
        }


def preselect(universe: dict, req: ScreenRequest) -> Preselection:
    """Which of the universe's symbols are worth a chain fetch.

    Pure and free: every number here (last price, 20-day dollar volume) is
    already on the universe entry the scanner keeps, so narrowing several
    thousand names to a few dozen costs no call at all. Stage two, which
    does cost three calls a symbol, then only runs on what survives.

    The ranking is by dollar volume, which is not an opinion about the
    trade -- it is the only proxy for chain quality available before the
    chain is fetched. Whether the premium is rich, the quotes tight or the
    expiry clear of earnings is stage two's business, and it says so.
    """
    reasons: dict[str, int] = {}

    def drop(reason: str) -> None:
        reasons[reason] = reasons.get(reason, 0) + 1

    kept: list[tuple[float, str]] = []
    for symbol, entry in (universe or {}).items():
        price = float(getattr(entry, "prev_close", 0.0) or 0.0)
        dollar_vol = float(getattr(entry, "avg_dollar_vol_20d", 0.0) or 0.0)
        if price <= 0:
            drop("no_price")
            continue
        if price < req.min_price:
            drop("under_min_price")
            continue
        if price > req.max_price:
            drop("over_max_price")
            continue
        if dollar_vol < req.min_dollar_volume:
            drop("thin_dollar_volume")
            continue
        kept.append((dollar_vol, symbol.upper()))
    kept.sort(reverse=True)
    selected = [symbol for _vol, symbol in kept[: req.limit]]
    if len(kept) > req.limit:
        reasons["past_limit"] = len(kept) - req.limit
    return Preselection(symbols=selected, considered=len(universe or {}), reasons=reasons)


# The strategies that are written for a credit: one without a credit at the
# natural is not a trade.
CREDIT_STRATEGIES = frozenset({"cash_secured_put", "covered_call", "credit_spread", "iron_condor"})


def no_credit(outcome: dict | None, strategy: str) -> bool:
    """Whether a written structure takes nothing in at the natural."""
    if strategy not in CREDIT_STRATEGIES or not outcome:
        return False
    natural = outcome.get("credit_natural")
    return natural is not None and natural <= 0


# The short deltas every row is also tried at: about 1.3, 1.0 and 0.7
# standard deviations out -- far, textbook, near.
CANDIDATE_DELTAS = (0.10, 0.16, 0.25)


def structure_on(chain: Chain, req: ScreenRequest, band: tuple[float, float], expiry: date) -> dict:
    """The legs this screen writes on `chain` with short deltas in `band`:
    {short_put, short_call, put_spread, call_spread}, each None where the
    strategy does not trade that side or the chain cannot place it."""
    traded = sides_for(req.strategy, req.side)
    parts: dict = {"short_put": None, "short_call": None, "put_spread": None, "call_spread": None}
    for kind in traded:
        leg = pick_short(chain.rows, kind, band)
        parts[f"short_{kind}"] = leg
        if leg is not None and req.strategy in SPREAD_STRATEGIES:
            target, reach = req.wing_width_for(chain.spot, _years_left(expiry))
            wing = pick_wing(chain.rows, kind, leg["strike"], chain.spot, target=target, reach=reach)
            parts[f"{kind}_spread"] = vertical_of(leg, wing)
    return parts


def breakevens_of(legs: list[dict], net: float) -> list[float]:
    """Where the payoff at expiry crosses zero, for legs (kind, strike,
    side) bought (+) or sold (-) at `net` per share. The payoff is linear
    between strikes, so a sign change between two breakpoints is solved
    exactly by interpolation."""
    from app.options.payoff import intrinsic

    def pnl(price: float) -> float:
        value = sum((1 if leg["side"] == "buy" else -1) * intrinsic(leg["kind"], price, leg["strike"]) for leg in legs)
        return value - net

    strikes = sorted({leg["strike"] for leg in legs})
    points = [max(0.0, strikes[0] * 0.01)] + strikes + [strikes[-1] * 3]
    out: list[float] = []
    for a, b in zip(points, points[1:]):
        pa, pb = pnl(a), pnl(b)
        if pa == 0:
            out.append(round(a, 2))
        elif pa * pb < 0:
            out.append(round(a + (b - a) * pa / (pa - pb), 2))
    return sorted(set(out))


def value_structure(
    parts: dict, req: ScreenRequest, chain: Chain, expiry: date, atm_iv: float | None, dist=None
) -> dict | None:
    """The structure `parts` describes, valued: the expectation and chances
    of structure_outcome, priced at the mid or the natural (req.price_at),
    plus its breakeven volatility and how far its nearest breakeven sits
    from the price -- in percent and in standard deviations to expiry."""
    legs: list[dict] = []
    credit = 0.0
    cross = 0.0
    if req.strategy in ("cash_secured_put", "covered_call"):
        leg = parts["short_put"] if req.strategy == "cash_secured_put" else parts["short_call"]
        if leg is None or leg.get("mid") is None:
            return None
        kind = "put" if req.strategy == "cash_secured_put" else "call"
        legs = [{"kind": kind, "strike": leg["strike"], "side": "sell", "iv": _leg_iv(chain, kind, leg["strike"])}]
        credit = leg["mid"]
        cross = _half_spread(leg)
    elif req.strategy in SPREAD_STRATEGIES:
        kinds = sides_for(req.strategy, req.side)
        pairs = [parts["put_spread"] if kind == "put" else parts["call_spread"] for kind in kinds]
        if any(p is None for p in pairs):
            return None
        for pair, kind in zip(pairs, kinds):
            legs.append({"kind": kind, "strike": pair["short_strike"], "side": "sell", "iv": _leg_iv(chain, kind, pair["short_strike"])})
            legs.append({"kind": kind, "strike": pair["long_strike"], "side": "buy", "iv": _leg_iv(chain, kind, pair["long_strike"])})
            credit += pair["credit"]
            cross += pair.get("cross", 0.0)
        if req.strategy == "debit_spread":
            # Bought, not written: the leg at the delta band is the long one
            # and the wing beyond it is sold. Flipping the price alone valued
            # a credit spread someone had paid for -- the payoff upside down.
            for leg in legs:
                leg["side"] = "buy" if leg["side"] == "sell" else "sell"
            credit = -abs(credit)
    else:
        # A long option or a calendar: the screen judged the chain, not a
        # structure, so there is nothing here to value.
        return None
    if not expiry:
        return None
    years = _years_left(expiry)
    mid_credit, mid_cross = credit, cross
    # At the natural every leg fills at its bid or ask: the credit shrinks
    # (a debit grows) by the cross, and nothing is left to charge the
    # chance for -- the same win, read off a worse price.
    if req.price_at == "natural":
        credit -= cross
        cross = 0.0
    outcome = structure_outcome(legs, credit, chain.spot, atm_iv, years, expiry, cross=cross, dist=dist)
    if outcome is None:
        return None
    outcome["price_at"] = req.price_at
    outcome["credit"] = round(mid_credit, 4)
    outcome["credit_natural"] = round(mid_credit - mid_cross, 4)
    # The volatility the price implies, against which the forecast is the
    # margin for error (app.options.position_risk).
    from app.options.position_risk import RiskLeg, breakeven_vol

    risk_legs = [RiskLeg(leg["kind"], leg["strike"], expiry, -1 if leg["side"] == "sell" else 1, leg["iv"]) for leg in legs]
    be = breakeven_vol(risk_legs, chain.spot, datetime.now(timezone.utc), -credit, atm_iv) if atm_iv else None
    outcome["breakeven_vol"] = round(be, 4) if be is not None else None
    # How far the price may move before the structure stops paying.
    bes = breakevens_of(legs, -credit)
    outcome["breakevens"] = bes
    if bes and chain.spot:
        nearest = min(bes, key=lambda b: abs(b - chain.spot))
        outcome["to_breakeven_pct"] = round(nearest / chain.spot - 1, 4)
        sigma = atm_iv * math.sqrt(years) if atm_iv and years > 0 else None
        outcome["to_breakeven_sigma"] = round(math.log(nearest / chain.spot) / sigma, 2) if sigma else None
    else:
        outcome["to_breakeven_pct"] = None
        outcome["to_breakeven_sigma"] = None
    return outcome


def _outcome_for(row: Row, req: ScreenRequest, chain: Chain, dist=None) -> dict | None:
    """The structure this screen would write, valued. Built from the legs
    the row already picked, so the numbers belong to the strikes shown and
    not to some other version of the trade."""
    parts = {
        "short_put": row.short_put,
        "short_call": row.short_call,
        "put_spread": row.put_spread,
        "call_spread": row.call_spread,
    }
    return value_structure(parts, req, chain, row.expiry, row.atm_iv, dist) if row.expiry else None


def parts_key(expiry: date, parts: dict) -> tuple:
    """What makes two structures the same: the expiry and every strike."""
    legs = []
    for name, part in sorted(parts.items()):
        if part is None:
            continue
        legs.append((name, part.get("short_strike", part.get("strike")), part.get("long_strike")))
    return (expiry, tuple(legs))


def candidates_on(
    chain: Chain, req: ScreenRequest, expiry: date, atm_iv: float | None, dist, seen: set
) -> list[dict]:
    """The row's structure at each of CANDIDATE_DELTAS on this chain, valued
    the same way; a set of strikes already listed (`seen`) is skipped."""
    out: list[dict] = []
    for target in CANDIDATE_DELTAS:
        parts = structure_on(chain, req, (target, target), expiry)
        key = parts_key(expiry, parts)
        if key in seen:
            continue
        outcome = value_structure(parts, req, chain, expiry, atm_iv, dist)
        if outcome is None or no_credit(outcome, req.strategy):
            continue
        seen.add(key)
        out.append(
            {
                "expiry": expiry.isoformat(),
                "dte": (expiry - datetime.now(timezone.utc).date()).days,
                "delta_target": target,
                **parts,
                "outcome": outcome,
            }
        )
    return out


def _side_outcome(
    vertical: dict | None, kind: str, chain: Chain, expiry: date, dist=None, *, bought: bool = False
) -> dict | None:
    """One vertical valued under the volatility its own strikes trade at.

    Not half of `_outcome_for`. That one builds a single terminal
    distribution for the whole structure, which is what an expectation
    needs -- the price cannot be distributed one way for the puts and
    another for the calls. This asks a narrower question: given what this
    corner of the smile implies, is this vertical priced above or below
    what it is worth there?

    It is worth asking because the answer is lopsided and the combined
    number hides it. Measured on IWM's 20 November condor (2026-10-02),
    with the structure the screen itself picked: the put spread came to
    -39 and the call spread to +8. The reason is inside the quotes -- the
    258 put sold at 27.41 % against the 250 wing bought at 29.08 %, so the
    wing costs 1.67 points of volatility more than the short earns, while
    the call side gives up 0.40. A premium seller writing both sides is
    carrying one that pays and one that does not.
    """
    if vertical is None:
        return None
    short_iv = _leg_iv(chain, kind, vertical["short_strike"])
    if short_iv is None:
        return None
    legs = [
        {"kind": kind, "strike": vertical["short_strike"], "side": "sell", "iv": short_iv},
        {"kind": kind, "strike": vertical["long_strike"], "side": "buy", "iv": _leg_iv(chain, kind, vertical["long_strike"])},
    ]
    credit = vertical["credit"]
    if bought:
        # A debit vertical: the leg at the delta band is bought, the wing
        # sold -- the same flip as in value_structure.
        for leg in legs:
            leg["side"] = "buy" if leg["side"] == "sell" else "sell"
        credit = -abs(credit)
    years = _years_left(expiry)
    # The expected value under this corner's own IV, as above; the chance
    # under the whole smile, like every other chance in the app.
    return structure_outcome(
        legs, credit, chain.spot, short_iv, years, expiry, cross=vertical.get("cross", 0.0), dist=dist
    )


def _single_outcome(leg: dict | None, kind: str, chain: Chain, expiry: date, dist=None) -> dict | None:
    """A lone short leg (cash-secured put, covered call) valued under its own
    strike's IV rather than the at-the-money one -- what the put skew does
    to a put written below the money, as _side_outcome shows for a
    vertical."""
    if leg is None or leg.get("mid") is None:
        return None
    iv = _leg_iv(chain, kind, leg["strike"])
    if not iv:
        return None
    legs = [{"kind": kind, "strike": leg["strike"], "side": "sell", "iv": iv}]
    return structure_outcome(
        legs, leg["mid"], chain.spot, iv, _years_left(expiry), expiry, cross=_half_spread(leg), dist=dist
    )


def _leg_iv(chain: Chain, kind: str, strike: float) -> float | None:
    for r in chain.rows:
        if abs(r.strike - strike) < 1e-6:
            quote = r.call if kind == "call" else r.put
            return quote.iv if quote else None
    return None


async def screen_underlyings(
    service,
    clients,
    req: ScreenRequest,
    *,
    today: date | None = None,
    earnings_calendar=None,
    iv_store=None,
    universe: dict | None = None,
    progress=None,
) -> dict:
    """The screen: one row per symbol, ranked, with what every criterion
    found. One chain fetch per symbol (cached five minutes like every other
    chain in the app) and one batched bars call for all of them.

    `progress`, when given, is called as progress(phase, done, total) --
    "bars" once, then "chains" as each symbol is priced -- for the tab's
    progress bar (app.options.screen_progress)."""

    def report(phase: str, done: int, total: int) -> None:
        if progress is not None:
            try:
                progress(phase, done, total)
            except Exception:
                logger.debug("Screener: progress callback failed", exc_info=True)
    from app.market_data.bars import get_daily_bars_multi

    pre: Preselection | None = None
    if req.symbols:
        symbols = list(dict.fromkeys(s.upper() for s in req.symbols))
    else:
        pre = preselect(universe or {}, req)
        symbols = pre.symbols
    if not symbols:
        raise OrderRejected(
            "Nothing to screen: no symbols given, and none in the universe passed the price and volume floors",
            field="symbols",
        )
    today = today or datetime.now(timezone.utc).date()
    report("bars", 0, len(symbols))

    # The account the rows are sized against. Best-effort: a screen is
    # still worth reading without one, it just cannot say "that is a
    # quarter of your equity".
    equity: float | None = None
    try:
        account = await service.account()
        equity = _number_or_none(account.get("equity"))
    except Exception:
        logger.debug("Screener: no account to size against", exc_info=True)

    closes: dict[str, list[float]] = {}
    try:
        # Calendar days. A year and a month: the 20-session realised vol
        # needs a few weeks, the volatility cone (iv_context.cone_reading) a
        # year of spells -- one batched call either way.
        bars = await get_daily_bars_multi(clients, symbols, lookback_days=CONE_BARS_LOOKBACK_DAYS)
        closes = {sym.upper(): [float(b.close) for b in rows] for sym, rows in bars.items()}
    except Exception:
        logger.warning("Screener: daily bars failed, realised vol unavailable", exc_info=True)

    priced_count = 0
    report("chains", 0, len(symbols))

    async def priced(symbol: str):
        nonlocal priced_count
        try:
            return await _priced(service, symbol, req, today, closes.get(symbol, []), earnings_calendar, iv_store, equity)
        finally:
            priced_count += 1
            report("chains", priced_count, len(symbols))

    rows = await asyncio.gather(*(priced(symbol) for symbol in symbols))
    excluded = [r for r in rows if r.excluded_by_earnings]
    no_credit_rows = [r for r in rows if r.excluded_no_credit and not r.excluded_by_earnings]
    ranked = rank_rows([r for r in rows if not r.excluded_by_earnings and not r.excluded_no_credit], req.bias)
    return {
        "as_of": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "strategy": req.strategy,
        # The sides this screen picked and judged; for a vertical, which one.
        "side": req.side,
        "sides": list(sides_for(req.strategy, req.side)),
        "structure": VERTICAL_NAMES.get((req.strategy, req.side)),
        "price_at": req.price_at,
        "bias": req.bias,
        # Stage one, when it ran: how many names were considered and what
        # the ones that never got a chain fell on.
        "preselection": pre.to_dict() if pre is not None else None,
        "criteria": {
            "dte": [req.dte_min, req.dte_max],
            "min_open_interest": req.min_open_interest,
            "max_spread_fraction": req.max_spread_fraction,
            "short_delta": [req.short_delta_min, req.short_delta_max],
            "avoid_earnings": req.avoid_earnings,
            "earnings_policy": req.policy,
            "early_earnings_fraction": EARLY_EARNINGS_FRACTION,
            "max_risk_pct": MAX_RISK_PCT if req.max_risk_pct is None else req.max_risk_pct,
            "equity": equity,
            "rich_iv_ratio": RICH_IV_RATIO,
            "cheap_iv_ratio": CHEAP_IV_RATIO,
            "rich_iv_rank": RICH_IV_RANK,
            "cheap_iv_rank": CHEAP_IV_RANK,
        },
        "rows": [r.to_dict() for r in ranked],
        # Left out under the avoid policy: every expiry in the window holds
        # the report. Named so the table's silence about them is explained.
        "excluded_by_earnings": [
            {"symbol": r.symbol, "earnings_date": r.earnings_date.isoformat() if r.earnings_date else None}
            for r in excluded
        ],
        # Left out as untradable for a credit: nothing comes in once every
        # leg is crossed.
        "excluded_no_credit": [r.symbol for r in no_credit_rows],
        "disclaimer": (
            "Contract volume is not read (a day bar per contract); open interest and quoted size stand in. "
            "IV rank is judged where a symbol has 20 recorded sessions (a year, for those seeded from Barchart); "
            "where it has fewer the rank is left out rather than failed, and implied against realised volatility "
            "carries the judgement. Criteria describe a chain -- they are not a view on the underlying."
        ),
    }


# --- what the structure is worth ---------------------------------------------


def structure_outcome(
    legs: list[dict],
    credit: float,
    spot: float,
    sigma: float | None,
    years: float,
    expiry: date,
    *,
    cross: float = 0.0,
    dist=None,
) -> dict | None:
    """Max profit, max loss, the chance of each, and the **expected value**
    of the structure at expiry under the option market's own implied
    distribution.

    This is the number a screener sorted by max profit hides. A condor
    paying 44 dollars against 106 of risk at a 40 % chance of loss is
    0.603 x 44 - 0.397 x (its average loss): negative before a commission
    is paid. Barchart shows every term of that and not the product.

    Integrated rather than assumed: the loss is not always the maximum --
    price can settle between a short strike and its breakeven -- so the
    P/L is evaluated across the distribution and weighted, the same grid
    and the same lognormal the Optimizer's chance of profit uses.

    `legs` are the screener's own leg dicts (strike, kind, side); `credit`
    is per share, positive for a structure that takes one in. `cross` is
    per share too: what filling every leg at the natural costs against the
    mids. A win has to clear it, as in the Optimizer's chance of profit --
    a structure priced at mid is not ahead at zero when nobody fills at
    mid. Only the chance moves; the expected value and the extremes stay
    at mid, like the Optimizer's P/L points. None when there is no
    volatility to build a distribution from.

    `dist`, the chain's smile (app.options.distribution), moves the win
    and loss probabilities onto the distribution the strikes themselves
    price, skew included. The expected value deliberately stays on the
    ATM lognormal: under the smile's own distribution every structure
    priced at its mids is worth about zero by construction, so an
    expectation taken there would say nothing. What it says on the ATM
    distribution is how the strikes are priced against the money -- the
    question it was built to answer.
    """
    if sigma is None or sigma <= 0 or years <= 0 or spot <= 0 or not legs:
        return None
    payoff = [
        PayoffLeg(kind=leg["kind"], strike=leg["strike"], side=leg["side"], ratio=1, expiry=expiry, iv=leg.get("iv"))
        for leg in legs
    ]
    at = datetime.combine(expiry, time(16, 0), tzinfo=ET)
    net = -credit  # signed like the ticket: positive is paid, negative received

    width = sigma * math.sqrt(years)
    mu = -0.5 * width * width
    lo, hi = -CHANCE_SIGMA_REACH * width, CHANCE_SIGMA_REACH * width
    step = (hi - lo) / (CHANCE_GRID_POINTS - 1)
    expected = 0.0
    mass_total = 0.0
    best: float | None = None
    worst: float | None = None
    for i in range(CHANCE_GRID_POINTS):
        x = lo + i * step
        mass = _norm_cdf((x + step / 2 - mu) / width) - _norm_cdf((x - step / 2 - mu) / width)
        if mass <= 0:
            continue
        pnl = position_pnl(payoff, net, spot * math.exp(x), at, 1)
        if pnl is None:
            return None
        expected += mass * pnl
        mass_total += mass
        best = pnl if best is None else max(best, pnl)
        worst = pnl if worst is None else min(worst, pnl)
    if mass_total <= 0:
        return None
    # The chance from the breakevens themselves, not counted step by step
    # (see optimizer.profit_mass) -- the same reading the Optimizer and the
    # ticket give.
    win = profit_mass(
        lambda price: position_pnl(payoff, net, price, at, 1),
        spot,
        width,
        cross * 100,
        [leg.strike for leg in payoff],
        cdf=dist.cdf if dist is not None and dist.skewed else None,
    )
    if win is None:
        return None
    win = min(1.0, max(0.0, win))
    return {
        # Normalised by the mass actually covered: +/-4 sigma leaves a
        # sliver outside, and dividing by it keeps "expected" an average
        # rather than a number quietly shrunk by the tails it missed.
        "expected_value": round(expected / mass_total, 2),
        "win_probability": round(win, 4),
        "loss_probability": round(1 - win, 4),
        "max_profit": None if best is None else round(best, 2),
        "max_loss": None if worst is None else round(worst, 2),
        "risk_reward": None
        if not best or worst is None or worst >= 0
        else round(abs(worst) / best, 2),
    }
