from datetime import date, datetime, timedelta

import numpy as np
import pytest

from app.scanners.stocks_in_play_study import (
    WINDOW, _gone_symbols, _without_doubles, Daily, DayCache, Pick, eligible, fetch_bars, fetch_half_spread, fetch_worst, replay, select, summarise, unclear, with_cost,
)

DAY = date(2026, 12, 8)


def pick(o=100.0, h=101.0, l=99.5, c=100.8, atr=5.0, day=DAY, rank=0):
    return Pick(day, "AAA", rank, 3.0, atr, (o, h, l, c, 1000))


def minutes(*candles):
    return np.array([(5 + i, *c) for i, c in enumerate(candles)], dtype=np.float32)


def test_a_rising_candle_is_bought_at_its_high_and_held_to_the_bell():
    t = replay(pick(), minutes((100.8, 100.9, 100.7, 100.9), (100.9, 101.2, 100.9, 101.1), (101.1, 103, 101, 103)))
    assert (t.side, t.minute, t.entry, t.exit, t.stopped) == (1, 6, 101, 103, False)
    assert t.r == pytest.approx(4)  # the stop is 10 % of a $5 ATR away


def test_a_falling_candle_is_sold_at_its_low():
    t = replay(pick(c=99.6), minutes((99.6, 99.7, 99.4, 99.45), (99.45, 100.1, 99.4, 100)))
    assert (t.side, t.entry, t.exit, t.stopped) == (-1, 99.5, 100.0, True)
    assert t.r == pytest.approx(-1)


def test_no_trade_without_a_direction_or_a_break():
    assert replay(pick(c=100.0), minutes((100, 105, 100, 105))) is None
    assert replay(pick(), minutes((100, 100.9, 99, 100))) is None
    assert replay(pick(), None) is None


def test_gaps_fill_at_the_open_on_both_ends():
    t = replay(pick(), minutes((102, 102.2, 101.9, 102), (100, 100.5, 99, 100)))
    assert (t.entry, t.exit) == (102, 100) and t.r == pytest.approx(-4)


def test_only_an_entry_minute_that_could_go_either_way_is_looked_up():
    bars = minutes((100.2, 101.3, 100.1, 101.2), (101.2, 102, 101.1, 102))
    assert unclear(pick(), bars) == 5
    assert replay(pick(), bars).stopped
    assert replay(pick(), bars, worst=100.9).exit == 102
    assert replay(pick(), bars, worst=100.4).stopped
    # Opened beyond the level: the low came after the fill for certain.
    assert unclear(pick(), minutes((101.1, 101.3, 100.1, 101.2))) is None
    # Stopped a minute later: nothing unclear about that.
    assert unclear(pick(), minutes((100.8, 101.3, 100.8, 101.2), (101.2, 101.2, 100, 100))) is None


def test_the_worst_price_counts_from_the_fill_on_and_skips_odd_lots():
    prints = [(100.1, []), (101.2, ["I"]), (101.0, ["@"]), (100.8, ["@"]), (100.0, ["@", "I"]), (101.4, [])]

    class Client:
        feed = type("F", (), {"value": "sip"})

        def get(self, path, _params):
            assert path == "/stocks/trades"
            return {"trades": {"AAA": [{"p": p, "c": c} for p, c in prints]}}

    Client.data = Client()
    assert fetch_worst(Client, pick(), datetime(2026, 12, 8).astimezone()) == 100.8
    prints = [(100.1, []), (99.5, []), (99.9, []), (99.2, [])]
    assert fetch_worst(Client, pick(c=99.6), datetime(2026, 12, 8).astimezone()) == 99.9


def test_cost_is_charged_on_both_sides_and_size_is_capped():
    t = replay(pick(), minutes((101, 101.2, 101, 101), (101, 101, 101, 101)))
    assert with_cost(t, 10).r == pytest.approx(-202 * 0.001 / 0.5)
    # Half a dollar on 101 would take twice the slot to lose 1 %; a tenth of that, twenty times.
    assert with_cost(t, 10).ret == pytest.approx(0.01 / (0.5 / 101) * -0.202 / 101)
    tight = replay(pick(atr=0.5), minutes((101, 101.2, 101, 101.2)))
    assert tight.ret == pytest.approx(4 * 0.2 / 101)


def daily(symbols=1, sessions=40, split_at=None):
    days = [DAY + timedelta(days=i) for i in range(sessions)]
    flat = np.ones((symbols, sessions))
    factor = flat.copy()
    if split_at is not None:
        factor[:, :split_at] = 10.0  # ten for one
    return Daily([f"S{i}" for i in range(symbols)], days, flat * 20, flat * 21, flat * 19, flat * 20, flat * 2e6, factor)


def test_eligibility_looks_only_at_the_sessions_before():
    d = daily()
    d.volume[0, 30] = 1e9
    d.high[0, 30] = 90
    mask, atr = eligible(d)
    assert not mask[0, :WINDOW + 1].any() and mask[0, WINDOW + 1 :].all()
    assert atr[0, 30] == pytest.approx(2) and atr[0, 31] > 6


