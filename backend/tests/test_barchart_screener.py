"""Barchart's screener exports: the header read by position (its "Type"
repeats), each leg's side from its price column, the shape classified and
turned into a ticket, and only export-shaped names accepted."""

from datetime import date

import pytest

from app.options.barchart_screener import classify, is_screener_export, Leg, parse, ticket_for

CONDOR = '''Symbol,Price~,"Exp Date",DTE,"Leg1 Strike",Type,Ask1,"Leg2 Strike",Type,Bid2,"Leg3 Strike",Type,Bid3,"Leg4 Strike",Type,Ask4,BE+,BE-,"Max Profit","Max Loss",Risk/Reward,"IV Rank","Loss Prob"
NVDA,233.95,2026-11-20,48,170.00,Put,0.51,185.00,Put,0.92,305.00,Call,0.26,320.00,Call,0.15,305.52,184.48,0.52,14.48,"27.85 to 1",10.84%,4.8%
MU,"1,074.89",2026-10-16,13,800.00,Put,0.57,850.00,Put,0.77,"1,250.00",Call,3.65,"1,300.00",Call,2.14,1251.71,848.29,1.71,48.29,"28.24 to 1",0.00%,5.1%
BAD,10,not-a-date,13,1,Put,1,2,Put,1,3,Call,1,4,Call,1,1,1,1,1,"1 to 1",1%,1%
"Downloaded from Barchart.com as of 10-03-2026 02:13am CDT"
'''

VERTICAL = '''Symbol,Price~,"Exp Date",DTE,"Leg1 Strike",Type,Ask1,"Leg2 Strike",Type,Bid2,BE,"Max Profit","Max Loss","Loss Prob"
XLF,50.10,2026-11-20,45,46.00,Put,0.20,48.00,Put,0.55,47.65,0.35,1.65,22.0%
'''


def test_a_condor_export_is_read_leg_by_leg_and_the_trailer_and_bad_lines_are_left_out():
    rows, problems = parse(CONDOR)
    assert [r.symbol for r in rows] == ["NVDA", "MU"]
    nvda = rows[0]
    assert [(l.kind, l.side, l.strike) for l in nvda.legs] == [
        ("put", "buy", 170.0), ("put", "sell", 185.0), ("call", "sell", 305.0), ("call", "buy", 320.0),
    ]
    assert nvda.strategy == "iron_condor" and nvda.net == pytest.approx(0.52)  # 0.92 + 0.26 - 0.51 - 0.15
    assert nvda.loss_prob == pytest.approx(0.048) and nvda.iv_rank == pytest.approx(10.84)
    assert rows[1].legs[3].strike == 1300.0, "thousands separators"
    assert any("expiry" in p for p in problems) and not any("Downloaded" in p for p in problems)


def test_the_condor_becomes_the_widgets_ticket():
    ticket = ticket_for(parse(CONDOR)[0][0])
    assert ticket == {
        "underlying": "NVDA", "strategy": "iron_condor", "expiry": "2026-11-20", "qty": 1,
        "put_long_strike": 170.0, "put_short_strike": 185.0, "call_short_strike": 305.0, "call_long_strike": 320.0,
    }


def test_a_two_leg_export_is_a_vertical():
    rows, _ = parse(VERTICAL)
    assert rows[0].strategy == "bull_put" and rows[0].net == pytest.approx(0.35)
    assert ticket_for(rows[0])["long_strike"] == 46.0 and ticket_for(rows[0])["short_strike"] == 48.0


def test_shapes_we_do_not_trade_get_no_ticket():
    odd = [Leg(100, "put", "sell", 1.0), Leg(105, "call", "sell", 1.0)]  # a short strangle
    assert classify(odd) is None
    assert classify([Leg(100, "call", "sell", 2.0), Leg(105, "call", "buy", 1.0)]) == "bear_call"


def test_only_export_shaped_names_are_accepted():
    assert is_screener_export("short-iron-condor-option-screener-10-03-2026.csv")
    assert is_screener_export("short-iron-condor-option-screener-iron-condor-1-10-06-2026.csv")
    assert not is_screener_export("../secrets.csv")
    assert not is_screener_export("spy_options-overview-history-10-03-2026.csv")
    assert not is_screener_export("Packliste.xlsx")


def test_a_file_that_is_not_a_spread_screener_says_so():
    rows, problems = parse("Symbol,Name,Latest\nAAPL,Apple,333\n")
    assert rows == [] and "not a spread screener export" in problems[0]


