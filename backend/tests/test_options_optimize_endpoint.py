"""The optimizer end to end -- app.options.optimize plus the two endpoints
that front it. Fakes as in test_options_idea_suggest: a stub service that
answers spot/expiries/chain with a Black-Scholes-consistent chain and
prices a ticket with the real spread_risk arithmetic, counting its account
round trips. The assertions are about the parts that decide whether the
feature can be trusted: only finalists are previewed, the account is
fetched once, every drop is counted, and the sim endpoint says what a
replayed chain is instead of refusing.
"""

import asyncio
import sys
from datetime import date, datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.options.chain import Chain, ExpiryInfo, LegQuote, StrikeRow
from app.options.models import ResolvedSpread, SpreadLeg, resolve_legs
from app.options.optimize import OptimizeRequest, choose_expiries, optimize_structures
from app.options.payoff import bs_greeks, bs_price
from app.options.pricing import net_price, spread_risk
from app.trading.errors import OrderRejected

ET = ZoneInfo("America/New_York")
# Anchored to the real today: the endpoint tests below go through the
# router, which checks the horizon against the actual date, so fixed dates
# here quietly rot into "the horizon must be after today" the moment the
# calendar passes them (which is what happened on 2026-09-26).
TODAY = date.today()
NOW = datetime.combine(TODAY, time(14, 0), tzinfo=timezone.utc)
EARLY = TODAY + timedelta(days=7)
NEAR = TODAY + timedelta(days=21)
MID = TODAY + timedelta(days=35)
FAR = TODAY + timedelta(days=56)
SPOT = 100.0
IV = 0.30


def _years(expiry: date) -> float:
    return (datetime.combine(expiry, time(16, 0), tzinfo=ET) - NOW).total_seconds() / (365 * 24 * 3600)


def _quote(kind, strike, expiry) -> LegQuote:
    mid = round(max(bs_price(kind, SPOT, strike, _years(expiry), IV), 0.02), 2)
    delta, gamma, theta = bs_greeks(kind, SPOT, strike, _years(expiry), IV)
    return LegQuote(
        symbol=f"X{expiry:%y%m%d}{kind[0].upper()}{int(strike * 1000):08d}",
        strike=strike, kind=kind, expiry=expiry,
        bid=round(mid - 0.01, 2), ask=round(mid + 0.01, 2), mid=mid, last=mid, bid_size=5, ask_size=5,
        delta=round(delta, 3), gamma=round(gamma, 4), theta=round(theta, 3), iv=IV, open_interest=800, tradable=True,
    )


def _chain(expiry, strikes=range(90, 111)) -> Chain:
    return Chain(
        underlying="X", expiry=expiry, spot=SPOT, feed="opra", as_of=NOW,
        rows=[StrikeRow(strike=float(s), call=_quote("call", s, expiry), put=_quote("put", s, expiry)) for s in strikes],
    )


class _Service:
    """spot / expiries / chain / account / preview, the way the optimizer
    uses them. preview prices the ticket with the real spread_risk on the
    chain's mids and records every call and every account fetch."""

    def __init__(self, *, expiries=(NEAR, MID, FAR), spot=SPOT, preview_error=None) -> None:
        self._expiries = list(expiries)
        self._spot = spot
        self.preview_error = preview_error
        self.previewed: list = []
        self.account_calls = 0
        self.chain_calls: list = []
        # What the simulated service prices by: the replay clock, or now.
        self.source = SimpleNamespace(now=lambda: NOW)

    async def spot(self, underlying):
        return self._spot

    async def expiries(self, underlying, *, far=None, board=False):
        # `board` is what the optimizer asks for: the strip plus every
        # listed expiry beyond it. The fake lists one set either way.
        return {
            "underlying": underlying, "spot": self._spot,
            "expiries": [ExpiryInfo(expiry=e, dte=(e - TODAY).days, contract_count=40).to_dict() for e in self._expiries],
        }

    async def chain(self, underlying, expiry, width=None):
        self.chain_calls.append(expiry)
        return _chain(expiry)

    async def account(self):
        self.account_calls += 1
        return {"options_buying_power": 50_000.0, "options_trading_level": 3}

    async def preview(self, ticket, *, account=None):
        self.previewed.append(ticket)
        if account is None:
            self.account_calls += 1
        if self.preview_error is not None:
            raise self.preview_error
        chains = {e: _chain(e) for e in ticket.expiries}
        legs = resolve_legs(ticket, chains)
        for leg in legs:
            q = _quote(leg.kind, leg.strike, leg.expiry)
            leg.bid, leg.ask, leg.mid, leg.iv, leg.delta = q.bid, q.ask, q.mid, q.iv, q.delta
        signed = net_price(legs, "mid")
        price = round(abs(signed), 2)
        risk = spread_risk(ticket.strategy, ticket.strikes, price, ticket.qty, stock_price=SPOT)
        return ResolvedSpread(
            underlying=ticket.underlying, strategy=ticket.strategy, expiry=ticket.expiry, qty=ticket.qty,
            direction=risk.direction, legs=legs, spot=SPOT, width=risk.width, net_mid=price, net_natural=price + 0.02,
            limit_price=price, alpaca_limit_price=price if risk.direction == "debit" else -price,
            max_profit=risk.max_profit, max_loss=risk.max_loss, breakevens=risk.breakevens, collateral=risk.collateral,
            options_buying_power=50_000.0, dte=(ticket.expiry - TODAY).days, options_level=3, account="paper",
        )


