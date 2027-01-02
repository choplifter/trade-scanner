"""A freely built position through the real preview: its direction read
off the market, its ceilings from the payoff curve, the collateral of an
uncovered short, and the two probabilities -- over the simulated service
with a made-up chain, the way test_sim_pmw_cover drives it."""

import asyncio
from datetime import date, datetime, timezone

import pytest

from app.core.config import Settings
from app.options.chain import Chain, ExpiryInfo, LegQuote, StrikeRow
from app.options.models import SpreadTicket, TicketLeg
from app.options.occ import format_occ
from app.services.market_clock import ET
from app.trading.sim.options_service import SimOptionsService
from app.trading.sim.options_store import SimOptionsStore
from app.trading.sim.store import SimStore

TODAY = date(2026, 8, 12)
EXPIRY = date(2026, 9, 18)
NOW = datetime(2026, 8, 12, 14, 30, tzinfo=timezone.utc)
SPOT = 100.0
STRIKES = [80.0, 85.0, 90.0, 95.0, 100.0, 105.0, 110.0, 115.0, 120.0]


def _quote(symbol: str, kind: str, strike: float) -> LegQuote:
    # A crude but monotonic surface: intrinsic plus time value that fades
    # with distance from the money. Enough for a payoff and a net price.
    intrinsic = max(0.0, strike - SPOT) if kind == "put" else max(0.0, SPOT - strike)
    time_value = max(0.2, 5.0 - abs(strike - SPOT) * 0.25)
    mid = round(intrinsic + time_value, 2)
    return LegQuote(
        symbol=symbol, strike=strike, kind=kind, expiry=EXPIRY, bid=round(mid - 0.05, 2), ask=round(mid + 0.05, 2),
        mid=mid, last=mid, bid_size=5, ask_size=5, delta=0.3 if kind == "call" else -0.3, gamma=0.01,
        theta=-0.05, iv=0.25, open_interest=100, tradable=True,
    )


def _chain(expiry: date = EXPIRY) -> Chain:
    rows = []
    for strike in STRIKES:
        rows.append(
            StrikeRow(
                strike=strike,
                call=_quote(format_occ("XYZ", expiry, "call", strike), "call", strike),
                put=_quote(format_occ("XYZ", expiry, "put", strike), "put", strike),
            )
        )
    return Chain(underlying="XYZ", expiry=expiry, spot=SPOT, feed="sim", as_of=NOW, rows=rows)


class _Source:
    feed = "sim"
    as_of = None

    def now(self):
        return NOW.astimezone(ET)

    async def spot(self, underlying):
        return SPOT

    async def expiries(self, underlying):
        return SPOT, [ExpiryInfo(expiry=EXPIRY, dte=(EXPIRY - TODAY).days, contract_count=len(STRIKES) * 2)]

    async def chain(self, underlying, expiry):
        return _chain(expiry)

    async def leg_quotes(self, symbols):
        quotes = {}
        for row in _chain().rows:
            for quote in (row.call, row.put):
                if quote is not None and quote.symbol in symbols:
                    quotes[quote.symbol] = quote
        return quotes


class _SimService:
    async def account(self):
        return {"equity": "100000.00", "buying_power": "100000.00", "cash": "100000.00"}


@pytest.fixture
def service(tmp_path) -> SimOptionsService:
    db = str(tmp_path / "sim.sqlite3")
    sim = SimStore(db)
    options = SimOptionsStore(db)
    asyncio.run(sim.init_schema())
    asyncio.run(options.init_schema())
    asyncio.run(sim.ensure_account(3, 100_000.0))
    return SimOptionsService(
        None,  # type: ignore[arg-type]
        Settings(alpaca_api_key_id="k", alpaca_api_secret_key="s", trading_max_order_notional=1_000_000),
        sim_store=sim,
        options_store=options,
        user_id=3,
        source=_Source(),
        sim_service=_SimService(),  # type: ignore[arg-type]
    )


def _built(*legs: TicketLeg, qty: int = 1) -> SpreadTicket:
    return SpreadTicket(underlying="XYZ", strategy="custom", expiry=EXPIRY, qty=qty, legs=list(legs))


