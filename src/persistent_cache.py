"""Persist in-memory TTL caches to Upstash across restarts.

Render's free instance restarts (deploy, spin-down wake, crash)
with every cache cold: the first station/train clicks then re-pull
boards, route details and searches from ViaggiaTreno & friends —
exactly the upstream spam James asked to avoid, and the slowest
possible first impression. This module snapshots the useful
TTLCache contents to the existing Upstash Redis (the trading-sim
database, eu-west-1) under ``train-tracker:cache:v1:<name>`` keys
and restores them on startup into the same SWR caches: entries
come back with their remaining soft/hard lifetimes, so a board
cached two minutes before a restart is served stale instantly
while one coalesced background refresh runs — zero upstream calls
on the restart path itself.

Design constraints:

  * Optional and fail-open. No UPSTASH_REDIS_REST_URL/TOKEN env
    vars (local dev, tests) or Upstash unreachable => memory-only,
    exactly as before. Persistence errors never break a request.
  * Write-through but DEBOUNCED: storing an entry only marks its
    cache dirty; a background thread flushes at most every
    ``flush_interval`` seconds, one SET per dirty cache. A burst
    of 50 board fetches costs one Upstash write, not 50.
  * Bounded: each snapshot is gzip+base64 JSON capped at
    ``max_bytes`` (newest entries win), with a Redis TTL so dead
    snapshots self-clean. Only JSON-serialisable keys/values are
    persisted; anything else is skipped, never fatal.
  * No secrets, no personal data: values are the same public
    timetable payloads the API serves. Credentials come from env
    vars set on Render by hand — never in code or chat.
"""
from __future__ import annotations

import base64
import gzip
import json
import os
import threading
import time
import urllib.error
import urllib.request

KEY_PREFIX = "train-tracker:cache:v1:"
SNAPSHOT_VERSION = 1
DEFAULT_MAX_BYTES = 512 * 1024
DEFAULT_REDIS_TTL_SECONDS = 24 * 3600
DEFAULT_FLUSH_INTERVAL_SECONDS = 15.0
REST_TIMEOUT_SECONDS = 10


