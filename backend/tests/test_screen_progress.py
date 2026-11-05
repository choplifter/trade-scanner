"""The screen's progress bar: what a poll sees while a screen runs, and that
the store neither grows without bound nor accepts any id it is handed."""

import asyncio

from app.options.screen_progress import KEEP_SECONDS, MAX_ENTRIES, ScreenProgress
from app.options.screener import ScreenRequest
from tests.test_options_screener import _Service, _chain, _closes


def test_a_poll_sees_the_phase_the_count_and_the_end():
    clock = {"t": 100.0}
    store = ScreenProgress(now=lambda: clock["t"])
    store.start("a1b2c3d4-0000")
    store.update("a1b2c3d4-0000", "chains", 37, 100)
    clock["t"] = 112.5
    assert store.get("a1b2c3d4-0000") == {
        "phase": "chains",
        "done": 37,
        "total": 100,
        "finished": False,
        "elapsed_seconds": 12.5,
    }
    store.finish("a1b2c3d4-0000")
    assert store.get("a1b2c3d4-0000")["finished"] is True


def test_an_id_that_is_not_a_plain_token_is_refused():
    assert ScreenProgress.valid("6f1c2b8e-5d9a-4c1e-9b7a-1f2e3d4c5b6a")
    assert not ScreenProgress.valid(None)
    assert not ScreenProgress.valid("short")
    assert not ScreenProgress.valid("../../etc/passwd-xxxx")


def test_old_entries_go_and_the_store_stays_bounded():
    clock = {"t": 0.0}
    store = ScreenProgress(now=lambda: clock["t"])
    store.start("old-entry-1")
    clock["t"] = KEEP_SECONDS + 1
    store.start("new-entry-1")
    assert store.get("old-entry-1") is None
    for i in range(MAX_ENTRIES + 10):
        store.start(f"entry-{i:04d}")
    assert len(store._entries) <= MAX_ENTRIES


def test_the_screen_reports_bars_then_every_chain_priced():
    seen = []
    service = _Service({"A": _chain(spot=100.0), "B": _chain(spot=100.0)})

    import app.market_data.bars as bars_module
    from app.options.screener import screen_underlyings
    from tests.test_options_screener import TODAY

    async def bars(clients, symbols, lookback_days=45):
        return {s: [type("B", (), {"close": c})() for c in _closes(0.01)] for s in symbols}

    original = bars_module.get_daily_bars_multi
    bars_module.get_daily_bars_multi = bars
    try:
        asyncio.run(
            screen_underlyings(
                service,
                object(),
                ScreenRequest(symbols=["A", "B"]),
                today=TODAY,
                progress=lambda phase, done, total: seen.append((phase, done, total)),
            )
        )
    finally:
        bars_module.get_daily_bars_multi = original
    assert seen[0] == ("bars", 0, 2)
    assert seen[-1] == ("chains", 2, 2)
    assert [d for p, d, _t in seen if p == "chains"] == [0, 1, 2]


def test_a_progress_callback_that_fails_does_not_fail_the_screen():
    service = _Service({"A": _chain(spot=100.0)})

    def broken(*_args):
        raise RuntimeError("poller gone")

    import app.market_data.bars as bars_module
    from app.options.screener import screen_underlyings
    from tests.test_options_screener import TODAY

    async def bars(clients, symbols, lookback_days=45):
        return {}

    original = bars_module.get_daily_bars_multi
    bars_module.get_daily_bars_multi = bars
    try:
        body = asyncio.run(
            screen_underlyings(service, object(), ScreenRequest(symbols=["A"]), today=TODAY, progress=broken)
        )
    finally:
        bars_module.get_daily_bars_multi = original
    assert len(body["rows"]) == 1