def test_enrich_fetches_each_chain_once_and_notes_rows_past_the_budget():
    import asyncio
    import math

    from app.options.barchart_screener import enrich
    from app.options.chain import Chain, LegQuote, StrikeRow

    expiry = date(2026, 11, 20)

    def quote(kind, k, spot=230.0, iv=0.35):
        t = 45 / 365
        sd = iv * math.sqrt(t)
        d1 = (math.log(spot / k) + 0.5 * sd * sd) / sd
        n = lambda x: 0.5 * (1 + math.erf(x / math.sqrt(2)))  # noqa: E731
        delta = n(d1) if kind == "call" else n(d1) - 1
        return LegQuote(symbol=f"{kind}{k}", strike=k, kind=kind, expiry=expiry, bid=1.0, ask=1.1, mid=1.05, last=1.0,
                        bid_size=1, ask_size=1, delta=delta, gamma=0.0, theta=0.0, iv=iv, open_interest=10, tradable=True)

    class Service:
        def __init__(self):
            self.calls = []

        async def chain(self, symbol, exp, width=0.10):
            self.calls.append(symbol)
            self.widths = getattr(self, "widths", []) + [width]
            rows = [StrikeRow(strike=k, call=quote("call", k), put=quote("put", k)) for k in range(150, 330, 5)]
            return Chain(underlying=symbol, expiry=exp, spot=230.0, feed="opra", as_of=None, rows=rows)

    text = CONDOR.split("BAD,")[0]  # NVDA and MU rows
    rows, _ = parse(text + "NVDA,233.95,2026-11-20,48,175.00,Put,0.6,190.00,Put,1.1,300.00,Call,0.4,315.00,Call,0.2,1,1,0.7,14.3,\"20 to 1\",10%,6%\n")
    service = Service()
    out = asyncio.run(enrich(rows, service, today=date(2026, 10, 6), limit=10, max_chains=1))

    assert service.calls == ["NVDA"], "two NVDA rows share one chain; MU is past the budget of one"
    # NVDA's wings at 170 and 320 around 234: 27 % out, so the 50 % band.
    assert service.widths == [0.50]
    nvda = [r for r in out if r["symbol"] == "NVDA"]
    assert len(nvda) == 2 and all("expected_value" in r["ours"] for r in nvda)
    mu = next(r for r in out if r["symbol"] == "MU")
    assert "not checked" in mu["ours"]["note"]


def test_the_export_says_what_session_its_prices_are_from():
    from app.options.barchart_screener import export_date

    assert export_date(CONDOR) == date(2026, 10, 3)
    assert export_date("Symbol,Exp Date\n") is None


def test_our_figures_are_priced_at_todays_natural_for_the_same_strikes():
    from app.options.barchart_screener import natural_net
    from app.options.chain import Chain, LegQuote, StrikeRow

    def q(kind, k, bid, ask):
        return LegQuote(symbol=f"{kind}{k}", strike=k, kind=kind, expiry=date(2026, 11, 20), bid=bid, ask=ask, mid=(bid + ask) / 2,
                        last=bid, bid_size=1, ask_size=1, delta=None, gamma=None, theta=None, iv=0.3, open_interest=1, tradable=True)

    rows = [StrikeRow(170.0, None, q("put", 170.0, 0.40, 0.45)), StrikeRow(185.0, None, q("put", 185.0, 0.80, 0.86)),
            StrikeRow(305.0, q("call", 305.0, 0.20, 0.24), None), StrikeRow(320.0, q("call", 320.0, 0.10, 0.13), None)]
    chain = Chain(underlying="NVDA", expiry=date(2026, 11, 20), spot=233.0, feed="opra", as_of=None, rows=rows)
    nvda = parse(CONDOR)[0][0]
    # Sold at the bids (0.80 + 0.20), bought at the asks (0.45 + 0.13).
    assert natural_net(nvda, chain) == pytest.approx(0.42)
    chain.rows = rows[:3]
    assert natural_net(nvda, chain) is None, "a leg missing from today's chain"


