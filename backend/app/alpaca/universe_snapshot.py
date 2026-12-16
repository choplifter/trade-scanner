"""The last built universe, kept on disk so a restart can start from it.

Building it means the full asset list and forty days of daily bars for some
12,700 symbols: the larger half of a startup, for pools that barely change
from one day to the next. A restart uses the kept pools at once and, when
they are not from today, builds new ones behind the running app.
"""

import asyncio
import logging
from dataclasses import asdict, dataclass
from datetime import date, datetime
from pathlib import Path

from app.alpaca.client import AlpacaClients
from app.alpaca.universe import (
    SymbolSuggestion,
    Universes,
    UniverseSymbol,
    _fetch_active_equity_assets,
    build_universes,
    suggestions_from_assets,
)
from app.core.config import Settings
from app.core.disk_cache import read_json, write_json
from app.services.market_clock import ET

logger = logging.getLogger(__name__)

# Bumped when the stored shape or the meaning of a field changes.
_VERSION = 1
# Older than this and the pools are built before the app starts, as they
# were before this file existed: long enough for a holiday weekend.
_MAX_AGE_DAYS = 5
# A rebuild that comes back this much smaller than what is in use lost
# batches on the way; the pools in use are the better ones.
_MIN_REBUILD_SHARE = 0.8


@dataclass
class UniverseSnapshot:
    built_on: date
    universes: Universes
    all_symbols: list[SymbolSuggestion]

    def needs_refresh(self, today: date) -> bool:
        return self.built_on != today or not self.universes.complete


def _today() -> date:
    return datetime.now(ET).date()


def _rules(settings: Settings) -> dict:
    """The settings that decide who is in a pool. A change to any of them
    makes the kept pools answers to another question."""
    return {
        key: value
        for key, value in settings.model_dump(mode="json").items()
        # The feed too: the volume thresholds are measured on it.
        if "universe" in key or key == "alpaca_data_feed"
    }


def load(path: Path, settings: Settings) -> UniverseSnapshot | None:
    data = read_json(path)
    if data is None or data.get("version") != _VERSION or data.get("rules") != _rules(settings):
        return None
    try:
        snapshot = UniverseSnapshot(
            built_on=date.fromisoformat(data["built_on"]),
            universes=Universes(
                scanner={row["symbol"]: UniverseSymbol(**row) for row in data["scanner"]},
                options={row["symbol"]: UniverseSymbol(**row) for row in data["options"]},
                complete=bool(data["complete"]),
            ),
            all_symbols=[SymbolSuggestion(*row) for row in data["all_symbols"]],
        )
    except (KeyError, TypeError, ValueError):
        logger.warning("Ignoring the universe snapshot: not the expected shape")
        return None
    if not snapshot.universes.scanner or (_today() - snapshot.built_on).days > _MAX_AGE_DAYS:
        return None
    return snapshot


def save(path: Path, settings: Settings, snapshot: UniverseSnapshot) -> None:
    write_json(
        path,
        {
            "version": _VERSION,
            "rules": _rules(settings),
            "built_on": snapshot.built_on.isoformat(),
            "complete": snapshot.universes.complete,
            "scanner": [asdict(u) for u in snapshot.universes.scanner.values()],
            "options": [asdict(u) for u in snapshot.universes.options.values()],
            "all_symbols": [[s.symbol, s.name, s.exchange] for s in snapshot.all_symbols],
        },
    )


async def build(clients: AlpacaClients, settings: Settings) -> UniverseSnapshot:
    """Both pools and the autocomplete list, from one fetch of the assets."""
    built_on = _today()
    assets = await asyncio.to_thread(_fetch_active_equity_assets, clients)
    return UniverseSnapshot(
        built_on=built_on,
        universes=await build_universes(clients, settings, assets),
        all_symbols=suggestions_from_assets(assets),
    )


def replace_pool(current: dict[str, UniverseSymbol], old: set[str], new: dict[str, UniverseSymbol]) -> None:
    """Swap the pool's built members for the new ones, in the same dict: the
    scanner engine, the app state and the analytics pages all hold it.
    Symbols that are not in `old` were added since by the movers backstop
    and stay."""
    for symbol in old - new.keys():
        current.pop(symbol, None)
    current.update(new)


async def refresh(
    path: Path,
    clients: AlpacaClients,
    settings: Settings,
    snapshot: UniverseSnapshot,
    scanner: dict[str, UniverseSymbol],
    options: dict[str, UniverseSymbol],
) -> UniverseSnapshot | None:
    """Build anew, put the result into the two pools in use, and keep it.
    None, with the pools untouched, when the build failed or lost too much."""
    try:
        fresh = await build(clients, settings)
    except Exception:
        logger.exception("Universe refresh failed -- keeping the one from %s", snapshot.built_on)
        return None
    for name, old, new in (
        ("scanner", snapshot.universes.scanner, fresh.universes.scanner),
        ("options", snapshot.universes.options, fresh.universes.options),
    ):
        if len(new) < _MIN_REBUILD_SHARE * len(old):
            logger.warning(
                "Universe refresh found only %d %s symbols against %d -- keeping the one from %s",
                len(new), name, len(old), snapshot.built_on,
            )
            return None
    replace_pool(scanner, set(snapshot.universes.scanner), fresh.universes.scanner)
    replace_pool(options, set(snapshot.universes.options), fresh.universes.options)
    await asyncio.to_thread(save, path, settings, fresh)
    logger.info("Universe refreshed behind the running app")
    return fresh
