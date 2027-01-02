"""Wicks to prices the market was not at, cut off outside the regular session."""

import asyncio
from datetime import date, timedelta
from types import SimpleNamespace

from app.market_data import stream_manager
from app.market_data.stray_prints import without_strays
from app.replay.engine import ReplayEngine
from app.services.market_clock import trading_hours_for

_BELL = trading_hours_for(date(2026, 11, 19))[0]
_CLOSES = [672.4, 672.2, 671.5, 671.2, 671.0, 670.8, 670.9, 671.1]


def _bars(start, closes=_CLOSES, step=5):
    return [
        SimpleNamespace(
            symbol="QQQ", timestamp=start + timedelta(minutes=step * i),
            open=c, high=c + 0.3, low=c - 0.3, close=c, volume=100, trade_count=5, vwap=c,
        )
        for i, c in enumerate(closes)
    ]


def test_a_stray_wick_is_cut_at_the_closes_around_it():
    bars = _bars(_BELL.replace(hour=8, minute=0))
    bars[2].low = 660.0
    out = without_strays(bars)
    assert (out[2].low, out[2].high, out[2].close, out[2].volume) == (671.2, 671.8, 671.5, 100)
    assert [a is b for a, b in zip(out, bars)].count(False) == 1
    assert bars[2].low == 660.0


def test_the_regular_session_is_left_alone():
    bars = _bars(_BELL)
    bars[2].low = 660.0
    assert without_strays(bars) == bars


def test_a_move_that_holds_is_kept():
    bars = _bars(_BELL.replace(hour=8, minute=0), [672.4, 672.2, 672.0, 661.0, 661.5, 662.0, 661.8, 661.7])
    assert without_strays(bars) == bars


def test_trimming_twice_changes_nothing():
    bars = _bars(_BELL.replace(hour=8, minute=0))
    bars[2].low, bars[5].high = 660.0, 680.0
    once = without_strays(bars)
    assert without_strays(once) == once


def test_a_minute_closing_on_the_stray_print_is_corrected():
    closes = [672.0, 672.1, 672.0, 671.9, 672.0] * 6
    closes[7] = 665.8
    out = without_strays(_bars(_BELL.replace(hour=4, minute=0), closes, step=1))
    assert min(b.low for b in out) > 671.0


def test_the_replay_judges_a_wick_by_what_the_clock_has_reached():
    """The next close must not show in the candle before it."""
    bars = _bars(_BELL.replace(hour=8, minute=0), [672.4, 672.2, 672.0, 671.9, 672.0, 672.1, 672.0, 661.0])
    bars[6].low = 660.0
    engine = ReplayEngine({"QQQ": bars}, {}, [])
    assert engine.bars_up_to("QQQ", bars[7].timestamp)[-1].low == 672.0
    assert engine.bars_up_to("QQQ", bars[7].timestamp + timedelta(minutes=5))[6].low == 660.0


def test_a_streamed_bar_is_trimmed_by_the_minutes_the_chart_loaded(monkeypatch):
    bars = _bars(_BELL.replace(hour=8, minute=0), [672.0, 672.1] * 20, step=1)
    monkeypatch.setattr(stream_manager, "cached_minutes", lambda symbol, feed: bars[:-1])
    sent = []

    async def broadcast(_channel, message):
        sent.append(message)

    manager = stream_manager.StreamManager(
        SimpleNamespace(feed="sip"), SimpleNamespace(broadcast=broadcast), max_symbols=5
    )
    bars[-1].low = 660.0
    asyncio.run(manager._on_bar(bars[-1]))
    assert sent[0]["bar"]["l"] == 672.0
