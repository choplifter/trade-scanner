"""Market structure detection, and that it answers as the chart's does."""

import json
from pathlib import Path

from app.market_data.structure import structure

FIXTURE = Path(__file__).resolve().parents[2] / "frontend" / "src" / "utils" / "structure.fixture.json"


def _as_the_chart(found) -> dict:
    def zone(z):
        out = {"from": z.start, "index": z.index, "high": z.high, "low": z.low, "up": z.up, "end": z.end}
        return out if z.internal is None else {**out, "internal": z.internal}

    return {
        "breaks": [
            {"index": b.index, "from": b.start, "level": b.level, "up": b.up, "choch": b.choch, "internal": b.internal}
            for b in found.breaks
        ],
        "blocks": [zone(z) for z in found.blocks],
        "gaps": [zone(z) for z in found.gaps],
        "swings": [{"index": i, "price": price, "high": high} for i, price, high in found.swings],
    }


def test_agrees_with_the_chart():
    fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
    opens, highs, lows, closes = zip(*fixture["bars"])
    found = _as_the_chart(structure(opens, highs, lows, closes, fixture["swingLength"], fixture["internalLength"]))
    expected = fixture["expected"]
    for drawn_only in ("equals", "extremes"):
        expected.pop(drawn_only)
    for swing in expected["swings"]:
        swing.pop("name")
    assert found == expected
    assert all(len(expected[key]) > 5 for key in expected)


def test_nothing_is_known_before_its_candle():
    """Cutting the future off must not change what was found before it."""
    bars = json.loads(FIXTURE.read_text(encoding="utf-8"))["bars"]
    whole = structure(*zip(*bars), 12, 4)
    for cut in (80, 150, 220):
        part = structure(*zip(*bars[:cut]), 12, 4)
        assert part.breaks == [b for b in whole.breaks if b.index < cut]
        for found, full in ((part.blocks, whole.blocks), (part.gaps, whole.gaps)):
            assert [(z.start, z.high, z.low, z.up) for z in found] == [
                (z.start, z.high, z.low, z.up) for z in full if z.index < cut
            ]
