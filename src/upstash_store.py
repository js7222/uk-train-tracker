"""Tiny Upstash Redis store for train-tracker history snapshots.

Mirrors ~/workspace/trading-sim/src/upstash_store.py: stdlib-only,
via Upstash's HTTP REST API:
  POST {UPSTASH_REDIS_REST_URL}  body ["SET", key, value]
  POST {UPSTASH_REDIS_REST_URL}  body ["GET", key]
with Authorization: Bearer {UPSTASH_REDIS_REST_TOKEN}.

Keys: train-tracker:history:<station>:<YYYY-MM-DD>
Value: JSON list of snapshot dicts for that station/date.

Optional — the app works fully without it, using the local
data/history.jsonl file. No credentials live in this file or in the
repo; the service reads them from environment variables (set in
Render, never committed).
"""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.request

KEY_PREFIX = "train-tracker:history:"
TIMEOUT = 10


def _config():
    url = os.environ.get("UPSTASH_REDIS_REST_URL", "").rstrip("/")
    token = os.environ.get("UPSTASH_REDIS_REST_TOKEN", "")
    return url, token


def configured() -> bool:
    url, token = _config()
    return bool(url and token)


def _call(command: list) -> object:
    url, token = _config()
    if not url or not token:
        raise RuntimeError("Upstash not configured: set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN")
    req = urllib.request.Request(
        url,
        data=json.dumps(command).encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            return json.loads(resp.read().decode())
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"Upstash REST error HTTP {exc.code}: {exc.read().decode(errors='replace')[:200]}") from exc


def key_for(station: str, day: str) -> str:
    return f"{KEY_PREFIX}{station.upper()}:{day}"


def get_history(station: str, day: str) -> list | None:
    """Snapshots for one station/date from Upstash, or None if not
    set / not configured."""
    if not configured():
        return None
    result = _call(["GET", key_for(station, day)])
    value = result.get("result") if isinstance(result, dict) else None
    if not value:
        return None
    return json.loads(value)


def append_history(station: str, day: str, snapshots: list) -> None:
    """Append snapshots to the Upstash list for one station/date."""
    if not configured():
        raise RuntimeError("Upstash not configured")
    existing = get_history(station, day) or []
    existing.extend(snapshots)
    _call(["SET", key_for(station, day), json.dumps(existing)])
