"""Small JSON files that let a restart pick up where the last run left off.

Only for data the app can always fetch again (the symbol universe, company
fundamentals, report dates): a file that is missing, unreadable or of
another shape is "nothing kept", never an error. Anything that must not be
lost belongs in the database instead.
"""

import json
import logging
import os
import threading
from pathlib import Path

logger = logging.getLogger(__name__)


def read_json(path: Path | None) -> dict | None:
    if path is None:
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        logger.warning("Ignoring the unreadable cache file %s", path)
        return None
    return data if isinstance(data, dict) else None


def write_json(path: Path | None, data: dict) -> None:
    """Written beside the file and moved over it, so a restart in the middle
    of a write leaves the previous one."""
    if path is None:
        return
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        # Per thread: two writers must not share a half-written file.
        partial = path.with_name(f"{path.name}.{threading.get_ident()}.partial")
        partial.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
        os.replace(partial, path)
    except OSError:
        logger.warning("Could not write the cache file %s", path, exc_info=True)