def test_a_split_is_seen_in_the_days_own_prices():
    d = daily(split_at=30)
    mask, atr = eligible(d)
    assert atr[0, 29] == pytest.approx(20) and atr[0, 30] == pytest.approx(2)
    assert not mask[0, 29]  # 200,000 shares a day before it
    assert mask[0, 30]


def test_ranking_by_relative_volume_in_todays_shares(tmp_path):
    d = daily(symbols=3, sessions=16, split_at=15)
    cache = DayCache(tmp_path, "first")
    for i, day in enumerate(d.days):
        last = i == 15
        # S0 trades twice its usual once the split is counted, S1 half, S2 five times.
        for s, volume in (("S0", 2000 if last else 100), ("S1", 500 if last else 100), ("S2", 5000 if last else 100)):
            cache.load(day)[s] = (20, 21, 19, 20.5, volume)
    mask = np.zeros((3, 16), dtype=bool)
    mask[:, 15] = True
    played, drawn = select(d, mask, np.full((3, 16), 2.0), cache)
    assert [(p.symbol, p.rank, round(p.relative_volume, 2)) for p in played] == [("S2", 0, 5.0), ("S0", 1, 2.0)]
    assert sorted(p.symbol for p in drawn) == ["S0", "S1", "S2"]


def test_the_cache_asks_once_and_remembers_the_empty_answer(tmp_path):
    asked = []

    def fetch(day, symbols):
        asked.append(symbols)
        return {"A": 1}

    for _ in range(2):
        cache = DayCache(tmp_path, "x")
        cache.fill({DAY: ["A", "B"]}, fetch, "x")
        assert cache.load(DAY) == {"A": 1, "B": None}
    assert asked == [["A", "B"]]


def test_pages_are_followed_to_the_end():
    class Client:
        feed = type("F", (), {"value": "sip"})
        pages = [{"bars": {"A": [1]}, "next_page_token": "n"}, {"bars": {"A": [2]}, "next_page_token": None}]

        def get(self, _path, params):
            return self.pages[1 if params.get("page_token") == "n" else 0]

    Client.data = Client()
    now = datetime(2026, 12, 8).astimezone()
    assert list(fetch_bars(Client, ["A"], "1Min", now, now, "raw")) == [("A", [1]), ("A", [2])]


def test_days_without_a_trade_count_in_the_yearly_figure():
    won = replay(pick(), minutes((101, 101.5, 101, 101.5)))
    one = summarise([won], [DAY], "x", slots=1)
    two = summarise([won], [DAY, DAY + timedelta(days=1)], "x", slots=1)
    assert one["avg_r"] == two["avg_r"] == pytest.approx(1)
    assert two["yearly"] < one["yearly"]


def test_a_renamed_stock_counts_once_under_the_ticker_with_the_longer_history():
    def rows(closes, volumes):
        return np.array([closes, closes, closes, closes, volumes], dtype=float)

    nan = np.nan
    new = rows([10, 11, 12, 13], [1e6, 2e6, 3e6, 4e6])
    old = rows([20, 22, 24, nan], [5e5, 1e6, 1.5e6, nan])  # adjusted for no later split
    other = rows([5, 6, 7, nan], [1e6, 1e6, 1e6, nan])
    assert sorted(_without_doubles({"OLD": old, "NEW": new, "GONE": other})) == ["GONE", "NEW"]


def test_tickers_that_ended_come_from_the_corporate_actions():
    class Client:
        def get(self, _path, params):
            if "page_token" in params:
                return {"corporate_actions": {"worthless_removals": [{"symbol": "BUST"}]}}
            return {"next_page_token": "n", "corporate_actions": {
                "cash_mergers": [{"acquiree_symbol": "SPLK", "acquirer_symbol": "CSCO"}],
                "name_changes": [{"old_symbol": "SAVE", "new_symbol": "SAVEQ"}, {"old_symbol": "FUND", "new_symbol": "ETFX"}],
            }}

    Client.corporate_actions = Client()
    assert _gone_symbols(Client, DAY, {"ETFX"}) - {""} == {"SPLK", "SAVE", "BUST"}


def test_half_the_spread_in_basis_points_of_the_first_quote():
    def client(**quote):
        class Client:
            feed = type("F", (), {"value": "sip"})

            def get(self, path, params):
                assert (path, params["limit"]) == ("/stocks/quotes", 1)
                return {"quotes": {"AAA": [quote]}, "next_page_token": "more"}

        Client.data = Client()
        return Client

    now = datetime(2026, 12, 8).astimezone()
    assert fetch_half_spread(client(bp=99.95, ap=100.05), "AAA", now) == pytest.approx(5)
    assert fetch_half_spread(client(bp=0, ap=100.05), "AAA", now) is None
