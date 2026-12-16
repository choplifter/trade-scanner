"""What a restart reuses: the universe, the fundamentals, the report dates."""

import asyncio
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from app.alpaca import universe_snapshot as snap
from app.alpaca.universe import SymbolSuggestion, Universes, UniverseSymbol
from app.core.config import Settings
from app.core.disk_cache import read_json, write_json
from app.fundamentals.cache import FundamentalsCache
from app.fundamentals.schemas import FundamentalsData
from app.market_data import earnings as earnings_module
from app.market_data.earnings import EarningsCalendar

TODAY = date(2026, 12, 16)


def _settings(**overrides) -> Settings:
    return Settings(_env_file=None, fmp_api_key="k", **overrides)


def _pool(*symbols, close=10.0):
    return {s: UniverseSymbol(s, "NYSE", close, 1e6, 1e7, True) for s in symbols}


def _snapshot(*symbols, built_on=TODAY, complete=True, close=10.0):
    return snap.UniverseSnapshot(
        built_on=built_on,
        universes=Universes(_pool(*symbols, close=close), _pool(*symbols, close=close), complete),
        all_symbols=[SymbolSuggestion(s, f"{s} Inc.", "NYSE") for s in symbols],
    )


@pytest.fixture(autouse=True)
def _clock(monkeypatch):
    monkeypatch.setattr(snap, "_today", lambda: TODAY)


def test_a_saved_universe_comes_back_as_it_was(tmp_path):
    path, kept = tmp_path / "sub" / "u.json", _snapshot("AA", "BB")
    snap.save(path, _settings(), kept)
    assert snap.load(path, _settings()) == kept


@pytest.mark.parametrize("overrides", [{"universe_max_price": 77.0}, {"alpaca_data_feed": "iex"}])
def test_other_rules_make_the_snapshot_worthless(tmp_path, overrides):
    path = tmp_path / "u.json"
    snap.save(path, _settings(alpaca_data_feed="sip"), _snapshot("AA"))
    assert snap.load(path, _settings(**{"alpaca_data_feed": "sip", **overrides})) is None


def test_old_damaged_or_missing_snapshots_are_not_used(tmp_path):
    path = tmp_path / "u.json"
    assert snap.load(path, _settings()) is None
    snap.save(path, _settings(), _snapshot("AA", built_on=TODAY - timedelta(days=6)))
    assert snap.load(path, _settings()) is None
    path.write_text("{half", encoding="utf-8")
    assert snap.load(path, _settings()) is None


def test_the_snapshot_file_holds_no_keys(tmp_path):
    path = tmp_path / "u.json"
    snap.save(path, _settings(alpaca_api_key_id="IDIDID", alpaca_api_secret_key="SECRET"), _snapshot("AA"))
    text = path.read_text(encoding="utf-8")
    assert "IDIDID" not in text and "SECRET" not in text


def test_refreshed_once_a_day_or_when_it_had_holes():
    assert not _snapshot("AA").needs_refresh(TODAY)
    assert _snapshot("AA", built_on=TODAY - timedelta(days=1)).needs_refresh(TODAY)
    assert _snapshot("AA", complete=False).needs_refresh(TODAY)


def _refresh(tmp_path, monkeypatch, old, fresh, scanner, options):
    async def build(clients, settings):
        if isinstance(fresh, Exception):
            raise fresh
        return fresh

    monkeypatch.setattr(snap, "build", build)
    return asyncio.run(snap.refresh(tmp_path / "u.json", None, _settings(), old, scanner, options))


def test_a_refresh_swaps_the_pool_in_place_and_keeps_the_movers(tmp_path, monkeypatch):
    old, fresh = _snapshot("AA", "BB"), _snapshot("BB", "CC", close=20.0)
    scanner, options = dict(old.universes.scanner), dict(old.universes.options)
    scanner.update(_pool("RUN"))  # the movers backstop
    assert _refresh(tmp_path, monkeypatch, old, fresh, scanner, options) is fresh
    assert set(scanner) == {"BB", "CC", "RUN"}
    assert scanner["BB"].prev_close == 20.0
    assert set(options) == {"BB", "CC"}
    assert snap.load(tmp_path / "u.json", _settings()) == fresh


@pytest.mark.parametrize("fresh", [RuntimeError("down"), _snapshot("AA")])
def test_a_failed_or_shrunken_refresh_changes_nothing(tmp_path, monkeypatch, fresh):
    old = _snapshot("AA", "BB")
    scanner, options = dict(old.universes.scanner), dict(old.universes.options)
    assert _refresh(tmp_path, monkeypatch, old, fresh, scanner, options) is None
    assert set(scanner) == {"AA", "BB"}
    assert not (tmp_path / "u.json").exists()


class _Fundamentals(FundamentalsCache):
    """The real cache with the network calls counted instead of made."""

    def __init__(self, *args, **kwargs):
        self.asked = []
        super().__init__(*args, **kwargs)

    async def _ensure_short_interest_file_fresh(self):
        pass

    async def _ensure_float_file_fresh(self):
        pass

    async def _refresh_one(self, symbol, semaphore):
        import time

        self.asked.append(symbol)
        self._fetched_at[symbol] = time.monotonic()
        self._data[symbol] = FundamentalsData(
            symbol=symbol, market_cap=5e9, updated_at=datetime.now(timezone.utc)
        )


def test_fundamentals_survive_a_restart_and_still_go_stale(tmp_path):
    path = tmp_path / "f.json"
    first = _Fundamentals(_settings(), None, cache_path=path)
    first._float_shares, first._float_fetched_at = {"AA": 1e6}, 0.0
    asyncio.run(first.ensure_fresh(["AA", "BB"]))

    second = _Fundamentals(_settings(), None, cache_path=path)
    asyncio.run(second.ensure_fresh(["AA", "BB", "CC"]))
    assert second.asked == ["CC"]
    assert second.get("AA").market_cap == 5e9
    assert second.float_shares("AA") == 1e6

    data = read_json(path)
    data["symbols"]["AA"]["fetched_at"] -= _settings().fundamentals_refresh_interval + 1
    write_json(path, data)
    third = _Fundamentals(_settings(), None, cache_path=path)
    asyncio.run(third.ensure_fresh(["AA", "BB"]))
    assert third.asked == ["AA"]


def test_fundamentals_of_another_shape_are_ignored(tmp_path):
    path = tmp_path / "f.json"
    write_json(path, {"symbols": {"AA": {"nope": 1}}})
    assert _Fundamentals(_settings(), None, cache_path=path).get("AA") is None


def test_report_dates_are_kept_for_the_day_without_the_failed_ones(tmp_path, monkeypatch):
    path, asked = tmp_path / "e.json", []

    async def fetch(client, api_key, symbol):
        asked.append(symbol)
        return None if symbol == "BAD" else [date(2027, 1, 20)]

    monkeypatch.setattr(earnings_module, "fetch_report_dates", fetch)
    monkeypatch.setattr(EarningsCalendar, "_keep_soon", lambda self: self._keep())

    def calendar(today=TODAY):
        return EarningsCalendar("k", today=lambda: today, client=SimpleNamespace(), cache_path=path)

    async def ask(cal):
        return [await cal.report_dates(s) for s in ("AA", "BAD")]

    assert asyncio.run(ask(calendar())) == [[date(2027, 1, 20)], []]
    asked.clear()
    assert asyncio.run(ask(calendar())) == [[date(2027, 1, 20)], []]
    assert asked == ["BAD"]
    asked.clear()
    asyncio.run(ask(calendar(TODAY + timedelta(days=1))))
    assert asked == ["AA", "BAD"]
