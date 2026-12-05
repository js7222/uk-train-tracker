"""History store: every board fetch records a snapshot per service.

Snapshot:
  {fetched_at, station, service_id, uid, operator, destination,
   scheduled, expected, platform, status, delay_minutes, cancelled}

Local storage is data/history.jsonl (one JSON object per line) — the
fallback that works with no env vars. When Upstash is configured
(see src/upstash_store.py), snapshots are also written there, and
reads prefer Upstash (the durable copy on Render, where the local
filesystem is ephemeral).
"""
from __future__ import annotations

import json
import threading
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path

from src import upstash_store

DATA_DIR = Path(__file__).resolve().parent.parent / "data"
HISTORY_FILE = DATA_DIR / "history.jsonl"

_lock = threading.Lock()


def snapshot_from_service(board: dict, svc: dict, kind: str = "departure") -> dict:
    return {
        "fetched_at": datetime.now().isoformat(timespec="seconds"),
        "station": board.get("station", ""),
        "service_id": svc.get("service_id", ""),
        "uid": svc.get("uid", ""),
        "operator": svc.get("operator", ""),
        "destination": svc.get("destination") or svc.get("origin") or "",
        "scheduled": svc.get("scheduled", ""),
        "expected": svc.get("expected", ""),
        "platform": svc.get("platform", ""),
        "status": svc.get("status", ""),
        "delay_minutes": svc.get("delay_minutes"),
        "cancelled": bool(svc.get("cancelled")),
    }


def record_board(board: dict, kind: str = "departure") -> list[dict]:
    """Append one snapshot per service on a board to history.

    Returns the snapshots recorded. Never raises — a failed write
    is logged to stderr and the board is still returned.
    """
    snapshots = [snapshot_from_service(board, svc, kind)
                 for svc in board.get("services") or []]
    if not snapshots:
        return snapshots
    day = datetime.now().strftime("%Y-%m-%d")
    station = board.get("station", "")
    try:
        with _lock:
            DATA_DIR.mkdir(parents=True, exist_ok=True)
            with open(HISTORY_FILE, "a") as fh:
                for snap in snapshots:
                    fh.write(json.dumps(snap) + "\n")
    except Exception as exc:  # noqa: BLE001 — history must not break boards
        print(f"history: local write failed: {exc}")
    if upstash_store.configured():
        try:
            upstash_store.append_history(station, day, snapshots)
        except Exception as exc:  # noqa: BLE001
            print(f"history: Upstash write failed: {exc}")
    return snapshots


def _read_local(station: str, day: str) -> list[dict]:
    if not HISTORY_FILE.exists():
        return []
    out = []
    with open(HISTORY_FILE) as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                snap = json.loads(line)
            except json.JSONDecodeError:
                continue
            if snap.get("station", "").upper() != station.upper():
                continue
            if snap.get("fetched_at", "")[:10] != day:
                continue
            out.append(snap)
    return out


def get_history(station: str, day: str) -> list[dict]:
    """Snapshots for one station/date. Upstash first when configured,
    local file otherwise (or when Upstash fails / is empty)."""
    if upstash_store.configured():
        try:
            stored = upstash_store.get_history(station, day)
        except Exception as exc:  # noqa: BLE001
            print(f"history: Upstash read failed: {exc}")
            stored = None
        if stored:
            return stored
    return _read_local(station, day)


def get_history_range(station: str, days: int) -> list[dict]:
    """Snapshots for one station over the last `days` days (local
    file only — Upstash reads are per-day keys, so range queries use
    the local file, which the poller keeps populated)."""
    if not HISTORY_FILE.exists():
        return []
    from datetime import date, timedelta

    cutoff = (date.today() - timedelta(days=days - 1)).isoformat()
    out = []
    with open(HISTORY_FILE) as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                snap = json.loads(line)
            except json.JSONDecodeError:
                continue
            if snap.get("station", "").upper() != station.upper():
                continue
            if snap.get("fetched_at", "")[:10] < cutoff:
                continue
            out.append(snap)
    return out


def stats_for(station: str, days: int = 7) -> dict:
    """Punctuality stats from stored history.

    A service counts once per day (its latest snapshot that day),
    so repeated polls of the same board do not inflate the counts.
    """
    snaps = get_history_range(station, days)
    # Latest snapshot per (day, service_id).
    latest: dict[tuple[str, str], dict] = {}
    for snap in snaps:
        key = (snap.get("fetched_at", "")[:10], snap.get("service_id", ""))
        prev = latest.get(key)
        if prev is None or snap.get("fetched_at", "") >= prev.get("fetched_at", ""):
            latest[key] = snap
    services = list(latest.values())
    total = len(services)
    cancelled = sum(1 for s in services if s.get("cancelled"))
    ran = [s for s in services if not s.get("cancelled")]
    delays = [s["delay_minutes"] for s in ran if isinstance(s.get("delay_minutes"), (int, float))]
    on_time = sum(1 for d in delays if d <= 0)
    by_operator: dict[str, dict] = {}
    for op, group in _group_by(services, "operator").items():
        g_cancelled = sum(1 for s in group if s.get("cancelled"))
        g_delays = [s["delay_minutes"] for s in group
                    if not s.get("cancelled") and isinstance(s.get("delay_minutes"), (int, float))]
        by_operator[op or "Unknown"] = {
            "services": len(group),
            "cancelled": g_cancelled,
            "on_time_pct": round(100 * sum(1 for d in g_delays if d <= 0) / len(g_delays), 1) if g_delays else None,
            "avg_delay_minutes": round(sum(g_delays) / len(g_delays), 1) if g_delays else None,
        }
    return {
        "station": station.upper(),
        "days": days,
        "total_services_seen": total,
        "cancelled": cancelled,
        "on_time_pct": round(100 * on_time / len(delays), 1) if delays else None,
        "avg_delay_minutes": round(sum(delays) / len(delays), 1) if delays else None,
        "by_operator": by_operator,
    }


def _group_by(items: list[dict], field: str) -> dict[str, list[dict]]:
    groups: dict[str, list[dict]] = defaultdict(list)
    for item in items:
        groups[item.get(field, "") or "Unknown"].append(item)
    return groups
