"""The window behind a release in the chart: forecast, result, past moves."""

from datetime import date, datetime, timedelta, timezone

from app.market_data.macro_calendar import MacroEvent, chart_events_from_rows
from app.market_data.release_impact import impact, move
from app.services.market_clock import ET

UTC = timezone.utc


def _ts(day: date, hour: int, minute: int) -> int:
    return int(datetime(day.year, day.month, day.day, hour, minute, tzinfo=ET).timestamp())


# Twenty weekdays; the release comes each Wednesday at 10:30.
DAYS = [d for d in (date(2026, 11, 2) + timedelta(days=i) for i in range(28)) if d.weekday() < 5]
WEDNESDAYS = [d for d in DAYS if d.weekday() == 2]


def _event(day: date, surprise: int | None) -> MacroEvent:
    at = datetime.fromtimestamp(_ts(day, 10, 30), tz=UTC)
    return MacroEvent(day, "Crude Stocks", "x", at=at, expected="1M", actual="2M", previous="3M", surprise=surprise)


def _closes(after: dict[date, float]) -> dict[int, float]:
    """100 until 10:30, then 100.1, or what `after` says."""
    out = {}
    for day in DAYS:
        for i in range(24):  # 09:30 to 11:30
            ts = _ts(day, 9, 30) + i * 300
            out[ts] = 100.0 if ts < _ts(day, 10, 30) else after.get(day, 100.1)
    return out


EVENTS = [_event(d, s) for d, s in zip(WEDNESDAYS, (1, -1, 1, -1))]
CLOSES = _closes(dict(zip(WEDNESDAYS, (101.0, 99.0, 102.0, 98.0))))
LAST = _ts(WEDNESDAYS[3], 10, 30)


def _at(minutes: int) -> datetime:
    return datetime.fromtimestamp(LAST, tz=UTC) + timedelta(minutes=minutes)


def test_the_past_moves_are_split_by_surprise():
    found = impact(EVENTS, CLOSES, LAST, _at(35))
    [release] = found["releases"]
    assert (release["expected"], release["actual"], release["previous"], release["surprise"]) == ("1M", "2M", "3M", -1)
    # Itself is not among them.
    assert release["past"] == {"n": 3, "median": 1.0, "size": 1.0, "up": 2, "down": 1}
    assert (release["above"]["n"], release["above"]["median"]) == (2, 1.5)
    assert (release["below"]["n"], release["below"]["median"]) == (1, -1.0)
    # The days without one, the release's own left out.
    assert found["normal"] == {"n": len([d for d in DAYS if d < WEDNESDAYS[3]]) - 3, "size": 0.1}
    assert found["since"] == [{"minutes": 5, "move": -2.0}, {"minutes": 30, "move": -2.0}]


def test_nothing_is_told_before_its_time():
    found = impact(EVENTS, CLOSES, LAST, _at(-10))
    [release] = found["releases"]
    assert (release["expected"], release["actual"], release["surprise"]) == ("1M", None, None)
    assert found["since"] == []
    # Early in a replay the later releases are not there yet, nor one whose
    # hour is still running.
    second = _ts(WEDNESDAYS[1], 10, 30)
    early = impact(EVENTS, CLOSES, second, datetime.fromtimestamp(second, tz=UTC))
    assert early["releases"][0]["past"]["n"] == 1
    clicked_ahead = impact(EVENTS, CLOSES, LAST, datetime.fromtimestamp(_ts(WEDNESDAYS[2], 11, 0), tz=UTC))
    assert clicked_ahead["releases"][0]["past"]["n"] == 2


def test_a_move_needs_a_price_near_both_ends():
    t = _ts(DAYS[0], 10, 30)
    assert move(CLOSES, t, 30) is not None
    assert move({t - 3600: 100.0, t + 1500: 101.0}, t, 30) is None
    assert move({t - 600: 100.0, t + 1200: 101.0}, t, 30)  is not None


def test_too_few_days_give_no_normal():
    first = _ts(WEDNESDAYS[0], 10, 30)
    assert impact(EVENTS, CLOSES, first, datetime.fromtimestamp(first, tz=UTC))["normal"]["size"] is None


