"""Small in-memory cache: TTL + stale-while-revalidate + coalescing.

The tracker fans out to slow, rate-limited upstreams (ViaggiaTreno
boards + a route build per train; iRail boards and journeys). The
same data is asked for again and again: the 30s page refresh, the
nearby fan-out and the station panel all want the same boards, and
clicking between trains re-asks for routes that were just drawn as
branches. Without caching, every one of those repeats the full
upstream fan-out from Render's single IP — slow for James, and
exactly the traffic pattern that gets the IP rate-limited.

``TTLCache.get_or_fetch(key, ttl, fetch, stale_ttl=...)``:

  * fresh (younger than ``ttl``): returned as-is. Within the
    refresh-ahead window just before expiry, a background refresh
    is kicked off so the NEXT request is fresh too — the click
    after the TTL never pays the upstream wait;
  * stale (past ``ttl``, within ``ttl + stale_ttl``): returned
    IMMEDIATELY and refreshed in the background (one coalesced
    refresh per key). This is the upfront-caching rework of
    6 Dec 2026: the end user clicked and waited whenever a TTL
    had just expired; now only a cold miss ever waits;
  * expired/missing: one leader runs ``fetch`` synchronously,
    concurrent callers coalesce onto it — N parallel requests
    for the same board/route cost ONE upstream call;
  * failures are never cached and never evict a usable stale
    entry: a failed background refresh keeps serving stale until
    the hard expiry, with a per-key backoff so a down upstream
    is not hammered by every request; a failed synchronous fetch
    re-raises in every waiter and the next call retries;
  * background refreshes are concurrency-capped globally
    (ViaggiaTreno rate-limits this IP): excess refreshes are
    skipped, stale keeps being served, a later request retries;
  * size is capped; hard-expired entries are pruned first, then
    the oldest, so memory stays bounded on the free instance.

Values are returned by reference (payloads are treated as
read-only by callers — the page and the JSON layer never mutate
them). One Render instance, plain dict + lock. Anchored/replay
keys are distinct entries, so stale-while-revalidate can never
serve a live payload for a replay moment or vice versa: the
refresh rebuilds the same key it serves.
"""
from __future__ import annotations

import threading
import time

# Background refreshes run on daemon threads; cap how many run at
# once across ALL caches so a burst of expiries cannot fan out
# into the rate-limited upstreams.
_BG_SEMAPHORE = threading.BoundedSemaphore(4)
_BG_FAIL_BACKOFF_SECONDS = 30.0


class _InFlight:
    __slots__ = ("event", "value", "error")

    def __init__(self) -> None:
        self.event = threading.Event()
        self.value = None
        self.error: BaseException | None = None


class _Entry:
    __slots__ = ("soft_expires", "hard_expires", "value")

    def __init__(self, soft_expires: float, hard_expires: float, value):
        self.soft_expires = soft_expires
        self.hard_expires = hard_expires
        self.value = value


