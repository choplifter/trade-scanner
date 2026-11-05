"""How far a running screen has got, for the tab's progress bar.

A universe screen is one request that takes a minute or two (a chain per
symbol). The page names a `progress_id` when it starts one and polls
`GET /screen/progress/{id}` while it runs; this keeps the answer. In memory
and per process: a progress bar is worth nothing after a restart, and a
finished entry is kept just long enough for the last poll to see it.
"""

from __future__ import annotations

import re
import time
from dataclasses import dataclass, field

# A screen's own id, chosen by the page (a UUID); anything else is refused
# rather than stored.
ID_PATTERN = re.compile(r"^[A-Za-z0-9-]{8,64}$")
# How long a finished or abandoned entry is kept.
KEEP_SECONDS = 120.0
# Entries at most -- several tabs, a few runs each.
MAX_ENTRIES = 64


@dataclass
class Progress:
    started: float
    phase: str = "starting"
    done: int = 0
    total: int = 0
    finished: bool = False
    updated: float = field(default=0.0)

    def to_dict(self, now: float) -> dict:
        return {
            "phase": self.phase,
            "done": self.done,
            "total": self.total,
            "finished": self.finished,
            "elapsed_seconds": round(now - self.started, 1),
        }


class ScreenProgress:
    def __init__(self, now=time.monotonic) -> None:
        self._now = now
        self._entries: dict[str, Progress] = {}

    @staticmethod
    def valid(progress_id: str | None) -> bool:
        return bool(progress_id) and ID_PATTERN.match(progress_id) is not None

    def start(self, progress_id: str) -> None:
        self._prune()
        now = self._now()
        self._entries[progress_id] = Progress(started=now, updated=now)

    def update(self, progress_id: str, phase: str, done: int, total: int) -> None:
        entry = self._entries.get(progress_id)
        if entry is None:
            return
        entry.phase, entry.done, entry.total, entry.updated = phase, done, total, self._now()

    def finish(self, progress_id: str) -> None:
        entry = self._entries.get(progress_id)
        if entry is not None:
            entry.finished, entry.updated = True, self._now()

    def get(self, progress_id: str) -> dict | None:
        entry = self._entries.get(progress_id)
        return entry.to_dict(self._now()) if entry is not None else None

    def _prune(self) -> None:
        now = self._now()
        for key in [k for k, e in self._entries.items() if now - e.updated > KEEP_SECONDS]:
            del self._entries[key]
        while len(self._entries) >= MAX_ENTRIES:
            oldest = min(self._entries, key=lambda k: self._entries[k].updated)
            del self._entries[oldest]
