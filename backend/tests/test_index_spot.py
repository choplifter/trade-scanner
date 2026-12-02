"""An index level read from its own options (app.options.index_spot), and
the two places an index's second root (SPXW) has to be understood."""

import asyncio
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from app.options import index_spot as mod
from app.options.chain import ContractMeta, build_chain_rows
from app.options.chain_fetch import near_width
from app.options.occ import format_occ, parse_occ

# Anchored to the clock, like every dated test here.
EXPIRY = datetime.now(timezone.utc).date() + timedelta(days=16)


@dataclass
class _Quote:
    bid_price: float | None
    ask_price: float | None


@dataclass
class _Snap:
    latest_quote: _Quote | None
    latest_trade: object | None = None


def _snap(mid: float, half_spread: float = 0.1) -> _Snap:
    return _Snap(_Quote(mid - half_spread, mid + half_spread))


def _expiry_at(level: float, root: str = "SPXW", strikes=range(7400, 7535, 5)) -> dict:
    """One expiry's snapshots with every strike priced off `level`: the
    intrinsic value plus the same time value on both sides, so parity holds
    exactly."""
    out = {}
    for strike in strikes:
        time_value = max(20.0 - abs(level - strike) * 0.2, 0.5)
        out[format_occ(root, EXPIRY, "call", strike)] = _snap(max(level - strike, 0) + time_value)
        out[format_occ(root, EXPIRY, "put", strike)] = _snap(max(strike - level, 0) + time_value)
    return out


def test_parity_recovers_the_level_between_two_strikes():
    assert mod.parity_level(_expiry_at(7465.12)) == 7465.12


def test_a_one_sided_strike_is_not_a_pair():
    snapshots = _expiry_at(7465.12)
    for symbol in list(snapshots):
        if parse_occ(symbol).kind == "put":
            snapshots[symbol] = _Snap(_Quote(0.0, 1.0))
    assert mod.parity_level(snapshots) is None


def test_monthly_and_weekly_roots_are_not_paired_with_each_other():
    """A third Friday: the AM-settled monthly prices a different forward.
    Its calls against the weekly's puts would land somewhere in between."""
    calls_of_one = {s: v for s, v in _expiry_at(7400.0, root="SPX").items() if parse_occ(s).kind == "call"}
    puts_of_other = {s: v for s, v in _expiry_at(7465.0, root="SPXW").items() if parse_occ(s).kind == "put"}
    assert mod.parity_level({**calls_of_one, **puts_of_other}) is None


class _Options:
    def __init__(self, snapshots: dict) -> None:
        self.snapshots = snapshots
        self.requests = []

    def get_option_chain(self, request):
        self.requests.append(request)
        low, high = request.strike_price_gte, request.strike_price_lte
        # Keyed by root, as the data API is: SPX does not answer for SPXW.
        return {
            s: v for s, v in self.snapshots.items()
            if parse_occ(s).root == request.underlying_symbol
            and (low is None or parse_occ(s).strike >= low) and (high is None or parse_occ(s).strike <= high)
        }


def _clients(snapshots: dict) -> SimpleNamespace:
    return SimpleNamespace(options=_Options(snapshots), options_feed="opra")


def test_the_level_is_cached_then_refreshed_from_a_band_around_it(monkeypatch):
    monkeypatch.setattr(mod, "_cache", {})
    monkeypatch.setattr(mod, "_locks", {})
    clients = _clients(_expiry_at(7465.12))
    clock = [100.0]

    async def run():
        first = await mod.index_spot(clients, "spx", now=lambda: clock[0])
        again = await mod.index_spot(clients, "SPX", now=lambda: clock[0])
        clock[0] += mod.SPOT_TTL_SECONDS + 1
        later = await mod.index_spot(clients, "SPX", now=lambda: clock[0])
        return first, again, later

    assert asyncio.run(run()) == (7465.12, 7465.12, 7465.12)
    requests = clients.options.requests
    # Two reads (the middle one was the cache), each asking both roots: the
    # dailies answer under SPXW only.
    assert [r.underlying_symbol for r in requests] == ["SPX", "SPXW", "SPX", "SPXW"]
    assert all(r.strike_price_gte is None for r in requests[:2])
    assert all(r.strike_price_gte is not None and r.strike_price_lte is not None for r in requests[2:])


def test_no_option_market_means_no_level(monkeypatch):
    monkeypatch.setattr(mod, "_cache", {})
    monkeypatch.setattr(mod, "_locks", {})
    assert asyncio.run(mod.index_spot(_clients({}), "SPX")) is None


def test_only_the_index_underliers_are_indices():
    assert mod.is_index("spx") and mod.is_index("XSP")
    assert not mod.is_index("SPY") and not mod.is_index("VIX")


def test_a_weekly_root_belongs_to_its_index():
    parsed = parse_occ("SPXW261116C07465000")
    assert parsed.root == "SPXW" and parsed.underlying == "SPX" and parsed.strike == 7465.0
    assert parse_occ("SPX261120P07400000").underlying == "SPX"


def _meta(root: str, kind: str, strike: float) -> ContractMeta:
    return ContractMeta(
        symbol=format_occ(root, EXPIRY, kind, strike), underlying="SPX", root=root, expiry=EXPIRY,
        kind=kind, strike=strike, open_interest=1, tradable=True, close_price=None,
    )


def test_a_strike_listed_under_both_roots_shows_the_weekly_whichever_comes_first():
    monthly, weekly = _meta("SPX", "call", 7465), _meta("SPXW", "call", 7465)
    for order in ([monthly, weekly], [weekly, monthly]):
        rows = build_chain_rows({m.symbol: m for m in order}, {}, EXPIRY)
        assert [r.call.symbol for r in rows] == [weekly.symbol]


def test_an_index_strip_is_fetched_at_half_the_band():
    assert near_width("SPX", 0.10) == 0.05
    assert near_width("SPY", 0.10) == 0.10


def test_an_index_trades_under_two_roots_and_a_share_under_one():
    from app.options.occ import option_roots

    assert option_roots("spx") == ["SPX", "SPXW"]
    assert option_roots("XSP") == ["XSP"]
    assert option_roots("SPY") == ["SPY"]


def test_the_search_offers_the_index_before_the_etfs_named_after_it():
    from app.alpaca.universe import SymbolSuggestion
    from app.routers.symbols import search_symbols

    app_state = SimpleNamespace(
        all_symbols=[
            SymbolSuggestion("SPXC", "SPX Technologies, Inc.", "NYSE"),
            SymbolSuggestion("SPXL", "Direxion Daily S&P 500 Bull 3x ETF", "ARCA"),
        ],
        universe={},
    )
    request = SimpleNamespace(app=SimpleNamespace(state=app_state))
    found = asyncio.run(search_symbols("spx", request))["matches"]
    assert [m["symbol"] for m in found] == ["SPX", "SPXC", "SPXL"]
    assert found[0]["exchange"] == "INDEX"
    assert [m["symbol"] for m in asyncio.run(search_symbols("xs", request))["matches"]] == ["XSP"]
    assert [m["symbol"] for m in asyncio.run(search_symbols("SPXL", request))["matches"]] == ["SPXL"]