def test_the_calendar_keeps_previous_and_surprise():
    row = {"date": "2026-12-30 15:30:00", "country": "US", "event": "EIA Crude Oil Stocks Change (Dec/25)", "unit": "M"}
    [e] = chart_events_from_rows([{**row, "estimate": -0.5, "actual": 4.96, "previous": 0.828}], date(2026, 12, 30), date(2026, 12, 30))
    assert (e.previous, e.surprise, e.gap) == ("0.83M", 1, 5.46)
    [e] = chart_events_from_rows([{**row, "estimate": -0.5, "actual": None}], date(2026, 12, 30), date(2026, 12, 30))
    assert (e.previous, e.surprise) == (None, None)


def test_the_rule_counts_its_kind_and_the_gap_is_ranked():
    from dataclasses import replace

    labels, gaps = ("CPI", "PPI", "CPI", "CPI"), (0.1, -0.3, 0.2, -0.2)
    events = [replace(e, label=l, gap=g) for e, l, g in zip(EVENTS, labels, gaps)]
    [release] = impact(events, CLOSES, LAST, _at(35))["releases"]
    # Above and up, below and down, above and up: never as the rule says.
    assert release["rule"] == {"kind": "inflation", "hits": 0, "n": 3}
    # Against its own earlier ones only: 0.1 is nearer, 0.2 is not.
    assert release["gap"] == {"smaller": 1, "n": 2}
    fallen = _closes(dict(zip(WEDNESDAYS, (99.0, 99.0, 98.0))))
    assert impact(events, fallen, LAST, _at(35))["releases"][0]["rule"]["hits"] == 2
    # Below the forecast: up.
    assert release["lean"] == 1
    assert impact(events, CLOSES, LAST, _at(-10))["releases"][0]["lean"] is None
    # Not out yet: no gap told. No rule for crude.
    assert impact(events, CLOSES, LAST, _at(-10))["releases"][0]["gap"] is None
    assert impact(EVENTS, CLOSES, LAST, _at(35))["releases"][0]["rule"] is None


def test_the_line_over_the_chart_gets_the_arrow_only_with_the_result():
    from app.market_data.macro_calendar import releases_ahead

    row = {"date": "2026-12-10 13:30:00", "country": "US", "event": "Core Inflation Rate MoM (Nov)", "unit": "%", "estimate": 0.2}
    cpi = {**row, "event": "CPI (Nov)", "estimate": 300, "actual": 301}
    at = datetime(2026, 12, 10, 13, 30, tzinfo=UTC)

    def leans(actual, as_of=at):
        events = chart_events_from_rows([{**row, "actual": actual}, cpi], at.date(), at.date())
        return [r["lean"] for r in releases_ahead(events, as_of)]

    assert (leans(0.3), leans(0.1), leans(0.2)) == ([-1], [1], [None])
    assert leans(0.3, at - timedelta(minutes=1)) == [None]


def test_a_replay_asks_as_of_its_clock(monkeypatch):
    import asyncio
    from types import SimpleNamespace

    from app.market_data import release_impact as module
    from app.routers.replay import get_replay_release_impact

    async def closes_through(clients, symbol, day):
        assert (symbol, day) == ("SPY", WEDNESDAYS[3])
        return CLOSES

    class History:
        async def between(self, start, end):
            return [e for e in EVENTS if start <= e.date <= end]

    class Store:
        async def get(self, user_id):
            return {"as_of": _at(-10).isoformat()}

    monkeypatch.setattr(module, "_closes_through", closes_through)
    state = SimpleNamespace(replay_store=Store(), macro_history=History(), alpaca_clients=None)
    request = SimpleNamespace(app=SimpleNamespace(state=state))
    # An index is measured on its fund.
    found = asyncio.run(get_replay_release_impact("SPX", request, LAST, {"id": 1}))
    assert (found["symbol"], found["releases"][0]["actual"], found["releases"][0]["past"]["n"]) == ("SPY", None, 3)
