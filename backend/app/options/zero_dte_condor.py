"""0DTE iron condors on SPY, on the same cached minute bars as the put
credit spread backtest (app.options.zero_dte, whose notes on the data hold
here too: trade prints, not quotes; delta from the IV of the print; a fixed
slippage per leg per side; cash settlement on the close, with a close
between a side's strikes counted as `pinned`).

Each day, at a fixed entry time: sell the same-day put and call nearest a
target delta, buy the wings `width` dollars further out, close all four
legs when the condor's value reaches a stop multiple of the credit (or falls
to a profit target), otherwise settle at intrinsic.

`range_guard` moves a short strike out past the day's range so far (the
low for the put, the high for the call) when the delta strike lies inside
it -- "never sell where SPY has already been today".

Each trade also records the market at entry, so filters can be judged
afterwards without a grid dimension each: the at-the-money IV, the
realised vol of SPY's minute returns since the open, their ratio as moves
to the close (`iv_rv` > 1: options priced for more movement than the
morning showed), SPY's move since the open and the day's range so far.
"""

from __future__ import annotations

import math
import statistics
from dataclasses import dataclass
from datetime import date, time
from itertools import pairwise

from app.options.payoff import bs_greeks, implied_vol
from app.options.zero_dte import MINUTES_PER_YEAR, DayBars, _atm_iv, _last, _minute


@dataclass(frozen=True)
class CondorParams:
    entry: time = time(13, 0)  # ET
    short_delta: float = 0.10  # both sides
    width: float = 2.0  # dollars between each side's strikes
    stop_mult: float | None = None  # close when the condor is worth this x the credit
    take_profit: float | None = None  # close when this share of the credit is earned
    range_guard: bool = False
    # Close all four legs at this time at their last prints instead of
    # settling (the app's same-day auto-close acts at 15:45 ET); None holds
    # to the close.
    exit_by: time | None = None
    slippage: float = 0.01  # per leg per side, per share
    fee: float = 0.03  # per contract per leg per side
    stale_minutes: int = 5
    min_credit: float = 0.05  # per share, both sides together


@dataclass
class CondorTrade:
    day: str
    spot: float
    long_put: float
    short_put: float
    short_call: float
    long_call: float
    put_delta: float
    call_delta: float
    credit: float  # per share, after slippage
    put_credit: float  # each side's part, before slippage
    call_credit: float
    exit_value: float  # per share, what closing cost (intrinsic at expiry)
    exit: str  # "stop" | "target" | "time" | "expiry"
    exit_at: str
    settle: float  # SPY's last close
    pnl: float  # dollars per condor, after slippage and fees
    pinned: bool
    entry_iv: float | None
    rv: float | None  # SPY's minute-return stdev since the open, annualised like the IV
    iv_rv: float | None
    move_open: float  # per cent
    range_open: float  # the day's high-low so far, per cent of the open


def _pick(
    chain: dict[float, dict[int, float]],
    kind: str,
    spot: float,
    minute: int,
    years: float,
    p: CondorParams,
):
    """(strike, price, delta) of the out-of-the-money contract nearest the
    target delta, with every candidate (strike -> (price, delta))."""
    cands = {}
    for strike, series in chain.items():
        if (kind == "put" and strike >= spot) or (kind == "call" and strike <= spot):
            continue
        px = _last(series, minute, p.stale_minutes)
        sigma = implied_vol(kind, px, spot, strike, years)
        if sigma is None:
            continue
        delta, _, _ = bs_greeks(kind, spot, strike, years, sigma)
        cands[strike] = (px, delta)
    if not cands:
        return None, cands
    k = min(cands, key=lambda s: abs(abs(cands[s][1]) - p.short_delta))
    return (k, *cands[k]), cands


def _realised(spot: dict[int, float], entry: int) -> float | None:
    """Stdev of SPY's one-minute log returns from the open to the entry."""
    mins = sorted(m for m in spot if m <= entry)
    rets = [
        math.log(spot[b] / spot[a])
        for a, b in pairwise(mins)
        if b - a == 1 and spot[a] > 0
    ]
    return statistics.stdev(rets) if len(rets) >= 10 else None