def test_a_built_credit_spread_reads_its_direction_off_the_market(service):
    """Nothing declares this a credit: selling the 105 and buying the 110
    brings money in, and the preview says so."""
    spread = asyncio.run(
        service.preview(_built(
            TicketLeg(kind="call", strike=105, side="sell"),
            TicketLeg(kind="call", strike=110, side="buy"),
        ))
    )
    assert spread.direction == "credit"
    assert spread.naked is False
    # Defined risk: the width less the credit, times the multiplier.
    assert spread.max_loss is not None and spread.collateral == pytest.approx(abs(spread.max_loss), abs=1.0)
    assert spread.collateral < 5 * 100  # never more than the width
    assert not any("the other way round" in w for w in spread.warnings)


def test_a_built_debit_spread_is_a_debit(service):
    spread = asyncio.run(
        service.preview(_built(
            TicketLeg(kind="call", strike=105, side="buy"),
            TicketLeg(kind="call", strike=110, side="sell"),
        ))
    )
    assert spread.direction == "debit"
    # What a debit spread ties up is what it can lose, which is what was
    # paid for it. (The collateral is priced at the mid, the limit the
    # simulation prefills is the natural, so they differ by the spread.)
    assert spread.max_loss is not None
    assert spread.collateral == pytest.approx(abs(spread.max_loss), abs=0.01)
    assert spread.collateral == pytest.approx(spread.net_mid * 100, abs=1.0)


def test_an_uncovered_short_says_so_and_uses_the_brokers_margin(service):
    spread = asyncio.run(service.preview(_built(TicketLeg(kind="call", strike=105, side="sell"))))
    assert spread.naked is True
    assert spread.max_loss is None  # no ceiling
    # Reg-T: a fifth of the underlying less what it is out of the money,
    # plus the premium -- far more than a spread's width.
    assert spread.collateral > 1_500
    assert any("Uncovered short leg" in w and "no uncovered short option" in w for w in spread.warnings)


def test_the_probabilities_come_back_and_bracket_sensibly(service):
    """A far out-of-the-money credit spread: likely to expire worthless,
    and likelier still to be touched on the way."""
    spread = asyncio.run(
        service.preview(_built(
            TicketLeg(kind="call", strike=115, side="sell"),
            TicketLeg(kind="call", strike=120, side="buy"),
        ))
    )
    assert spread.chance is not None and 0.0 < spread.chance < 1.0
    assert spread.touch is not None and 0.0 < spread.touch <= 1.0
    assert spread.touch_at == pytest.approx(spread.breakevens[0], abs=0.01)
    # The breakeven is reached more often than the position ends a loser.
    assert spread.touch > 1 - spread.chance - 0.05


def test_the_chance_is_net_of_the_cross_so_a_limit_at_mid_reads_like_one_at_the_natural(service):
    """The chance assumes a fill at the natural. A limit at mid has the whole
    mid-to-natural gap still to pay and is charged it; one at the natural
    has paid it already and is not charged twice -- so both read the same,
    and neither reads the rosier number a mid fill would give."""
    def preview(limit):
        return asyncio.run(service.preview(SpreadTicket(
            underlying="XYZ", strategy="bull_put", expiry=EXPIRY, qty=1, long_strike=90, short_strike=95, limit_price=limit,
        )))

    probe = preview(None)
    assert probe.net_natural is not None and probe.net_natural < probe.net_mid, "a credit's natural takes in less"
    at_mid, at_natural = preview(round(probe.net_mid, 2)), preview(round(probe.net_natural, 2))

    assert at_mid.chance == pytest.approx(at_natural.chance, abs=0.002)
    # A limit better than mid is charged more than the gap to mid, and wins less.
    assert preview(round(probe.net_mid + 0.20, 2)).chance <= at_mid.chance


def test_a_ratio_leaves_a_bare_short_and_the_named_shapes_still_work(service):
    ratio = asyncio.run(
        service.preview(_built(
            TicketLeg(kind="call", strike=105, side="sell", ratio=2),
            TicketLeg(kind="call", strike=110, side="buy"),
        ))
    )
    assert ratio.naked is True and ratio.max_loss is None

    named = asyncio.run(
        service.preview(SpreadTicket(underlying="XYZ", strategy="bull_put", expiry=EXPIRY, qty=1, long_strike=90, short_strike=95))
    )
    assert named.direction == "credit" and named.naked is False
    assert named.chance is not None


