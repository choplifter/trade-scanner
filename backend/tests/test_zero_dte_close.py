"""Same-day option positions closed before the bell (app.options.expiry_close)."""

import asyncio
from datetime import date, datetime, timedelta

from app.options.expiry_close import (
    MAX_ATTEMPTS,
    _Day,
    close_expiring,
    close_window,
    enabled_accounts,
    in_close_window,
    to_close,
)
from app.options.occ import format_occ
from app.options.positions import SpreadGroup, SpreadPositionLeg
from app.services.market_clock import ET, next_trading_day, trading_hours_for
from app.trading.errors import CloseAlreadyWorking

# A real session day, found from the clock rather than written down, and
# one with the normal 16:00 close.
_DAY = next_trading_day(datetime.now(ET).date())
while trading_hours_for(_DAY)[1].hour != 16:
    _DAY = next_trading_day(_DAY)
TODAY = _DAY
LATER = TODAY + timedelta(days=7)


def _leg(kind, strike, qty, expiry=TODAY, price=1.0, underlying="SPY"):
    return SpreadPositionLeg(
        symbol=format_occ(underlying, expiry, kind, strike), kind=kind, strike=strike, qty=qty,
        avg_entry_price=1.0, current_price=price, market_value=0.0, unrealized_pl=0.0, cost_basis=0.0,
        expiry=expiry, root=underlying,
    )


def _group(*legs, underlying="SPY"):
    return SpreadGroup(
        id="g", underlying=underlying, root=underlying, expiry=min(l.expiry for l in legs), dte=0,
        strategy="custom", qty=min(abs(l.qty) for l in legs), legs=list(legs),
    )


def test_a_same_day_credit_spread_is_closed_whole():
    group = _group(_leg("put", 740, -2), _leg("put", 735, 2))
    legs = to_close(group, TODAY)
    assert [(l.symbol, l.qty) for l in legs] == [(group.legs[0].symbol, -2), (group.legs[1].symbol, 2)]


def test_only_positions_expiring_today_are_touched():
    assert to_close(_group(_leg("put", 740, -1, expiry=LATER), _leg("put", 735, 1, expiry=LATER)), TODAY) is None


def test_a_calendar_with_a_later_long_leg_is_left_alone():
    assert to_close(_group(_leg("call", 750, -1), _leg("call", 750, 1, expiry=LATER)), TODAY) is None


def test_a_cash_settled_index_has_nothing_to_assign():
    group = _group(_leg("put", 7400, -1, underlying="SPX"), _leg("put", 7395, 1, underlying="SPX"), underlying="SPX")
    assert to_close(group, TODAY) is None


def test_a_worthless_long_lapses_and_a_valuable_one_is_sold():
    assert to_close(_group(_leg("call", 760, 1, price=0.02)), TODAY) is None
    assert to_close(_group(_leg("call", 730, 1, price=9.5)), TODAY) is not None


def test_a_short_leg_is_closed_however_cheap():
    assert to_close(_group(_leg("call", 760, -1, price=0.01)), TODAY) is not None


def test_the_window_is_the_last_fifteen_minutes_of_the_session():
    start, close = close_window(datetime(TODAY.year, TODAY.month, TODAY.day, 12, tzinfo=ET))
    assert (start.hour, start.minute, close.hour) == (15, 45, 16)
    at = lambda h, m: datetime(TODAY.year, TODAY.month, TODAY.day, h, m, tzinfo=ET)
    assert not in_close_window(at(15, 44))
    assert in_close_window(at(15, 45)) and in_close_window(at(15, 59))
    assert not in_close_window(at(16, 0))


def test_a_day_without_a_session_has_no_window():
    saturday = TODAY + timedelta(days=(5 - TODAY.weekday()) % 7)
    assert close_window(datetime(saturday.year, saturday.month, saturday.day, 15, 50, tzinfo=ET)) is None


def test_paper_is_on_and_live_off_unless_the_user_says_otherwise():
    assert enabled_accounts({}) == {"paper": True, "live": False}
    # The browser stores the localStorage string, so it arrives as JSON text.
    assert enabled_accounts({"options:zeroDteAutoClose": '{"paper": false, "live": true}'}) == {
        "paper": False, "live": True,
    }
    assert enabled_accounts({"options:zeroDteAutoClose": "not json"}) == {"paper": True, "live": False}


class _Service:
    def __init__(self, groups, fail=None):
        self.groups = groups
        self.fail = fail
        self.closed = []

    async def spreads(self):
        return self.groups

    async def close_spread(self, req, confirm=None, *, marketable=False):
        assert marketable and confirm == "LIVE"
        if self.fail is not None:
            raise self.fail
        self.closed.append(([l.symbol for l in req.legs], req.qty))
        return {"id": f"o{len(self.closed)}"}


def test_a_close_is_sent_once_a_day_and_not_again_while_it_works():
    service = _Service([_group(_leg("put", 740, -3), _leg("put", 735, 3)), _group(_leg("put", 700, -1, expiry=LATER))])
    state = _Day()
    state.roll(TODAY)
    first = asyncio.run(close_expiring(service, (1, "paper"), TODAY, state))
    again = asyncio.run(close_expiring(service, (1, "paper"), TODAY, state))
    assert [s["qty"] for s in first] == [3] and again == []
    assert len(service.closed) == 1
    state.roll(TODAY + timedelta(days=1))
    assert not state.done


def test_a_close_already_working_counts_as_handled():
    service = _Service([_group(_leg("put", 740, -1), _leg("put", 735, 1))], fail=CloseAlreadyWorking("working", []))
    state = _Day()
    state.roll(TODAY)
    assert asyncio.run(close_expiring(service, (1, "paper"), TODAY, state)) == []
    assert len(state.done) == 1


def test_a_failing_close_is_retried_then_given_up_for_the_day():
    service = _Service([_group(_leg("put", 740, -1), _leg("put", 735, 1))], fail=RuntimeError("broker down"))
    state = _Day()
    state.roll(TODAY)
    for _ in range(MAX_ATTEMPTS + 2):
        asyncio.run(close_expiring(service, (1, "paper"), TODAY, state))
    assert list(state.attempts.values()) == [MAX_ATTEMPTS]