def simulate_condor(
    day: date, bars: DayBars, p: CondorParams, close_minute: int = 16 * 60
) -> CondorTrade | None:
    """One day's condor, or None when it does not fit (no prints, no wing,
    a credit under the minimum)."""
    calls = getattr(bars, "calls", {}) or {}
    if not bars.puts or not calls:
        return None
    entry = _minute(p.entry)
    spot = _last(bars.spot, entry, p.stale_minutes)
    if spot is None:
        return None
    years = (close_minute - entry) / MINUTES_PER_YEAR
    put, put_cands = _pick(bars.puts, "put", spot, entry, years, p)
    call, call_cands = _pick(calls, "call", spot, entry, years, p)
    if put is None or call is None:
        return None
    so_far = [v for m, v in bars.spot.items() if m <= entry]
    low, high = min(so_far), max(so_far)
    if p.range_guard:
        if put[0] >= low:
            below = [k for k in put_cands if k < low]
            if not below:
                return None
            k = max(below)
            put = (k, *put_cands[k])
        if call[0] <= high:
            above = [k for k in call_cands if k > high]
            if not above:
                return None
            k = min(above)
            call = (k, *call_cands[k])
    sp_k, sp_px, sp_d = put
    sc_k, sc_px, sc_d = call
    lp_k, lc_k = sp_k - p.width, sc_k + p.width
    lp_px = _last(bars.puts.get(lp_k, {}), entry, p.stale_minutes)
    lc_px = _last(calls.get(lc_k, {}), entry, p.stale_minutes)
    if lp_px is None or lc_px is None:
        return None
    put_credit, call_credit = sp_px - lp_px, sc_px - lc_px
    credit = put_credit + call_credit - 4 * p.slippage
    if credit < p.min_credit:
        return None

    legs = (bars.puts[sp_k], bars.puts[lp_k], calls[sc_k], calls[lc_k])
    exit_kind, exit_value, exit_minute = "expiry", None, close_minute
    last_check = min(close_minute, _minute(p.exit_by)) if p.exit_by else close_minute
    for m in range(entry + 1, last_check):
        if not any(m in s for s in legs):
            continue
        px = [_last(s, m, p.stale_minutes) for s in legs]
        if any(x is None for x in px):
            continue
        value = max(0.0, px[0] - px[1]) + max(0.0, px[2] - px[3]) + 4 * p.slippage
        if p.stop_mult is not None and value >= p.stop_mult * credit:
            exit_kind, exit_value, exit_minute = "stop", value, m
            break
        if p.take_profit is not None and value <= (1 - p.take_profit) * credit:
            exit_kind, exit_value, exit_minute = "target", value, m
            break
    if exit_value is None and last_check < close_minute:
        px = [_last(s, last_check, 30) for s in legs]
        # A wing with no print for half an hour is worth next to nothing.
        px = [x if x is not None else 0.01 for x in px]
        value = max(0.0, px[0] - px[1]) + max(0.0, px[2] - px[3]) + 4 * p.slippage
        exit_kind, exit_value, exit_minute = "time", value, last_check

    last_spot = max((m for m in bars.spot if m <= close_minute), default=None)
    settle = bars.spot[last_spot] if last_spot is not None else spot
    pinned = False
    if exit_value is None:
        put_side = max(0.0, sp_k - settle) - max(0.0, lp_k - settle)
        call_side = max(0.0, settle - sc_k) - max(0.0, settle - lc_k)
        exit_value = put_side + call_side
        pinned = lp_k < settle < sp_k or sc_k < settle < lc_k
    legs_closed = 4 if exit_kind != "expiry" else 0
    pnl = (credit - exit_value) * 100 - p.fee * (4 + legs_closed)

    iv = _atm_iv(bars, spot, entry, years, p.stale_minutes)
    rv_min = _realised(bars.spot, entry)
    rv = rv_min * math.sqrt(MINUTES_PER_YEAR) if rv_min else None
    first = bars.spot[min(bars.spot)]
    return CondorTrade(
        day=day.isoformat(),
        spot=round(spot, 2),
        long_put=lp_k,
        short_put=sp_k,
        short_call=sc_k,
        long_call=lc_k,
        put_delta=round(sp_d, 3),
        call_delta=round(sc_d, 3),
        credit=round(credit, 4),
        put_credit=round(put_credit, 4),
        call_credit=round(call_credit, 4),
        exit_value=round(exit_value, 4),
        exit=exit_kind,
        exit_at=f"{exit_minute // 60:02d}:{exit_minute % 60:02d}",
        settle=round(settle, 2),
        pnl=round(pnl, 2),
        pinned=pinned,
        entry_iv=iv,
        rv=round(rv, 4) if rv else None,
        iv_rv=round(iv / rv, 3) if iv and rv else None,
        move_open=round((spot / first - 1) * 100, 3),
        range_open=round((high - low) / first * 100, 3),
    )