def _req(**over) -> OptimizeRequest:
    base = {"underlying": "x", "target_low": 104.0, "horizon_expiry": NEAR}
    base.update(over)
    return OptimizeRequest(**base)


def _run(service, req):
    return asyncio.run(optimize_structures(service, "X", req, today=TODAY, now=NOW))


# --- the request model -------------------------------------------------------------


def test_the_request_needs_exactly_one_horizon_and_an_ordered_range():
    with pytest.raises(ValueError):
        OptimizeRequest(underlying="x", target_low=100)
    with pytest.raises(ValueError):
        OptimizeRequest(underlying="x", horizon_expiry=NEAR)  # no target at all
    pts = OptimizeRequest(underlying="x", target_points=[94, 106], horizon_expiry=NEAR, outlook="directional")
    assert pts.target.points() == [94.0, 106.0] and pts.strategy_set == {"long_straddle", "long_strangle"}
    with pytest.raises(ValueError):
        OptimizeRequest(underlying="x", target_low=100, horizon_expiry=NEAR, horizon_date=NEAR)
    with pytest.raises(ValueError):
        OptimizeRequest(underlying="x", target_low=105, target_high=100, horizon_expiry=NEAR)
    req = _req(target_high=106.0)
    assert req.target.low == 104.0 and req.target.high == 106.0 and req.horizon == NEAR


# --- expiry choice -------------------------------------------------------------------


def test_choose_expiries_keeps_the_horizon_first_and_nothing_before_it():
    infos = [ExpiryInfo(expiry=e, dte=(e - TODAY).days, contract_count=40) for e in (EARLY, NEAR, MID, FAR)]
    chosen = choose_expiries(infos, NEAR, TODAY)
    assert chosen[0] == NEAR
    assert all(e >= NEAR for e in chosen)
    assert len(chosen) <= 3
    # A horizon date between expiries drops the ones before it.
    assert choose_expiries(infos, NEAR + timedelta(days=1), TODAY) == [MID, FAR]
    assert choose_expiries(infos, FAR + timedelta(days=30), TODAY) == []



def test_todays_expiry_is_a_horizon_until_the_close():
    # 0DTE: Alpaca sends no IV on expiry day, but the chain solves one from
    # the mids, so today's expiry is priced like any other until 16:00 ET.
    infos = [ExpiryInfo(expiry=e, dte=(e - TODAY).days, contract_count=40) for e in (TODAY, EARLY, NEAR)]
    assert choose_expiries(infos, TODAY, TODAY, NOW)[0] == TODAY
    after_close = datetime.combine(TODAY, time(16, 30), tzinfo=ET)
    assert TODAY not in choose_expiries(infos, TODAY, TODAY, after_close)
    # Without a clock only whole days count, as before.
    assert TODAY not in choose_expiries(infos, TODAY, TODAY)

# --- the run -------------------------------------------------------------------------