def test_ev_at_realised_vol_rewards_selling_into_a_quiet_tape(monkeypatch):
    """The same condor at the same price: on a stock that has barely moved
    the realised-vol EV is well above the one on a stock that swings --
    the edge a screen for implied over realised is after."""
    import asyncio
    import math
    from datetime import datetime, timedelta, timezone

    import app.market_data.bars as bars_module
    from app.options.barchart_screener import enrich
    from app.options.chain import Chain, LegQuote, StrikeRow

    expiry = date(2026, 11, 20)
    today = date(2026, 10, 6)

    def quote(kind, k, spot=230.0, iv=0.35):
        return LegQuote(symbol=f"{kind}{k}", strike=k, kind=kind, expiry=expiry, bid=1.0, ask=1.05, mid=1.02, last=1.0,
                        bid_size=1, ask_size=1, delta=None, gamma=None, theta=None, iv=iv, open_interest=10, tradable=True)

    class Service:
        async def chain(self, symbol, exp, width=0.10):
            rows = [StrikeRow(strike=k, call=quote("call", k), put=quote("put", k)) for k in range(150, 330, 5)]
            return Chain(underlying=symbol, expiry=exp, spot=230.0, feed="opra", as_of=None, rows=rows)

    class Bar:
        def __init__(self, ts, close):
            self.timestamp, self.close = ts, close

    def tape(daily):
        start = datetime(2025, 9, 1, 4, tzinfo=timezone.utc)
        out, price = [], 230.0
        for i in range(300):
            price *= math.exp(daily * (1 if i % 2 else -1))
            out.append(Bar(start + timedelta(days=i), price))
        return out

    rows, _ = parse(CONDOR.split("MU,")[0])  # the NVDA condor alone
    results = {}
    for label, daily in (("quiet", 0.004), ("wild", 0.03)):
        async def fake(clients, symbols, lookback_days=14, _d=daily):
            return {s: tape(_d) for s in symbols}

        monkeypatch.setattr(bars_module, "get_daily_bars_multi", fake)
        out = asyncio.run(enrich(rows, Service(), today=today, limit=1, clients=object()))
        results[label] = out[0]["ours"]
    assert results["quiet"]["rv_forecast"] < results["wild"]["rv_forecast"]
    assert results["quiet"]["expected_value_rv"] > results["wild"]["expected_value_rv"] + 50


def test_a_bull_put_export_is_checked_against_todays_chain_like_a_condor():
    import asyncio

    from app.options.barchart_screener import enrich
    from app.options.chain import Chain, LegQuote, StrikeRow

    expiry = date(2026, 11, 20)

    def q(kind, k, bid, ask):
        return LegQuote(symbol=f"{kind}{k}", strike=k, kind=kind, expiry=expiry, bid=bid, ask=ask, mid=(bid + ask) / 2,
                        last=bid, bid_size=1, ask_size=1, delta=None, gamma=None, theta=None, iv=0.25, open_interest=10, tradable=True)

    class Service:
        async def chain(self, symbol, exp, width=0.10):
            rows = [StrikeRow(float(k), q("call", float(k), 1.0, 1.05), q("put", float(k), max(0.01, (52 - k) * 0.1), max(0.02, (52 - k) * 0.1 + 0.03)))
                    for k in range(40, 60)]
            return Chain(underlying=symbol, expiry=exp, spot=50.10, feed="opra", as_of=None, rows=rows)

    rows, _ = parse(VERTICAL)
    out = asyncio.run(enrich(rows, Service(), today=date(2026, 10, 6), limit=5))
    ours = out[0]["ours"]
    assert out[0]["strategy"] == "bull_put"
    # Sold the 48 put at its bid, bought the 46 at its ask.
    assert ours["net_now"] is not None and ours["priced_at"] == "today"
    assert "expected_value" in ours and "loss_prob_skew" in ours


def test_barcharts_vertical_screener_files_are_accepted():
    assert is_screener_export("short-put-vertical-spread-option-screener-10-09-2026.csv")
    assert is_screener_export("bull-put-spread-screener-10-09-2026 (1).csv")


# Barchart's real bull put export layout (checked 2026-10-10): Leg1 is the
# sold put, priced at its bid; Leg2 the bought one at its ask.
BULL_PUT_EXPORT = '''Symbol,Price~,"Exp Date",DTE,"Leg1 Strike",Type,Bid1,"Leg2 Strike",Type,Ask2,BE,BE%,"Max Profit","Max Loss","Max Profit%",Risk/Reward,"IV Rank","Loss Prob"
XYZ,26.50,2026-11-20,41,24.00,Put,0.80,22.00,Put,0.35,23.55,-11.13%,0.45,1.55,+29.03%,"3.44 to 1",80.04%,28.0%
"Downloaded from Barchart.com as of 10-10-2026 12:01am CDT"
'''


