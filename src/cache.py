"""Small in-memory TTL cache with in-flight request coalescing.

The tracker fans out to slow, rate-limited upstreams (ViaggiaTreno
boards + a route build per train; iRail boards and journeys). The
same data is asked for again and again: the 30s page refresh, the
nearby fan-out and the station panel all want the same boards, and
clicking between trains re-asks for routes that were just drawn as
branches. Without caching, every one of those repeats the full
upstream fan-out from Render's single IP — slow for James, and
exactly the traffic pattern that gets the IP rate-limited.

``TTLCache.get_or_fetch(key, ttl, fetch)``:

  * a fresh entry (younger than ``ttl`` seconds) is returned as-is;
  * concurrent calls for the same key coalesce: one leader runs
    ``fetch``, the rest wait for its result — N parallel requests
    for the same board/route cost ONE upstream call;
  * failures are never cached: the leader's exception is re-raised
    in every waiter, and the next call retries upstream;
  * size is capped; expired entries are pruned first, then the
    oldest, so memory stays bounded on the free instance.

Values are returned by reference (payloads are treated as
read-only by callers — the page and the JSON layer never mutate
them). One Render instance, plain dict + lock.
"""
from __future__ import annotations

import threading
import time


class _InFlight:
    __slots__ = ("event", "value", "error")

    def __init__(self) -> None:
        self.event = threading.Event()
        self.value = None
        self.error: BaseException | None = None


class TTLCache:
    def __init__(self, max_entries: int = 300) -> None:
        self._max = max_entries
        self._lock = threading.Lock()
        # key -> (expires_at_monotonic, value); insertion-ordered,
        # so the first key is the oldest.
        self._entries: dict = {}
        self._inflight: dict = {}

    def get(self, key):
        """Fresh value for ``key``, or None (missing or expired)."""
        with self._lock:
            entry = self._entries.get(key)
            if entry is not None and entry[0] > time.monotonic():
                return entry[1]
            return None

    def put(self, key, ttl: float, value) -> None:
        with self._lock:
            self._entries.pop(key, None)  # refresh insertion order
            self._entries[key] = (time.monotonic() + ttl, value)
            self._prune_locked()

    def get_or_fetch(self, key, ttl: float, fetch):
        """Cached value, fetching (once, coalesced) on a miss.

        ``fetch`` is a zero-arg callable. Its result is cached for
        ``ttl`` seconds; its exception propagates to this caller
        and to every concurrent waiter, and is not cached.
        """
        hit = self.get(key)
        if hit is not None:
            return hit
        with self._lock:
            # Re-check under the lock: another thread may have
            # stored a fresh entry, or be fetching already.
            entry = self._entries.get(key)
            if entry is not None and entry[0] > time.monotonic():
                return entry[1]
            flight = self._inflight.get(key)
            if flight is None:
                flight = _InFlight()
                self._inflight[key] = flight
                leader = True
            else:
                leader = False
        if not leader:
            flight.event.wait()
            if flight.error is not None:
                raise flight.error
            return flight.value
        try:
            value = fetch()
        except BaseException as exc:  # noqa: BLE001 — share with waiters
            with self._lock:
                self._inflight.pop(key, None)
            flight.error = exc
            flight.event.set()
            raise
        with self._lock:
            self._inflight.pop(key, None)
            self._entries.pop(key, None)
            self._entries[key] = (time.monotonic() + ttl, value)
            self._prune_locked()
        flight.value = value
        flight.event.set()
        return value

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()

    def __len__(self) -> int:
        with self._lock:
            return len(self._entries)

    def _prune_locked(self) -> None:
        if len(self._entries) <= self._max:
            return
        now = time.monotonic()
        for key in [k for k, v in self._entries.items() if v[0] <= now]:
            del self._entries[key]
        while len(self._entries) > self._max:
            del self._entries[next(iter(self._entries))]
