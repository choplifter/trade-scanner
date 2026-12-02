"""Closing same-day (0DTE) option positions shortly before the bell, so
nothing is held into expiry and nothing is assigned or exercised.

A share option is settled in shares: a short leg in the money at 16:00 is
assigned -- 100 shares per contract, some 74,000 $ on SPY -- and one that
sits on its strike is decided only after the close, while exercise
notices run until 17:30 ET (Natenberg ch. 23, "pin risk"). A long leg in
the money is exercised automatically just the same. The only sure way out
is not to hold the position at the close, which is what this loop does:
from `minutes_before` the close (15:45 ET on a normal day, 12:45 on a
half day) it sends a marketable closing order for every held position
that expires today.

Only that: a position whose legs all expire today. A calendar or diagonal
(a later long leg) is the trader's own construction and is left alone,
and so is a cash-settled index (SPX, XSP), which has nothing to assign. A
long position whose legs are worth less than MIN_LONG_VALUE is left to
expire -- out of the money it lapses, and selling it would cost more than
it brings.

Each user switches it on per account with the `options:zeroDteAutoClose`
preference; without one, paper is on and live off.
"""

import asyncio
import json
import logging
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta

from app.alpaca.client import AlpacaClients
from app.core.config import Settings
from app.options.chain_fetch import ChainCache
from app.options.index_spot import is_index
from app.options.models import CloseLeg, CloseSpreadRequest
from app.options.positions import SpreadGroup
from app.services.market_clock import ET, trading_hours_for
from app.trading.errors import CloseAlreadyWorking
from app.trading.guards import LIVE_CONFIRMATION

logger = logging.getLogger(__name__)

PREF_KEY = "options:zeroDteAutoClose"
DEFAULT_ACCOUNTS = {"paper": True, "live": False}
MINUTES_BEFORE_CLOSE = 15
CHECK_INTERVAL_SECONDS = 20.0
# A position that keeps failing to get its close out is given up on for
# the day after this many tries, rather than retried every tick to 16:00.
MAX_ATTEMPTS = 5
# Per share. A long leg worth less than this is not sold: it is out of the
# money and lapses, or so close to it that the spread costs more.
MIN_LONG_VALUE = 0.05


def enabled_accounts(prefs: dict | None) -> dict[str, bool]:
    """{account: on} from a user's stored preferences. The browser stores
    the value as the string localStorage holds, so it may arrive as JSON
    text rather than an object; anything unreadable means the defaults."""
    raw = (prefs or {}).get(PREF_KEY)
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            raw = None
    out = dict(DEFAULT_ACCOUNTS)
    if isinstance(raw, dict):
        for account in out:
            if isinstance(raw.get(account), bool):
                out[account] = raw[account]
    return out


def close_window(now: datetime, minutes_before: int = MINUTES_BEFORE_CLOSE) -> tuple[datetime, datetime] | None:
    """(start, close) in ET of today's closing window, or None on a day
    without a session. The close is the exchange's own, so a half day
    closes its window at 13:00."""
    hours = trading_hours_for(now.astimezone(ET).date())
    if hours is None:
        return None
    _open, market_close = hours
    return market_close - timedelta(minutes=minutes_before), market_close


def in_close_window(now: datetime, minutes_before: int = MINUTES_BEFORE_CLOSE) -> bool:
    window = close_window(now, minutes_before)
    return window is not None and window[0] <= now.astimezone(ET) < window[1]


def to_close(group: SpreadGroup, today: date) -> list[CloseLeg] | None:
    """The legs to close for `group`, or None when it is not a same-day
    position this loop closes (see the module docstring)."""
    legs = [leg for leg in group.legs if leg.kind in ("call", "put")]
    if not legs or is_index(group.underlying):
        return None
    if any(leg.expiry != today for leg in legs):
        return None
    if not any(leg.qty < 0 for leg in legs) and not any(
        (leg.current_price or 0.0) >= MIN_LONG_VALUE for leg in legs
    ):
        return None
    return [CloseLeg(symbol=leg.symbol, qty=leg.qty) for leg in legs]


@dataclass
class _Day:
    """What has been done today, so a working close is not sent twice."""

    day: date | None = None
    done: set = field(default_factory=set)
    attempts: dict = field(default_factory=dict)

    def roll(self, today: date) -> None:
        if self.day != today:
            self.day, self.done, self.attempts = today, set(), {}


async def close_expiring(service, account_key: tuple, today: date, state: _Day) -> list[dict]:
    """One pass over one account: send a close for each same-day position
    not already handled today. Returns what was sent, for the log and the
    tests."""
    sent: list[dict] = []
    for group in await service.spreads():
        legs = to_close(group, today)
        if legs is None:
            continue
        key = (*account_key, tuple(sorted(leg.symbol for leg in legs)))
        if key in state.done or state.attempts.get(key, 0) >= MAX_ATTEMPTS:
            continue
        qty = min(abs(leg.qty) for leg in legs)
        try:
            order = await service.close_spread(
                CloseSpreadRequest(legs=legs, qty=qty), confirm=LIVE_CONFIRMATION, marketable=True
            )
        except CloseAlreadyWorking:
            # Closed by hand, or by a trigger, a moment ago: it is in hand.
            state.done.add(key)
            continue
        except Exception:
            state.attempts[key] = state.attempts.get(key, 0) + 1
            logger.exception(
                "0DTE auto-close of %s on %s failed (attempt %d)",
                group.underlying, account_key, state.attempts[key],
            )
            continue
        state.done.add(key)
        sent.append({"underlying": group.underlying, "legs": [leg.symbol for leg in legs], "qty": qty, "order": order})
        logger.info(
            "0DTE auto-close: %d x %s (%s) on %s, order %s",
            qty, group.underlying, "/".join(leg.symbol for leg in legs), account_key, (order or {}).get("id"),
        )
    return sent


async def run_zero_dte_close_loop(
    clients: AlpacaClients,
    settings: Settings,
    chain_cache: ChainCache,
    engine,
    *,
    resolver=None,
    user_store=None,
    prefs_store=None,
    now=lambda: datetime.now(ET),
) -> None:
    # Imported here: monitor imports the options service, which the app
    # builds after this module is loaded.
    from app.options.monitor import _service_for

    state = _Day()
    while True:
        try:
            current = now()
            if settings.has_credentials and in_close_window(current):
                today = current.astimezone(ET).date()
                state.roll(today)
                users = await user_store.list_users() if user_store is not None else [None]
                for user in users:
                    prefs = await prefs_store.all(int(user["id"])) if prefs_store is not None and user else {}
                    for account, on in enabled_accounts(prefs).items():
                        if not on:
                            continue
                        service = await _service_for(clients, settings, engine, chain_cache, resolver, user, account)
                        if service is None:
                            continue
                        user_id = int(user["id"]) if user else 0
                        try:
                            await close_expiring(service, (user_id, account), today, state)
                        except Exception:
                            logger.exception("0DTE auto-close pass failed for user %s on %s", user_id, account)
        except Exception:
            logger.exception("0DTE auto-close tick failed")
        await asyncio.sleep(CHECK_INTERVAL_SECONDS)
