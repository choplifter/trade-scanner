"""The breakout study: no look-ahead, and no edge where there is none."""

import random
from datetime import date, timedelta
from types import SimpleNamespace

import numpy as np
import pytest

from app.scanners import structure_study as study
from app.services.market_clock import sessions_between

SESSIONS = sessions_between(date(2026, 9, 8), date(2026, 11, 20))


def _walk(seed: int, follow: float = 0.0) -> list:
    """5-minute bars of a random walk; `follow` carries each bar's move on."""
    rng, price, last, bars = random.Random(seed), 50.0, 0.0, []
    for opened, closed in SESSIONS.values():
        at = opened
        while at < closed:
            step = follow * last + rng.gauss(0, 0.05)
            close = price + step
            high, low = max(price, close) + abs(rng.gauss(0, 0.02)), min(price, close) - abs(rng.gauss(0, 0.02))
            bars.append(
                SimpleNamespace(timestamp=at, open=price, high=high, low=low, close=close, volume=rng.randint(900, 1100))
            )
            price, last, at = close, step, at + timedelta(minutes=5)
    return bars


def _candles(rows, day=None):
    o, h, l, c = (np.array(x, dtype=float) for x in zip(*rows))
    n = len(rows)
    return study.Candles(o, h, l, c, np.ones(n), np.array(day or [0] * n), np.arange(n))


def test_candles_count_from_the_open_and_leave_out_extended_hours():
    opened, closed = next(iter(SESSIONS.values()))
    bars = _walk(1)[:78]
    early = SimpleNamespace(timestamp=opened - timedelta(minutes=5), open=1, high=999, low=1, close=1, volume=1)
    late = SimpleNamespace(timestamp=closed, open=1, high=999, low=1, close=1, volume=1)
    c = study.to_candles([early, *bars, late], SESSIONS, 60)
    assert list(c.slot) == [0, 1, 2, 3, 4, 5, 6]
    assert c.high.max() < 900
    assert c.open[0] == bars[0].open and c.close[0] == bars[11].close
    assert c.volume[0] == sum(b.volume for b in bars[:12])


def test_the_entry_is_the_next_open_and_the_stop_wins_a_tie():
    flat = (10, 10.2, 9.8, 10)
    c = _candles([flat, (11, 12.5, 9.5, 11), (11, 11.2, 10.8, 11), (11, 11.2, 10.8, 12), flat])
    atr = np.ones(5)
    up = study.outcomes(c, atr, True, False)
    assert up["won"][0] == 0.0  # 12.5 and 9.5 in one candle, from 11
    assert up["held"][0] == pytest.approx((10 - 11) / 11 * 100)
    assert np.isnan(up["won"][3])  # one candle left


def test_an_intraday_trade_ends_with_its_session():
    rows = [(10, 10.2, 9.8, 10)] * 5 + [(50, 51, 49, 50)] * 5
    c = _candles(rows, day=[0] * 5 + [1] * 5)
    atr = np.ones(10)
    assert study.outcomes(c, atr, True, False)["held"][1] == 0
    assert study.outcomes(c, atr, True, True)["held"][1] > 100


def test_random_prices_show_no_edge_and_trending_ones_do():
    def breaks(follow):
        bars = {f"S{n}": _walk(n, follow) for n in range(6)}
        rows = study.report(study.observe(bars, SESSIONS, "5m"), "5m")
        return next(r for r in rows if r["label"] == "BOS (internal)")

    nothing, trending = breaks(0.0), breaks(0.6)
    assert nothing["signals"] > study.MIN_SIGNALS
    assert abs(nothing["t"]) < 3
    assert trending["t"] > 4
    assert trending["won"] > trending["usual_won"]


def test_signals_that_share_a_day_count_once_for_the_t_value():
    rng = random.Random(3)
    days = [{"day": d, "edge": rng.gauss(0.1, 1)} for d in range(40)]
    assert study.day_t([r for r in days for _ in range(25)]) == pytest.approx(study.day_t(days))


def test_the_page_calls_an_edge_only_when_it_is_large_and_steady():
    from app.dash_app.pages.backtest import structure_reading

    row = {"signals": 500, "t": 3.5, "edge": 0.1, "first_half": 0.1, "second_half": 0.1}
    assert structure_reading(row) == "edge"
    assert structure_reading({**row, "t": 2.5}) == "no edge"
    assert structure_reading({**row, "second_half": -0.01}) == "no edge"
    assert structure_reading({**row, "signals": 50}) == "too few"
    assert structure_reading({**row, "t": -4, "edge": -0.1, "first_half": -0.1, "second_half": -0.1}) == "works against you"
