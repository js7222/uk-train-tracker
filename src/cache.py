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
  * failures are never cached as values and never evict a usable
    stale entry: a failed background refresh keeps serving stale
    until the hard expiry, with a per-key backoff so a down
    upstream is not hammered by every request; a failed
    synchronous fetch serves the last good value even past hard
    expiry (rate-limit pause: stale beats an error) and only
    re-raises when nothing was ever cached. Callers may opt into
    short NEGATIVE caching of the failure itself
    (``error_ttl``: unknown train / no-data answers are not
    re-asked upstream for a few tens of seconds) and into a
    value-dependent TTL (``ttl_for``: empty/negative results get
    a short TTL instead of the full one);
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
# Wall clock for persistence timestamps, imported directly so
# tests patching this module's ``time`` (fake monotonic clock)
# cannot break snapshot/restore ageing.
from time import time as _wall_time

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
    __slots__ = ("soft_expires", "hard_expires", "value",
                 "stored_at_wall", "soft_ttl", "hard_ttl")

    def __init__(self, soft_expires: float, hard_expires: float, value,
                 stored_at_wall: float | None = None,
                 soft_ttl: float = 0.0, hard_ttl: float = 0.0):
        self.soft_expires = soft_expires
        self.hard_expires = hard_expires
        self.value = value
        # Wall-clock store time + original lifetimes, so the entry
        # can be snapshotted to Upstash and restored after a
        # restart with its remaining soft/hard window intact
        # (src/persistent_cache.py). Monotonic expiries above stay
        # the runtime source of truth.
        self.stored_at_wall = (_wall_time() if stored_at_wall is None
                               else stored_at_wall)
        self.soft_ttl = soft_ttl
        self.hard_ttl = hard_ttl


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
        # key -> (expires_monotonic, error): short negative cache
        # of synchronous failures (opt-in via error_ttl).
        self._errors: dict = {}
        self._stats = {"fresh": 0, "stale": 0, "miss": 0,
                       "bg_refresh": 0, "bg_failed": 0}
        # Optional persistence hook (src/persistent_cache.py):
        # called with the key after every store; must be cheap and
        # never raise into the request path.
        self.on_store = None

    # ---------------------------------------------------------- reads
    def get(self, key):
        """Fresh value for ``key``, or None (missing or soft-expired)."""
        with self._lock:
            entry = self._entries.get(key)
            if entry is not None and entry.soft_expires > time.monotonic():
                return entry.value
            return None

    def peek(self, key):
        """(value, soft_expires, hard_expires) or None, any age."""
        with self._lock:
            entry = self._entries.get(key)
            if entry is None:
                return None
            return entry.value, entry.soft_expires, entry.hard_expires

    def put(self, key, ttl: float, value,
            stale_ttl: float | None = None) -> None:
        now = time.monotonic()
        stale = self._stale_window(ttl, stale_ttl)
        with self._lock:
            self._entries.pop(key, None)  # refresh insertion order
            self._entries[key] = _Entry(
                now + ttl, now + ttl + stale, value,
                soft_ttl=ttl, hard_ttl=ttl + stale)
            self._prune_locked()
        self._notify_store(key)

    def _notify_store(self, key) -> None:
        hook = self.on_store
        if hook is not None:
            try:
                hook(key)
            except Exception:  # noqa: BLE001 — persistence is best-effort
                pass

    # -------------------------------------------------- persistence
    def snapshot_entries(self) -> list:
        """[(key, stored_at_wall, soft_ttl, hard_ttl, value)]
        oldest-first, for src/persistent_cache.py."""
        with self._lock:
            return [(key, entry.stored_at_wall, entry.soft_ttl,
                     entry.hard_ttl, entry.value)
                    for key, entry in self._entries.items()
                    if entry.hard_ttl > 0]

    def restore_entries(self, entries: list) -> int:
        """Restore snapshot entries with remaining lifetimes.
        Existing (fresher, this-process) entries always win.
        Returns how many were restored."""
        now_mono = time.monotonic()
        now_wall = _wall_time()
        restored = 0
        with self._lock:
            for key, stored_at, soft_ttl, hard_ttl, value in entries:
                if key in self._entries:
                    continue
                age = now_wall - stored_at
                if age >= hard_ttl:
                    continue
                self._entries[key] = _Entry(
                    now_mono + max(0.0, soft_ttl - age),
                    now_mono + (hard_ttl - age), value,
                    stored_at_wall=stored_at, soft_ttl=soft_ttl,
                    hard_ttl=hard_ttl)
                restored += 1
            self._prune_locked()
        return restored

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
                     should_cache=None, ttl_for=None,
                     error_ttl: float = 0.0):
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
                            key, ttl, stale_ttl, fetch, should_cache,
                            ttl_for)
                    return entry.value
                self._stats["stale"] += 1
                self._maybe_bg_refresh_locked(
                    key, ttl, stale_ttl, fetch, should_cache, ttl_for)
                return entry.value
            # Negative cache: a recent synchronous failure is
            # re-raised without touching the upstream again —
            # unless a last-good value exists, which always wins.
            cached_error = self._errors.get(key)
            if cached_error is not None:
                if cached_error[0] > now and entry is None:
                    raise cached_error[1]
                if cached_error[0] <= now:
                    self._errors.pop(key, None)
            if entry is not None and \
                    self._bg_backoff_until.get(key, 0.0) > now:
                # Upstream recently failed (or is rate-limit
                # paused): serve last good, don't re-ask yet.
                self._stats["stale"] += 1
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
                if error_ttl > 0:
                    self._errors[key] = (
                        time.monotonic() + error_ttl, exc)
                stale_entry = self._entries.get(key)
                if stale_entry is not None:
                    # Last good beats an error (403/429 pause,
                    # upstream outage): serve it and back off
                    # background/sync re-asks for a while.
                    self._bg_backoff_until[key] = (
                        time.monotonic() + _BG_FAIL_BACKOFF_SECONDS)
            if stale_entry is not None:
                flight.value = stale_entry.value
                flight.event.set()
                return stale_entry.value
            flight.error = exc
            flight.event.set()
            raise
        with self._lock:
            self._inflight.pop(key, None)
            self._errors.pop(key, None)
            if should_cache is None or should_cache(value):
                eff = self._effective_ttl(ttl, ttl_for, value)
                self._store_locked(key, eff,
                                   self._effective_stale(ttl, eff,
                                                         stale_ttl),
                                   value)
        flight.value = value
        flight.event.set()
        return value

    @staticmethod
    def _effective_stale(ttl, eff_ttl, stale_ttl):
        # A negative (short-TTL) value must not inherit the full
        # stale window: empty results expire properly soon.
        if eff_ttl >= ttl:
            return stale_ttl
        cap = eff_ttl * 4.0
        return cap if stale_ttl is None else min(stale_ttl, cap)

    @staticmethod
    def _effective_ttl(ttl, ttl_for, value) -> float:
        if ttl_for is None:
            return ttl
        try:
            return max(0.0, float(ttl_for(value)))
        except Exception:  # noqa: BLE001 — TTL hint must not break fetch
            return ttl

    # ------------------------------------------------- background work
    def _maybe_bg_refresh_locked(self, key, ttl, stale_ttl, fetch,
                                 should_cache=None, ttl_for=None) -> None:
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
            args=(key, ttl, stale_ttl, fetch, flight, should_cache,
                  ttl_for),
            daemon=True)
        thread.start()

    def _bg_refresh(self, key, ttl, stale_ttl, fetch, flight,
                    should_cache=None, ttl_for=None) -> None:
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
            self._errors.pop(key, None)
            eff = self._effective_ttl(ttl, ttl_for, value)
            self._store_locked(key, eff,
                               self._effective_stale(ttl, eff, stale_ttl),
                               value)
        flight.value = value
        flight.event.set()
        _BG_SEMAPHORE.release()

    def _store_locked(self, key, ttl, stale_ttl, value) -> None:
        now = time.monotonic()
        stale = self._stale_window(ttl, stale_ttl)
        self._entries.pop(key, None)
        self._entries[key] = _Entry(
            now + ttl, now + ttl + stale, value,
            soft_ttl=ttl, hard_ttl=ttl + stale)
        self._prune_locked()
        # Caller holds the lock; the hook only marks dirty.
        self._notify_store(key)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()
            self._errors.clear()
            self._bg_backoff_until.clear()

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
