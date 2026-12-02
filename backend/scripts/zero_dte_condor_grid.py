"""Parameter grid for 0DTE iron condors on SPY (app.options.zero_dte_condor),
offline from the cached bars (backend/.cache/zero_dte, filled by the
zero-dte-backtest endpoint, which now caches calls too). In-sample
2024-2025, out-of-sample 2026.

Writes one row per combination, and every trade of every combination to
<out>.trades.pkl so filters on the entry features (iv_rv, move_open,
range_open) can be judged afterwards without rerunning.

Usage, from backend/: .venv/Scripts/python scripts/zero_dte_condor_grid.py out.csv"""

import csv
import itertools
import math
import pickle
import statistics
import sys
from dataclasses import asdict
from datetime import date
from datetime import time as clock
from multiprocessing import Pool
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.options.zero_dte import CACHE_DIR
from app.options.zero_dte_condor import CondorParams, simulate_condor
from app.services.market_clock import sessions_between

ENTRIES = ["09:45", "10:30", "11:00", "12:00", "13:00", "14:00", "15:00"]
DELTAS = [0.05, 0.08, 0.10, 0.15, 0.20]
WIDTHS = [1.0, 2.0, 3.0, 5.0]
STOPS = [None, 2.0, 3.0]
TARGETS = [None, 0.5]
GUARDS = [False, True]

DATA = None
CLOSES = None


def init():
    global DATA, CLOSES
    files = sorted((CACHE_DIR / "SPY").glob("*.pkl"))
    DATA = []
    for f in files:
        bars = pickle.loads(f.read_bytes())
        if getattr(bars, "calls", None):
            DATA.append((date.fromisoformat(f.stem), bars))
    sess = sessions_between(DATA[0][0], DATA[-1][0])
    CLOSES = {d: sess[d][1].hour * 60 + sess[d][1].minute for d in sess}


def stats(pnls):
    n = len(pnls)
    if n < 2:
        return {"n": n, "mean": None, "t": None, "total": round(sum(pnls), 2)}
    m, s = statistics.mean(pnls), statistics.stdev(pnls)
    return {
        "n": n,
        "mean": round(m, 3),
        "t": round(m / (s / math.sqrt(n)), 2) if s > 0 else None,
        "total": round(sum(pnls), 2),
    }


def one(combo):
    entry, delta, width, stop, target, guard = combo
    hh, mm = (int(x) for x in entry.split(":"))
    p = CondorParams(
        entry=clock(hh, mm),
        short_delta=delta,
        width=width,
        stop_mult=stop,
        take_profit=target,
        range_guard=guard,
    )
    trades, off = [], 0
    for d, bars in DATA:
        if d not in CLOSES:
            continue
        t = simulate_condor(d, bars, p, CLOSES[d])
        if t is None:
            continue
        if not guard and (
            abs(abs(t.put_delta) - delta) > 0.05 or abs(t.call_delta - delta) > 0.05
        ):
            off += 1
            continue
        trades.append(t)
    pnls = [t.pnl for t in trades]
    ins = [t.pnl for t in trades if t.day < "2026"]
    oos = [t.pnl for t in trades if t.day >= "2026"]
    eq = peak = dd = 0.0
    for x in pnls:
        eq += x
        peak = max(peak, eq)
        dd = min(dd, eq - peak)
    a, i, o = stats(pnls), stats(ins), stats(oos)
    years = {
        y: round(sum(t.pnl for t in trades if t.day.startswith(y)), 2)
        for y in ("2024", "2025", "2026")
    }
    row = {
        "entry": entry,
        "delta": delta,
        "width": width,
        "stop": stop or "",
        "target": target or "",
        "guard": int(guard),
        "n": a["n"],
        "total": a["total"],
        "mean": a["mean"],
        "t": a["t"],
        "win": round(sum(x > 0 for x in pnls) / len(pnls), 3) if pnls else None,
        "worst": round(min(pnls), 2) if pnls else None,
        "max_dd": round(dd, 2),
        "y2024": years["2024"],
        "y2025": years["2025"],
        "y2026": years["2026"],
        "is_n": i["n"],
        "is_mean": i["mean"],
        "is_t": i["t"],
        "oos_n": o["n"],
        "oos_mean": o["mean"],
        "oos_t": o["t"],
        "oos_total": o["total"],
        "pinned": sum(t.pinned for t in trades),
        "off_delta": off,
        "avg_credit": round(statistics.mean(t.credit for t in trades) * 100, 2)
        if trades
        else None,
    }
    return row, [asdict(t) for t in trades]


if __name__ == "__main__":
    out_path = sys.argv[1]
    combos = list(itertools.product(ENTRIES, DELTAS, WIDTHS, STOPS, TARGETS, GUARDS))
    with Pool(initializer=init) as pool:
        results = pool.map(one, combos, chunksize=4)
    rows = [r for r, _ in results]
    with open(out_path, "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)
    trades = {tuple(c): t for c, (_, t) in zip(combos, results)}
    Path(out_path + ".trades.pkl").write_bytes(pickle.dumps(trades))
    print(f"{len(rows)} combinations -> {out_path}")