class TTLCache:
    def __init__(self, max_entries: int = 300) -> None:
        self._max = max_entries
        self._lock = threading.Lock()
        # key -> _Entry; insertion-ordered, first key is oldest.
        self._entries: dict = {}
        self._inflight: dict = {}
        # key -> monotonic time before which no new background
        # refresh may start (failure backoff).
        self._bg_backoff_until: dict = {}
        self._stats = {"fresh": 0, "stale": 0, "miss": 0,
                       "bg_refresh": 0, "bg_failed": 0}

    # ---------------------------------------------------------- reads
    def get(self, key):
        """Fresh value for ``key``, or None (missing or soft-expired)."""
        with self._lock:
            entry = self._entries.get(key)
            if entry is not None and entry.soft_expires > time.monotonic():
                return entry.value
            return None

    def put(self, key, ttl: float, value,
            stale_ttl: float | None = None) -> None:
        now = time.monotonic()
        with self._lock:
            self._entries.pop(key, None)  # refresh insertion order
            self._entries[key] = _Entry(
                now + ttl, now + ttl + self._stale_window(ttl, stale_ttl),
                value)
            self._prune_locked()

    def stats(self) -> dict:
        with self._lock:
            return dict(self._stats, entries=len(self._entries))

    @staticmethod
    def _stale_window(ttl: float, stale_ttl: float | None) -> float:
        if stale_ttl is not None:
            return max(0.0, stale_ttl)
        # Default: serve stale for up to 4x the soft TTL beyond it
        # (boards 60s -> hard cap 5min; search 300s -> 25min).
        return ttl * 4.0

    def get_or_fetch(self, key, ttl: float, fetch,
                     stale_ttl: float | None = None,
                     should_cache=None):
        """Cached value, fetching (once, coalesced) on a cold miss.

        ``fetch`` is a zero-arg callable. ``should_cache(value)``
        may veto storing a degraded result (e.g. an empty nearby
        list from a budget-starved fan-out): it is returned to
        this caller but never cached, and a background refresh
        producing one keeps the usable stale entry instead of
        replacing it. Fresh and stale hits
        return without waiting (stale, and fresh-but-near-expiry,
        trigger a background refresh); only a missing or
        hard-expired entry waits for ``fetch``.
        """
        now = time.monotonic()
        with self._lock:
            entry = self._entries.get(key)
            if entry is not None and entry.hard_expires > now:
                if entry.soft_expires > now:
                    self._stats["fresh"] += 1
                    # Refresh-ahead: inside the last slice of the
                    # soft TTL, refresh now in the background so
                    # the next click is fresh, not stale-or-waiting.
                    ahead = min(10.0, ttl / 6.0)
                    if entry.soft_expires - now <= ahead:
                        self._maybe_bg_refresh_locked(
                            key, ttl, stale_ttl, fetch, should_cache)
                    return entry.value
                self._stats["stale"] += 1
                self._maybe_bg_refresh_locked(
                    key, ttl, stale_ttl, fetch, should_cache)
                return entry.value
            self._stats["miss"] += 1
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
            if should_cache is None or should_cache(value):
                self._store_locked(key, ttl, stale_ttl, value)
        flight.value = value
        flight.event.set()
        return value

    # ------------------------------------------------- background work
    def _maybe_bg_refresh_locked(self, key, ttl, stale_ttl, fetch,
                                 should_cache=None) -> None:
        """Start a coalesced background refresh. Caller holds lock."""
        if key in self._inflight:
            return  # a fetch/refresh for this key is already running
        if self._bg_backoff_until.get(key, 0.0) > time.monotonic():
            return  # upstream just failed; don't hammer it
        if not _BG_SEMAPHORE.acquire(blocking=False):
            return  # too many refreshes already; stale still served
        flight = _InFlight()
        self._inflight[key] = flight
        self._stats["bg_refresh"] += 1
        thread = threading.Thread(
            target=self._bg_refresh,
            args=(key, ttl, stale_ttl, fetch, flight, should_cache),
            daemon=True)
        thread.start()

    def _bg_refresh(self, key, ttl, stale_ttl, fetch, flight,
                    should_cache=None) -> None:
        try:
            value = fetch()
        except BaseException as exc:  # noqa: BLE001 — stale stays usable
            with self._lock:
                self._inflight.pop(key, None)
                self._bg_backoff_until[key] = (
                    time.monotonic() + _BG_FAIL_BACKOFF_SECONDS)
                self._stats["bg_failed"] += 1
            flight.error = exc
            flight.event.set()
            _BG_SEMAPHORE.release()
            return
        if should_cache is not None and not should_cache(value):
            # Degraded refresh (e.g. empty nearby): keep the
            # usable stale entry, back off like a failure.
            with self._lock:
                self._inflight.pop(key, None)
                self._bg_backoff_until[key] = (
                    time.monotonic() + _BG_FAIL_BACKOFF_SECONDS)
                self._stats["bg_failed"] += 1
            flight.value = value
            flight.event.set()
            _BG_SEMAPHORE.release()
            return
        with self._lock:
            self._inflight.pop(key, None)
            self._bg_backoff_until.pop(key, None)
            self._store_locked(key, ttl, stale_ttl, value)
        flight.value = value
        flight.event.set()
        _BG_SEMAPHORE.release()

    def _store_locked(self, key, ttl, stale_ttl, value) -> None:
        now = time.monotonic()
        self._entries.pop(key, None)
        self._entries[key] = _Entry(
            now + ttl, now + ttl + self._stale_window(ttl, stale_ttl),
            value)
        self._prune_locked()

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
        for key in [k for k, v in self._entries.items()
                    if v.hard_expires <= now]:
            del self._entries[key]
        while len(self._entries) > self._max:
            del self._entries[next(iter(self._entries))]