def test_barcharts_real_bull_put_layout_reads_the_sold_leg_first():
    rows, problems = parse(BULL_PUT_EXPORT)
    assert problems == [] and len(rows) == 1
    row = rows[0]
    assert [(l.side, l.strike) for l in row.legs] == [("sell", 24.0), ("buy", 22.0)]
    assert row.strategy == "bull_put" and row.net == pytest.approx(0.45)
    assert row.loss_prob == pytest.approx(0.28) and row.iv_rank == pytest.approx(80.04)
    assert ticket_for(row)["short_strike"] == 24.0 and ticket_for(row)["long_strike"] == 22.0
    assert is_screener_export("bull-put-spread-option-screener-bot-bull-put-10-10-2026.csv")


# --- the screen's verdict on an imported row -----------------------------------


def _condor_row():
    from datetime import date

    from app.options.barchart_screener import Leg, ScreenRow

    legs = [Leg(14.0, "put", "buy", 0.06), Leg(14.5, "put", "sell", 0.10), Leg(16.0, "call", "sell", 0.26), Leg(16.5, "call", "buy", 0.15)]
    return ScreenRow("NU", 15.56, date(2026, 10, 16), 10, legs, 16.15, 14.35, 0.15, 0.35, 65.6, 0.44)


def test_the_verdict_passes_only_when_every_known_check_does():
    from app.options.barchart_screener import checks_for

    row = _condor_row()
    good = {"worst_quote": 0.08, "expected_value": 4.0, "expected_value_rv": 12.0, "earnings_inside": False}
    checks = checks_for(good, row, 0.15)
    assert {c["key"]: c["passed"] for c in checks} == {
        "quote": True, "ev": True, "ev_rv": True, "earnings": True, "credit_to_width": True,
    }, "0.15 on half a point of width is 30 %"
    wide = checks_for({**good, "worst_quote": 0.4}, row, 0.15)
    assert next(c for c in wide if c["key"] == "quote")["passed"] is False
    unknown = checks_for({**good, "worst_quote": None, "expected_value_rv": None}, row, 0.15)
    assert {c["key"]: c["passed"] for c in unknown}["ev_rv"] is None, "not known is left out, not failed"


def test_the_widest_wing_is_the_risk_of_the_structure():
    from app.options.barchart_screener import widest_wing

    assert widest_wing(_condor_row()) == 0.5


def test_the_optimizer_precheck_stops_a_row_the_optimizer_would_turn_away():
    """Optimize on an import row is offered only where the Optimizer would
    keep Barchart's structure: priced at the mid the right way round, and
    within its cross rules."""
    from app.options.barchart_screener import optimizer_precheck
    from app.options.chain import Chain, LegQuote, StrikeRow

    expiry = date(2026, 11, 20)

    def q(kind, k, bid, ask):
        return LegQuote(symbol=f"{kind}{k}", strike=k, kind=kind, expiry=expiry, bid=bid, ask=ask, mid=(bid + ask) / 2,
                        last=bid, bid_size=1, ask_size=1, delta=None, gamma=None, theta=None, iv=0.3, open_interest=1, tradable=True)

    def chain(far_put):
        rows = [StrikeRow(170.0, None, far_put), StrikeRow(185.0, None, q("put", 185.0, 0.80, 0.86)),
                StrikeRow(305.0, q("call", 305.0, 0.20, 0.24), None), StrikeRow(320.0, q("call", 320.0, 0.10, 0.13), None)]
        return Chain(underlying="NVDA", expiry=expiry, spot=233.0, feed="opra", as_of=None, rows=rows)

    nvda = parse(CONDOR)[0][0]
    before = date(2026, 11, 1)
    assert optimizer_precheck(nvda, chain(q("put", 170.0, 0.40, 0.45)), before) == {"go": True, "reason": None}

    wide = optimizer_precheck(nvda, chain(q("put", 170.0, 0.10, 0.80)), before)
    assert not wide["go"] and "to cross" in wide["reason"]

    unquoted = optimizer_precheck(nvda, chain(q("put", 170.0, 0.0, 0.0)), before)
    assert not unquoted["go"] and "170 put" in unquoted["reason"]

    assert optimizer_precheck(nvda, chain(q("put", 170.0, 0.40, 0.45)), date(2026, 11, 21))["reason"] == "expired"