def test_results_are_ranked_priced_by_the_service_and_previewed_once_each():
    service = _Service()
    body = _run(service, _req(target_high=106.0, budget=400.0))

    assert body["underlying"] == "X" and body["spot"] == SPOT
    assert body["horizon"]["date"] == NEAR.isoformat()
    assert body["horizon"]["expiries_considered"][0] == NEAR.isoformat()
    assert body["results"], body["skipped"]
    rors = [r["return_on_risk"] for r in body["results"]]
    assert rors == sorted(rors, reverse=True)
    assert [r["rank"] for r in body["results"]] == list(range(1, len(body["results"]) + 1))
    # Only finalists went through preview, and the account was fetched once.
    assert len(service.previewed) <= 12
    assert service.account_calls == 1
    # Every card's numbers are the preview's, and the ticket loads.
    for r in body["results"]:
        assert r["spread"]["strategy"] == r["strategy"]
        assert r["ticket"]["underlying"] == "X" and r["ticket"]["strategy"] == r["strategy"]
        assert r["risk"] <= 400.0
        assert r["pnl_min"] > 0
        assert r["legs_label"]
    # The bookkeeping: every enumerated shape is either scored or explained.
    skipped = body["skipped"]
    pricing_drops = sum(n for k, n in skipped["reasons"].items() if k in ("no_market", "no_iv", "wrong_way_market", "risk_shape", "candidate_cap"))
    assert skipped["total"] == skipped["scored"] + pricing_drops
    assert "over_budget" in skipped["reasons"]
    assert body["disclaimer"] and body["warnings"] == []


def test_a_settled_or_unlisted_or_beyond_the_board_horizon_is_refused():
    service = _Service()
    after_close = datetime.combine(TODAY, time(16, 30), tzinfo=ET)
    with pytest.raises(OrderRejected, match="settled"):
        asyncio.run(
            optimize_structures(service, "X", _req(horizon_expiry=None, horizon_date=TODAY), today=TODAY, now=after_close)
        )
    with pytest.raises(OrderRejected, match="settled"):
        _run(service, _req(horizon_expiry=None, horizon_date=TODAY - timedelta(days=1)))
    with pytest.raises(OrderRejected):
        _run(service, _req(horizon_expiry=TODAY + timedelta(days=14)))
    with pytest.raises(OrderRejected):
        _run(service, _req(horizon_expiry=None, horizon_date=date(2027, 1, 15)))


def test_a_same_day_horizon_runs_before_the_close_and_is_refused_after_it():
    service = _Service(expiries=(TODAY, NEAR, MID, FAR))
    body = _run(service, _req(horizon_expiry=TODAY, horizon_only=True))
    assert TODAY in service.chain_calls
    assert body["results"] and all(r["ticket"]["expiry"] == TODAY.isoformat() for r in body["results"])
    after_close = datetime.combine(TODAY, time(16, 30), tzinfo=ET)
    with pytest.raises(OrderRejected, match="settled"):
        asyncio.run(optimize_structures(service, "X", _req(horizon_expiry=TODAY), today=TODAY, now=after_close))


def test_a_same_day_horizon_keeps_every_leg_on_todays_expiry_unasked():
    """0DTE means 0DTE: without horizon_only the later expiries are not
    loaded, so no card mixes in a leg that is still alive tomorrow."""
    service = _Service(expiries=(TODAY, NEAR, MID, FAR))
    body = _run(service, _req(horizon_expiry=TODAY))
    assert set(service.chain_calls) == {TODAY}
    assert body["horizon"]["expiries_considered"] == [TODAY.isoformat()]
    assert body["results"] and all(r["expiry"] == TODAY.isoformat() for r in body["results"])


def test_no_price_refuses_rather_than_answering_emptily():
    with pytest.raises(OrderRejected):
        _run(_Service(spot=None), _req())


def test_a_finalist_the_service_refuses_is_reported_not_dropped():
    service = _Service(preview_error=OrderRejected("options level 3 required", field="strategy"))
    body = _run(service, _req())
    assert body["results"] == []
    assert body["rejected"]
    assert all(r["rejected_because"] == "options level 3 required" for r in body["rejected"])


def test_strategy_selection_is_honoured():
    body = _run(_Service(), _req(strategies=["bull_call"], budget=1000.0))
    assert {r["strategy"] for r in body["results"]} == {"bull_call"}


# --- the endpoints ---------------------------------------------------------------------


@pytest.fixture
def api():
    from app.auth.dependency import get_current_user
    from app.routers import trading_options

    service = _Service()
    app = FastAPI()
    app.include_router(trading_options.router, prefix="/api/trading/options")
    app.dependency_overrides[trading_options._service] = lambda: service
    app.dependency_overrides[get_current_user] = lambda: {"id": 1, "username": "t"}
    return app, service