def test_an_uncovered_put_reports_the_floor_the_grid_cannot_reach(service):
    """The payoff grid stops a few standard deviations out, so its own
    minimum beside a naked put is an artefact of where it stopped. The
    real floor is the position with the underlying at nothing."""
    spread = asyncio.run(service.preview(_built(TicketLeg(kind="put", strike=95, side="sell"))))
    assert spread.naked is True
    assert spread.max_loss is not None
    # A 95 put sold for a few dollars: the floor is the strike less the
    # premium, times the multiplier -- thousands, not hundreds.
    assert spread.max_loss < -9_000
    assert spread.max_loss == pytest.approx(-(95 - spread.net_mid) * 100, abs=25)


def test_an_uncovered_call_has_no_floor_at_all(service):
    spread = asyncio.run(service.preview(_built(TicketLeg(kind="call", strike=105, side="sell"))))
    assert spread.naked is True and spread.max_loss is None


def test_a_position_large_against_the_account_says_so(service):
    """The MU condor's lesson in the ticket: the strikes were defensible,
    the size was not, and nothing in the app said so before it was placed.
    The simulated account here holds 100,000."""
    small = asyncio.run(
        service.preview(_built(
            TicketLeg(kind="call", strike=105, side="sell"),
            TicketLeg(kind="call", strike=110, side="buy"),
        ))
    )
    assert not any("of the account" in w for w in small.warnings), "a few hundred of risk is not worth a warning"

    # The same structure at the per-order contract ceiling: ~400 of risk a
    # spread, twenty of them, which is 8 % of the account in one trade.
    big = asyncio.run(
        service.preview(_built(
            TicketLeg(kind="call", strike=105, side="sell"),
            TicketLeg(kind="call", strike=110, side="buy"),
            qty=20,
        ))
    )
    warning = next((w for w in big.warnings if "of the account" in w), None)
    assert warning is not None
    assert "Position risk" in warning and "the size decision" in warning


def _hold_shares(service, qty: int) -> None:
    asyncio.run(
        service._sim_store.upsert_position(
            3,
            {
                "symbol": "XYZ", "side": "long", "qty": qty, "avg_entry_price": SPOT, "opened_at": NOW.isoformat(),
                "entry_order_id": "seed", "initial_stop": None, "exit_qty": 0, "exit_value": 0.0,
                "exit_order_ids": [], "fill_count": 1,
            },
        )
    )


def _collar(qty: int = 1, with_shares: bool = True) -> SpreadTicket:
    return SpreadTicket(
        underlying="XYZ", strategy="custom", expiry=EXPIRY, qty=qty, with_shares=with_shares,
        legs=[TicketLeg(kind="put", strike=95, side="buy"), TicketLeg(kind="call", strike=105, side="sell")],
    )


def test_a_collar_against_held_shares_is_covered_and_its_chart_carries_them(service):
    _hold_shares(service, 200)
    spread = asyncio.run(service.preview(_collar(qty=2)))
    assert spread.naked is False, "200 shares cover two short calls"
    assert spread.coverage is not None and spread.coverage.ok and spread.coverage.need == 200
    assert not any("Uncovered short leg" in w for w in spread.warnings)
    # Shares plus a put below and a call above: both tails are capped.
    assert spread.max_loss is not None and spread.max_profit is not None
    assert abs(spread.max_loss) < 2 * 100 * 10, "at most the distance to the put, plus or minus the net"


def test_without_the_shares_the_collar_call_is_bare_and_says_so(service):
    _hold_shares(service, 100)
    spread = asyncio.run(service.preview(_collar(qty=2)))
    assert spread.naked is True, "100 shares cover one of the two calls"
    assert spread.coverage is not None and not spread.coverage.ok
    assert any("needs 200 shares" in w for w in spread.warnings)


