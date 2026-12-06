"""In-memory ring-buffer debug log (James 14:25, 6 Dec 2026).

Last 200 events: upstream calls/errors, cache, persistence.
NEVER log secrets: callers pass host/path only, and log_event
scrubs anything that looks like a token/key/password value.
Served by GET /api/debug; no persistence, resets on restart.
"""
from __future__ import annotations

import re
import threading
import time
from collections import deque

MAX_EVENTS = 200
_events: deque = deque(maxlen=MAX_EVENTS)
_lock = threading.Lock()
_started = time.time()
_counts: dict = {}          # kind -> count
_upstream: dict = {}        # host -> {calls, errors, last_error, last_ms}
_SECRET_RE = re.compile(
    r"(?i)(token|key|secret|password|authorization|apikey|api_key)"
    r"([=: ]+)[^\s,&\"']+")


def _scrub(text) -> str:
    text = re.sub(r"(?i)bearer\s+[^\s,&\"']+", "Bearer [redacted]",
                  str(text))
    return _SECRET_RE.sub(r"\1\2[redacted]", text)[:300]


def log_event(kind: str, message: str, **fields) -> None:
    event = {"ts": round(time.time(), 3), "kind": str(kind),
             "message": _scrub(message)}
    for k, v in fields.items():
        if k.lower() in ("token", "key", "secret", "password",
                         "authorization", "api_key", "apikey"):
            continue
        event[k] = _scrub(v) if isinstance(v, str) else v
    with _lock:
        _events.append(event)
        _counts[kind] = _counts.get(kind, 0) + 1


def upstream_call(host: str, path: str, ms: float,
                  status=None, error: str | None = None) -> None:
    with _lock:
        u = _upstream.setdefault(host, {"calls": 0, "errors": 0,
                                        "last_error": None,
                                        "last_ms": None})
        u["calls"] += 1
        u["last_ms"] = round(ms)
        if error:
            u["errors"] += 1
            u["last_error"] = _scrub(error)
    log_event("upstream_error" if error else "upstream",
              f"{host}{path}", ms=round(ms), status=status,
              **({"error": error} if error else {}))


def snapshot(cache_stats: dict | None = None,
             persistence: dict | None = None) -> dict:
    with _lock:
        return {
            "ok": True,
            "uptime_seconds": round(time.time() - _started),
            "event_counts": dict(_counts),
            "upstream": {h: dict(u) for h, u in _upstream.items()},
            "cache": cache_stats or {},
            "persistence": persistence or {},
            "recent_log": list(_events)[-100:],
        }


def clear() -> None:
    with _lock:
        _events.clear()
        _counts.clear()
        _upstream.clear()