def test_the_endpoint_answers_with_ranked_structures(api):
    app, service = api
    resp = TestClient(app).post(
        "/api/trading/options/optimize",
        json={"underlying": "x", "target_low": 104, "target_high": 106, "horizon_expiry": NEAR.isoformat(), "budget": 400},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["results"] and body["results"][0]["rank"] == 1
    assert len(service.previewed) <= 12


def test_the_endpoint_turns_bad_input_and_trading_errors_into_422(api):
    app, _ = api
    client = TestClient(app)
    assert client.post("/api/trading/options/optimize", json={"underlying": "x", "target_low": 104}).status_code == 422
    assert client.post(
        "/api/trading/options/optimize",
        json={"underlying": "x", "target_low": 106, "target_high": 104, "horizon_expiry": NEAR.isoformat()},
    ).status_code == 422
    assert client.post(
        "/api/trading/options/optimize",
        json={"underlying": "x", "target_low": 104, "horizon_expiry": NEAR.isoformat(), "strategies": ["moon_shot"]},
    ).status_code == 422
    # A horizon the board does not reach is a TradingError -> 422 with a detail.
    resp = client.post(
        "/api/trading/options/optimize",
        json={"underlying": "x", "target_low": 104, "horizon_date": "2027-01-15"},
    )
    assert resp.status_code == 422 and "No listed expiry" in resp.json()["detail"]["message"]


@pytest.fixture
def sim_api(monkeypatch):
    from app.auth.dependency import get_current_user
    from app.routers import trading_sim_options

    service = _Service()
    seam = {"value": None}

    async def _fake_service(request, user):
        return service

    async def _fake_seam(request, user_id):
        return seam["value"]

    monkeypatch.setattr(trading_sim_options, "_service", _fake_service)
    monkeypatch.setattr(trading_sim_options, "_replay_seam", _fake_seam)
    app = FastAPI()
    app.include_router(trading_sim_options.router)
    app.dependency_overrides[get_current_user] = lambda: {"id": 1, "username": "t"}
    return app, service, seam


def test_the_sim_endpoint_runs_during_a_replay_and_says_what_the_chain_is(sim_api):
    app, _service_, seam = sim_api
    seam["value"] = (object(), NOW)
    resp = TestClient(app).post(
        "/api/trading/sim/options/optimize",
        json={"underlying": "x", "target_low": 104, "horizon_expiry": NEAR.isoformat()},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["results"]
    assert any("Replay chain" in w for w in body["warnings"])

    seam["value"] = None
    resp = TestClient(app).post(
        "/api/trading/sim/options/optimize",
        json={"underlying": "x", "target_low": 104, "horizon_expiry": NEAR.isoformat()},
    )
    assert resp.status_code == 200 and resp.json()["warnings"] == []


def test_a_replayed_day_long_past_is_optimized_by_the_replay_clock(sim_api, monkeypatch):
    """By the wall clock every one of its expiries has settled."""
    app, _, seam = sim_api
    day = date(2025, 10, 14)
    expiries = (date(2025, 10, 20), date(2025, 10, 28))
    here = sys.modules[__name__]
    monkeypatch.setattr(here, "TODAY", day)
    monkeypatch.setattr(here, "NOW", datetime.combine(day, time(14, 0), tzinfo=timezone.utc))
    from app.routers import trading_sim_options

    service = _Service(expiries=expiries)

    async def _fake_service(request, user):
        return service

    monkeypatch.setattr(trading_sim_options, "_service", _fake_service)
    seam["value"] = (object(), NOW)
    client = TestClient(app)
    resp = client.post(
        "/api/trading/sim/options/optimize",
        json={"underlying": "x", "target_low": 96, "horizon_expiry": expiries[0].isoformat()},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["results"] and resp.json()["as_of"].startswith("2025-10-14")

    resp = client.post(
        "/api/trading/sim/options/optimize/horizons",
        json={"underlying": "x", "target_moves": -1, "horizon_expiry": expiries[0].isoformat(), "sweep_dtes": [7, 14]},
    )
    assert resp.status_code == 200, resp.text
    runs = resp.json()["runs"]
    assert [r["dte"] for r in runs] == [6, 14] and all(r.get("best") for r in runs)


def test_results_carry_chance_implied_move_and_honour_the_slider():
    service = _Service()
    by_return = _run(service, _req(target_high=106.0, preference=0.0))
    by_chance = _run(_Service(), _req(target_high=106.0, preference=1.0))
    assert by_return["implied_move"] and by_return["atm_iv"] == pytest.approx(IV, abs=1e-3)
    assert all(0 <= r["chance"] <= 1 for r in by_return["results"])
    # Not a strictly descending list: every family gets a seat before any
    # family takes a second one (represent_each_family), so a lone
    # cash-secured put can sit above a second bull put with a better
    # chance. What the slider has to do is lift the chances as a whole.
    chances = [r["chance"] for r in by_chance["results"]]
    assert chances[0] == max(chances)
    assert sum(chances) / len(chances) > sum(r["chance"] for r in by_return["results"]) / len(by_return["results"])
    assert by_return["preference"] == 0.0 and by_chance["preference"] == 1.0
    assert by_return["target"]["points"][0] == 104.0


def test_results_carry_the_chance_of_touching_the_nearest_breakeven():
    body = _run(_Service(), _req(target_high=106.0))
    for r in body["results"]:
        if not r["breakevens"]:
            continue
        spot = r["spread"]["spot"]
        assert r["touch_at"] == min(r["breakevens"], key=lambda b: abs(b - spot))
        assert 0 < r["touch"] <= 1


def test_an_outlook_sets_the_families_when_none_are_given():
    body = _run(_Service(), _req(target_low=95.0, outlook="bearish", budget=2000.0))
    assert body["outlook"] == "bearish"
    assert body["results"]
    assert {r["strategy"] for r in body["results"]} <= {"long_put", "bear_put", "bear_call"}


def test_horizon_only_reads_one_expiry_and_rules_out_calendars_by_construction():
    """The event path's answer to "IV held still": with every leg expiring
    on the horizon the P/L is intrinsic, so nothing rests on an implied
    volatility that an earnings print is about to collapse. A calendar
    needs two expiries and therefore cannot be enumerated at all."""
    service = _Service()
    body = _run(service, _req(horizon_only=True, strategies=["iron_condor", "calendar", "bull_call"]))

    assert service.chain_calls == [NEAR]
    assert body["horizon"]["expiries_considered"] == [NEAR.isoformat()]
    assert all(r["strategy"] != "calendar" for r in body["results"])
    assert body["results"], "the single-expiry shapes should still price"

    # Left off, the same request loads the usual spread of expiries.
    wide = _Service()
    _run(wide, _req(strategies=["iron_condor", "calendar", "bull_call"]))
    assert len(wide.chain_calls) > 1


def test_the_window_and_the_delta_band_reach_the_enumerator():
    narrow = _Service()
    body = _run(narrow, _req(strike_pct_range=0.05, strategies=["iron_condor"], horizon_only=True))
    wide = _Service()
    wider = _run(wide, _req(strike_pct_range=0.2, strategies=["iron_condor"], horizon_only=True))

    # A 5 % window around a 100 spot keeps 95..105; a 20 % one keeps the
    # whole fixture chain, so there is strictly more to enumerate.
    assert wider["skipped"]["total"] > body["skipped"]["total"]

    banded = _Service()
    loose = _run(banded, _req(condor_short_delta_max=0.45, strategies=["iron_condor"], horizon_only=True))
    assert loose["skipped"]["total"] >= body["skipped"]["total"]


def test_a_package_too_wide_to_cross_is_rejected_with_the_number():
    """A card's numbers are the mid's. When taking the market costs a
    large share of that mid, the card describes a fill nobody gets, so
    the event path drops it rather than showing it."""

    class _Wide(_Service):
        """Same chain, but every leg quoted a dollar wide."""

        async def preview(self, ticket, *, account=None):
            spread = await super().preview(ticket, account=account)
            for leg in spread.legs:
                leg.bid, leg.ask = round(leg.mid - 0.5, 2), round(leg.mid + 0.5, 2)
            spread.net_natural = round(abs(spread.net_mid) + 1.0, 2)
            return spread

    # The filter is on by default (DEFAULT_MAX_CROSS_FRACTION); a request
    # can still ask to see everything.
    tight = _run(_Wide(), _req(strategies=["bull_call"]))
    assert tight["results"] == []
    assert tight["rejected"], "the reason has to be reported, not swallowed"
    assert "to cross" in tight["rejected"][0]["rejected_because"]

    loose = _run(_Wide(), _req(strategies=["bull_call"], max_cross_fraction=1.0))
    assert loose["results"], "asked for everything, a wide market is still a result"


def test_a_result_carries_what_it_costs_to_cross():
    body = _run(_Service(), _req(strategies=["bull_call"]))
    first = body["results"][0]
    # The stub quotes a cent either side of the mid, so crossing a
    # two-legged package costs about two cents.
    assert first["cross_cost"] == pytest.approx(0.02, abs=0.005)
    assert 0 < first["cross_fraction"] < 1


# --- budget sizing and the cross ---------------------------------------------------


def test_a_budget_sizes_every_card_to_the_same_money():
    """Without this the list is decided by the size of its denominator: the
    one-strike-wide spread risking 46 dollars wins on return on risk and
    makes 54, while the spread that would have made a thousand ranks below
    it. Sized to one budget, the profits are comparable."""
    from app.options.optimize import qty_for_budget

    assert qty_for_budget(46.0, 1000.0) == 21
    assert qty_for_budget(724.0, 1000.0) == 1
    # No budget named: one package, the old behaviour.
    assert qty_for_budget(46.0, None) == 1
    # Risk above the budget is a filter's business, not a zero quantity.
    assert qty_for_budget(2000.0, 1000.0) == 1
    assert qty_for_budget(0.0, 1000.0) == 1


def test_the_budget_reaches_the_ticket_and_the_card():
    body = _run(_Service(), _req(strategies=["bull_call"], budget=1000.0))
    best = body["results"][0]
    assert best["qty"] > 1, "a cheap spread should be sized up to the budget"
    assert best["ticket"]["qty"] == best["qty"], "the ticket carries what the card priced"
    assert best["risk"] <= 1000.0 + best["risk"] / best["qty"], "sized to the budget, not past it"


def test_the_ranking_is_net_of_the_cross():
    body = _run(_Service(), _req(strategies=["bull_call"]))
    for r in body["results"]:
        assert r["return_on_risk_after_cross"] <= r["return_on_risk"] + 1e-9
        assert r["pnl_at_target_after_cross"] == pytest.approx(r["pnl_at_target"] - r["cross_total"])
    # Ordered by the net number, which is what the card shows.
    nets = [r["return_on_risk_after_cross"] for r in body["results"]]
    assert nets == sorted(nets, reverse=True)


def test_the_cross_is_charged_per_package_not_per_position():
    """Sized to a budget, twenty packages cross the market twenty times.
    A cross counted once would make a sized-up card look better than it
    fills. (The refusal when the cross exceeds the profit shares its knob
    with the ratio rule above; see DEFAULT_MAX_CROSS_FRACTION.)"""
    one = _run(_Service(), _req(strategies=["bull_call"]))["results"][0]
    many = _run(_Service(), _req(strategies=["bull_call"], budget=1000.0))["results"][0]
    assert many["qty"] > one["qty"] == 1
    assert many["cross_total"] == pytest.approx(one["cross_total"] * many["qty"])
    # The return on risk is a ratio, so sizing up must not move it.
    assert many["return_on_risk_after_cross"] == pytest.approx(one["return_on_risk_after_cross"], rel=1e-6)


def test_a_vertical_narrower_than_the_floor_is_not_offered():
    """A one-dollar-wide spread on a 768-dollar index only ever ranks
    because its denominator is small; its whole edge is the width of its
    own quotes."""
    from app.options.optimizer import MIN_WIDTH_PCT, Candidate, candidate_width, filter_and_rank
    from app.options.models import TicketLeg

    def vertical(low: float, high: float, expiries=(NEAR, NEAR)) -> Candidate:
        legs = (
            TicketLeg(kind="call", strike=low, side="buy", ratio=1, expiry=expiries[0]),
            TicketLeg(kind="call", strike=high, side="sell", ratio=1, expiry=expiries[1]),
        )
        return Candidate(
            strategy="bull_call", expiry=NEAR, legs=legs, net_price=1.0, direction="debit",
            risk=100.0, max_profit=100.0, max_loss=100.0, breakevens=[], pnl_points=[50.0], chance=0.5,
        )

    narrow, wide = vertical(778, 779), vertical(775, 780)
    assert candidate_width(narrow) == 1 and candidate_width(wide) == 5
    kept, reasons = filter_and_rank([narrow, wide], min_width=768 * MIN_WIDTH_PCT)
    assert [candidate_width(c) for c in kept] == [5]
    assert reasons["under_min_width"] == 1
    # Off by default, and a cheap name's floor is under one strike.
    assert len(filter_and_rank([narrow, wide])[0]) == 2
    assert len(filter_and_rank([narrow, wide], min_width=13 * MIN_WIDTH_PCT)[0]) == 2


def test_a_calendar_is_exempt_from_the_width_floor():
    """Its strikes are the same by construction; its edge is time."""
    from app.options.optimizer import Candidate, candidate_width
    from app.options.models import TicketLeg

    legs = (
        TicketLeg(kind="call", strike=100.0, side="sell", ratio=1, expiry=NEAR),
        TicketLeg(kind="call", strike=100.0, side="buy", ratio=1, expiry=FAR),
    )
    cand = Candidate(
        strategy="calendar", expiry=NEAR, legs=legs, net_price=1.0, direction="debit",
        risk=100.0, max_profit=None, max_loss=100.0, breakevens=[], pnl_points=[10.0], chance=0.4,
    )
    assert candidate_width(cand) is None


def test_a_cross_large_against_the_risk_is_rejected_even_when_small_against_the_price():
    """The deep-in-the-money put spread this rule exists for: 20 points
    wide, quoted around 19, so crossing costs 15 % of its own price -- and
    5,740 dollars against 1,000 of risk."""

    class _Expensive(_Service):
        async def preview(self, ticket, *, account=None):
            spread = await super().preview(ticket, account=account)
            # 15 % of the package's price: inside the fraction rule.
            spread.net_natural = round(abs(spread.net_mid) * 1.15, 2)
            return spread

    body = _run(_Expensive(), _req(strategies=["bull_call"], budget=1000.0))
    reasons = " ".join(r["rejected_because"] for r in body["rejected"])
    for r in body["results"]:
        assert r["cross_total"] <= r["risk"] * 0.20 + 1e-9
    if body["rejected"]:
        assert "of the" in reasons and "puts up" in reasons
    # Raising the knob lets the same package through.
    loose = _run(_Expensive(), _req(strategies=["bull_call"], budget=1000.0, max_cross_of_risk=5.0))
    assert len(loose["results"]) >= len(body["results"])


def test_the_chance_has_to_clear_the_cross_too():
    """A position that must first make back what it paid to get in is not
    ahead at zero, so the threshold moves with the cross."""
    from app.options.optimizer import chance_of_profit
    from app.options.payoff import PayoffLeg

    legs = [
        PayoffLeg(kind="call", strike=100.0, side="buy", ratio=1, expiry=NEAR, iv=0.3),
        PayoffLeg(kind="call", strike=105.0, side="sell", ratio=1, expiry=NEAR, iv=0.3),
    ]
    horizon = datetime.combine(NEAR, time(16, 0), tzinfo=ET)
    args = (legs, 1.5, horizon, 100.0, 0.3, 30 / 365)
    free = chance_of_profit(*args)
    charged = chance_of_profit(*args, threshold=60.0)
    assert free is not None and charged is not None
    assert charged < free, "clearing a 60-dollar cross is less likely than clearing zero"
    assert chance_of_profit(*args, threshold=0.0) == free


def test_a_vertical_is_bounded_by_the_move_not_by_a_strike_count():
    """Three strikes is 3 dollars on a dollar-strike chain and 15 on a
    five-dollar one, and neither is the distance the underlying can travel
    by the horizon. Bounded by the implied move, the pair spans the target
    instead of hugging the spot."""
    from app.options.optimizer import enumerate_candidates

    rows = {NEAR: [{"strike": float(s), "call": {"mid": 1.0, "iv": 0.2}, "put": {"mid": 1.0, "iv": 0.2}} for s in range(90, 131)]}
    target = _req().target

    narrow, _ = enumerate_candidates(rows, 100.0, target, frozenset({"bull_call"}))
    wide, _ = enumerate_candidates(rows, 100.0, target, frozenset({"bull_call"}), max_vertical_width=20.0)

    def widest(cands):
        return max(abs(c.legs[1].strike - c.legs[0].strike) for c in cands)

    assert widest(narrow) == 3, "the fallback is still the strike count"
    assert widest(wide) == 20, "in dollars, up to the bound and not past it"
    assert len(wide) > len(narrow)


def test_the_response_reports_the_width_it_allowed():
    body = _run(_Service(), _req(strategies=["bull_call"]))
    width = body["max_vertical_width"]
    # None only when there was no implied move to measure against.
    if width is not None:
        assert width == pytest.approx(body["implied_move"] * 1.25, rel=1e-6)
        assert all(
            abs(r["spread"]["legs"][0]["strike"] - r["spread"]["legs"][-1]["strike"]) <= width + 1e-9
            for r in body["results"]
        )


def test_the_width_slider_raises_the_floor_to_a_share_of_the_move():
    """Left at 0 the tightest pair around the target wins -- it risks least
    per dollar of return. Pushed right, a structure has to span the move,
    which is the pair that pays on the way to the target rather than only
    at it."""
    tight = _run(_Service(), _req(strategies=["bull_call"]))
    wide = _run(_Service(), _req(strategies=["bull_call"], width_preference=1.0))
    move = tight["implied_move"]

    assert tight["width_preference"] == 0.0 and wide["width_preference"] == 1.0
    assert wide["min_width"] == pytest.approx(move, abs=0.01)
    assert tight["min_width"] < wide["min_width"], "the floor moves with the slider"

    def widths(body):
        return [abs(r["spread"]["legs"][-1]["strike"] - r["spread"]["legs"][0]["strike"]) for r in body["results"]]

    assert all(w >= move - 1e-9 for w in widths(wide))
    assert min(widths(tight)) < move, "the tight end is free to pick a narrow pair"


def test_a_named_min_width_still_overrides_the_slider():
    body = _run(_Service(), _req(strategies=["bull_call"], width_preference=1.0, min_width=0.0))
    assert body["min_width"] == 0.0


# --- seats the preview turns away, and a structure the caller pins ------------------


def test_finalists_the_preview_rejects_are_replaced_by_the_next_ranked():
    """With one family asked for there are three seats; when all three
    finalists are quoted too wide to cross (the far shapes at Max Chance),
    the list came back empty while hundreds of priced shapes sat behind
    them. The next-ranked are previewed into the empty seats."""

    class _FirstWide(_Service):
        async def preview(self, ticket, *, account=None):
            spread = await super().preview(ticket, account=account)
            if len(self.previewed) <= 3:
                spread.net_natural = round(abs(spread.net_mid) + 1.0, 2)
            return spread

    service = _FirstWide()
    body = _run(service, _req(strategies=["bull_put"]))
    assert len(body["rejected"]) == 3 and all("to cross" in r["rejected_because"] for r in body["rejected"])
    assert len(body["results"]) == 3, "the empty seats were filled"
    rejected = {r["legs_label"] for r in body["rejected"]}
    assert not rejected & {r["legs_label"] for r in body["results"]}
    assert len(service.previewed) == 6


def test_a_pinned_structure_keeps_its_card_whatever_the_ranking():
    """The Screener's row opened in the Optimizer: a far bull put ranks
    nowhere at a target above the spot, and a narrow one is under the width
    floor -- it is kept anyway, marked, beside the alternatives."""
    pin = {"strategy": "bull_put", "expiry": NEAR, "strikes": [91.0, 92.0]}
    body = _run(_Service(), _req(strategies=["bull_put"], min_width=3.0, pinned=pin))
    pinned = [r for r in body["results"] if r["pinned"]]
    assert len(pinned) == 1
    assert "91" in pinned[0]["legs_label"] and "92" in pinned[0]["legs_label"]
    assert len(body["results"]) <= 3, "it takes a seat of its family, not an extra one"
    assert not any(r["pinned"] for r in _run(_Service(), _req(strategies=["bull_put"]))["results"])


def test_a_pinned_structure_that_is_not_priced_is_said_so():
    pin = {"strategy": "bull_put", "expiry": NEAR, "strikes": [40.0, 41.0]}
    body = _run(_Service(), _req(strategies=["bull_put"], pinned=pin))
    assert any("could not be priced here" in w and "no two-sided quote" in w for w in body["warnings"])


def test_a_pinned_condor_off_the_enumerated_grid_is_priced_from_the_full_chain():
    """Barchart's condors: short strikes far outside the delta band and the
    strike window, on uneven wings wider than the enumeration builds. The
    pin is built from its strikes and read off the whole chain."""

    class _WideChain(_Service):
        """As the real feed: the default width reaches 10 % around the
        spot, the far strikes only when asked for a wider chain."""

        async def chain(self, underlying, expiry, width=0.10):
            self.chain_calls.append((expiry, width))
            reach = round(SPOT * width)
            return _chain(expiry, strikes=range(int(SPOT) - reach, int(SPOT) + reach + 1))

    pin = {"strategy": "iron_condor", "expiry": NEAR, "strikes": [80.0, 88.0, 112.0, 125.0]}
    service = _WideChain()
    body = _run(service, _req(strategies=["iron_condor"], target_low=100.0, pinned=pin))
    held = [r for r in body["results"] + body["rejected"] if r.get("pinned") or "125" in r["legs_label"]]
    assert held, body["warnings"]
    assert not any("could not be priced" in w for w in body["warnings"])
    assert (NEAR, 0.50) in service.chain_calls, "fetched again as wide as the pin's legs reach"