class UpstashREST:
    """Minimal Upstash Redis REST client (stdlib only).

    Mirrors src/upstash_store.py's transport; separate because
    that module is history-specific. ``base_url``/``token``
    default to the env vars Render will carry.
    """

    def __init__(self, base_url: str | None = None,
                 token: str | None = None) -> None:
        self._url = (base_url if base_url is not None
                     else os.environ.get("UPSTASH_REDIS_REST_URL", "")
                     ).rstrip("/")
        self._token = (token if token is not None
                       else os.environ.get("UPSTASH_REDIS_REST_TOKEN", ""))

    def configured(self) -> bool:
        return bool(self._url and self._token)

    def _call(self, command: list):
        req = urllib.request.Request(
            self._url,
            data=json.dumps(command).encode(),
            headers={"Authorization": f"Bearer {self._token}",
                     "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=REST_TIMEOUT_SECONDS) as resp:
            payload = json.loads(resp.read().decode())
        if isinstance(payload, dict) and payload.get("error"):
            raise RuntimeError(f"Upstash error: {payload['error']}")
        return payload.get("result") if isinstance(payload, dict) else None

    def get(self, key: str) -> str | None:
        value = self._call(["GET", key])
        return value if isinstance(value, str) else None

    def set(self, key: str, value: str, ttl_seconds: int) -> None:
        self._call(["SET", key, value, "EX", str(int(ttl_seconds))])


def _encode_key(key):
    """JSON-safe cache key, or None if not persistable."""
    if isinstance(key, str):
        return ["s", key]
    if isinstance(key, (tuple, list)) and all(
            isinstance(part, (str, int, float, bool)) or part is None
            for part in key):
        return ["t", list(key)]
    return None


def _decode_key(encoded):
    if not isinstance(encoded, list) or len(encoded) != 2:
        return None
    tag, value = encoded
    if tag == "s" and isinstance(value, str):
        return value
    if tag == "t" and isinstance(value, list):
        return tuple(value)
    return None


def encode_snapshot(entries: list, max_bytes: int) -> str | None:
    """entries: [(key, stored_at_wall, soft_ttl, hard_ttl, value)]
    oldest-first. Returns gzip+base64 JSON within ``max_bytes``
    (newest entries kept), or None if nothing persistable."""
    rows = []
    for key, stored_at, soft_ttl, hard_ttl, value in entries:
        encoded_key = _encode_key(key)
        if encoded_key is None:
            continue
        try:
            json.dumps(value)
        except (TypeError, ValueError):
            continue
        rows.append([encoded_key, stored_at, soft_ttl, hard_ttl, value])
    while rows:
        payload = json.dumps(
            {"v": SNAPSHOT_VERSION, "saved_at": time.time(),
             "entries": rows},
            separators=(",", ":")).encode()
        packed = base64.b64encode(gzip.compress(payload)).decode()
        if len(packed) <= max_bytes:
            return packed
        # Over budget: drop the oldest quarter and retry.
        rows = rows[max(1, len(rows) // 4):]
    return None


def decode_snapshot(packed: str | None) -> list:
    """Inverse of encode_snapshot: [(key, stored_at, soft, hard,
    value)] with hard-expired entries already dropped. Any
    corruption => empty list (fail open to memory-only)."""
    if not packed:
        return []
    try:
        payload = json.loads(gzip.decompress(base64.b64decode(packed)))
        if payload.get("v") != SNAPSHOT_VERSION:
            return []
        now = time.time()
        out = []
        for encoded_key, stored_at, soft_ttl, hard_ttl, value in \
                payload.get("entries", []):
            key = _decode_key(encoded_key)
            if key is None:
                continue
            age = now - float(stored_at)
            if age >= float(hard_ttl):
                continue  # too old to serve even as stale
            out.append((key, float(stored_at), float(soft_ttl),
                        float(hard_ttl), value))
        return out
    except Exception:  # noqa: BLE001 — corrupt snapshot must not crash boot
        return []


class CachePersister:
    """Registry of TTL caches to snapshot/restore via a store.

    ``store`` needs get(key)->str|None, set(key, value, ttl) and
    configured()->bool (UpstashREST, or a fake in tests).
    """

    def __init__(self, store=None,
                 flush_interval: float = DEFAULT_FLUSH_INTERVAL_SECONDS
                 ) -> None:
        self._store = store if store is not None else UpstashREST()
        self._flush_interval = flush_interval
        self._registered: dict = {}  # name -> (cache, max_bytes, redis_ttl)
        self._dirty: set = set()
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.stats = {"loaded_entries": 0, "flushes": 0,
                      "flush_errors": 0, "load_errors": 0}

    def configured(self) -> bool:
        try:
            return bool(self._store.configured())
        except Exception:  # noqa: BLE001
            return False

    def register(self, name: str, cache,
                 max_bytes: int = DEFAULT_MAX_BYTES,
                 redis_ttl: int = DEFAULT_REDIS_TTL_SECONDS) -> None:
        """Attach persistence to a TTLCache. Safe to call when
        unconfigured: hooks stay inert (dirty marks are cheap)."""
        with self._lock:
            self._registered[name] = (cache, max_bytes, redis_ttl)
        cache.on_store = lambda _key, _name=name: self._mark_dirty(_name)

    def _mark_dirty(self, name: str) -> None:
        if not self.configured():
            return
        with self._lock:
            self._dirty.add(name)

    # ---------------------------------------------------------- load
    def load_all(self) -> int:
        """Restore every registered cache from the store.
        Returns entries restored. Never raises."""
        if not self.configured():
            return 0
        total = 0
        with self._lock:
            registered = dict(self._registered)
        for name, (cache, _max_bytes, _ttl) in registered.items():
            try:
                entries = decode_snapshot(
                    self._store.get(KEY_PREFIX + name))
            except Exception:  # noqa: BLE001 — boot must not fail
                self.stats["load_errors"] += 1
                continue
            if entries:
                total += cache.restore_entries(entries)
        self.stats["loaded_entries"] += total
        return total

    def load_all_async(self) -> None:
        """Startup restore off the request path: health checks and
        first clicks never wait on Upstash."""
        if not self.configured():
            return
        threading.Thread(target=self.load_all, daemon=True,
                         name="cache-persist-load").start()

    # --------------------------------------------------------- flush
    def flush(self) -> int:
        """Snapshot every dirty cache now. Returns caches written.
        Never raises; failed caches stay dirty for the next tick."""
        if not self.configured():
            return 0
        with self._lock:
            dirty = list(self._dirty)
            self._dirty.clear()
            registered = dict(self._registered)
        written = 0
        for name in dirty:
            if name not in registered:
                continue
            cache, max_bytes, redis_ttl = registered[name]
            try:
                packed = encode_snapshot(cache.snapshot_entries(),
                                         max_bytes)
                if packed is None:
                    continue
                self._store.set(KEY_PREFIX + name, packed, redis_ttl)
                written += 1
            except Exception:  # noqa: BLE001 — retry next tick
                self.stats["flush_errors"] += 1
                with self._lock:
                    self._dirty.add(name)
        if written:
            self.stats["flushes"] += 1
        return written

    def start(self) -> None:
        """Background debounced flusher (daemon)."""
        if not self.configured() or self._thread is not None:
            return

        def _loop() -> None:
            while not self._stop.wait(self._flush_interval):
                self.flush()

        self._thread = threading.Thread(
            target=_loop, daemon=True, name="cache-persist-flush")
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()


# Process-wide persister; modules register their caches at import
# time via register_cache() so app.py only has to load + start it.
persister = CachePersister()


def register_cache(name: str, cache, **kwargs) -> None:
    persister.register(name, cache, **kwargs)