def test_with_shares_is_only_for_a_built_package():
    with pytest.raises(ValueError):
        SpreadTicket(underlying="XYZ", strategy="bull_put", expiry=EXPIRY, qty=1, short_strike=95, long_strike=90, with_shares=True)


class _Broker:
    def __init__(self, refuse_after: int | None = None):
        self.requests = []
        self.refuse_after = refuse_after

    def submit_order(self, request):
        if self.refuse_after is not None and len(self.requests) >= self.refuse_after:
            raise RuntimeError("refused")
        self.requests.append(request)
        return {"id": f"o{len(self.requests)}", "symbol": request.symbol, "side": str(request.side)}


def _broker_service(broker):
    from app.options.service import OptionsService

    return OptionsService(
        None,  # type: ignore[arg-type]
        Settings(alpaca_api_key_id="k", alpaca_api_secret_key="s"),
        source=_Source(),
        broker=broker,
    )


def test_at_the_broker_a_collar_goes_leg_by_leg_the_protection_first(service):
    _hold_shares(service, 100)
    resolved = asyncio.run(service.preview(_collar()))
    broker = _Broker()
    result = asyncio.run(_broker_service(broker)._submit_legs_one_by_one(resolved))
    assert [r.symbol for r in broker.requests] == [
        format_occ("XYZ", EXPIRY, "put", 95.0),
        format_occ("XYZ", EXPIRY, "call", 105.0),
    ], "the bought put before the sold call"
    assert result["leg_error"] is None and len(result["leg_orders"]) == 2


def test_a_leg_refused_after_another_was_placed_is_reported_not_hidden(service):
    _hold_shares(service, 100)
    resolved = asyncio.run(service.preview(_collar()))
    result = asyncio.run(_broker_service(_Broker(refuse_after=1))._submit_legs_one_by_one(resolved))
    assert len(result["leg_orders"]) == 1 and "refused" in result["leg_error"]


def test_against_shares_the_greeks_carry_the_shares(service):
    _hold_shares(service, 100)
    put_only = SpreadTicket(
        underlying="XYZ", strategy="custom", expiry=EXPIRY, qty=1, legs=[TicketLeg(kind="put", strike=95, side="buy")]
    )
    hedged = put_only.model_copy(update={"with_shares": True})
    bare = asyncio.run(service.preview(put_only)).greeks
    with_stock = asyncio.run(service.preview(hedged)).greeks
    assert bare["delta"] < 0 and with_stock["delta"] == pytest.approx(bare["delta"] + 100, abs=0.01)


def test_every_payoff_leg_carries_its_entry_for_the_per_leg_curves(service):
    spread = asyncio.run(
        service.preview(_built(TicketLeg(kind="call", strike=105, side="sell"), TicketLeg(kind="call", strike=110, side="buy")))
    )
    prices = {(l.strike, l.side): l.price for l in spread.payoff.legs}
    mids = {(l.strike, l.side): l.mid for l in spread.legs}
    assert prices == mids and all(p is not None for p in prices.values())


@pytest.mark.parametrize("credit", [True, False])
def test_the_limit_goes_where_the_ticket_asks_when_it_names_no_price(service, credit):
    """The ticket's Natural button filled the field with the natural while
    the order went out at the mid; in the simulation Mid went out at the
    natural."""
    near, far = ("sell", "buy") if credit else ("buy", "sell")
    ticket = _built(TicketLeg(kind="call", strike=105.0, side=near), TicketLeg(kind="call", strike=110.0, side=far))
    mid = asyncio.run(service.preview(ticket.model_copy(update={"limit_at": "mid"})))
    natural = asyncio.run(service.preview(ticket.model_copy(update={"limit_at": "natural"})))
    assert mid.limit_price == round(mid.net_mid, 2)
    assert natural.limit_price == round(natural.net_natural, 2) != mid.limit_price
    assert natural.alpaca_limit_price == (-1 if credit else 1) * natural.limit_price
    assert asyncio.run(service.preview(ticket)).limit_price == natural.limit_price  # the simulated default
    named = ticket.model_copy(update={"limit_at": "natural", "limit_price": 0.77})
    assert asyncio.run(service.preview(named)).limit_price == 0.77
