"""European train providers, behind ONE common normalised model.

Providers (all no account / no key):
  it — ViaggiaTreno (Trenitalia / RFI), unofficial, undocumented
  be — iRail (SNCB/NMBS, Belgium), community JSON API
  de — db.transport.rest (Deutsche Bahn / HAFAS, Germany + cross-border),
       community proxy, best-effort
  at — ÖBB Scotty HAFAS (src/austria.py), unofficial, verified live
       6 Dec 2026; full cross-border journeys incl. Italian legs
  es — Renfe official open data GTFS + GTFS-RT JSON (src/spain.py),
       CC BY 4.0, verified live 6 Dec 2026; Renfe only
  fr — SNCF open data GTFS static + SIRI Lite ET (src/france.py),
       ODbL, verified live 6 Dec 2026; SNCF only (no Eurostar /
       Frecciarossa / Renfe AVE / most Transilien)
  ch — transport.opendata.ch + search.ch (src/switzerland.py),
       keyless, verified live 6 Dec 2026; SBB + private railways

Common model — no provider-specific field names leak past this file.
A service is:
  {service_id, uid, operator, scheduled "HH:MM", expected "HH:MM" |
   "Cancelled", platform, status, delay_minutes int|None,
   cancelled bool, cancel_reason, delay_reason,
   destination/origin, destination_crs/origin_crs}
``expected`` is always a clock time (or "Cancelled"); whether the
train is on time / early / late is carried by ``status`` and
``delay_minutes`` — never by putting words in ``expected``.
Belgium (iRail) services additionally carry "occupancy": "low"/"medium"/
"high", or None when iRail reports nothing usable; Belgium vehicle
details carry the same per calling point. See belgium_disturbances()
for the iRail disruptions/planned-works feed (Belgium only).
A board is:
  {source, country, station, station_id, station_name, generated_at,
   kind, filter_to, services: [...], note?}
``station`` is the history key, e.g. "IT:S01700" / "BE:Brussels-South" /
"DE:8011160", so the existing history store works for Europe too.
``station_id`` is the provider's native identifier.

Timezones: every epoch / ISO time is converted to the station's local
time (Europe/Rome, Europe/Brussels, Europe/Berlin, Europe/Vienna,
Europe/Madrid, Europe/Paris, Europe/Zurich) for scheduled and expected. ``delay_minutes`` is the
single source of truth for lateness: expected is derived from
scheduled + delay_minutes, never copied from a provider's own
"expected" string. Services also carry ``scheduled_date`` (ISO date
in station-local time) so the UI can label tonight/tomorrow trains
on sparse-station boards instead of them reading as last night's.
"""
from __future__ import annotations

import json
import re
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as _FuturesTimeout
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from src import debug_log
from src.cache import TTLCache
from src.persistent_cache import register_cache as _register_persistent
from src.journey_model import DEPARTURE_GRACE_SECONDS
from src.journey_model import filter_departures as _jm_filter_departures
from src.journey_model import journey as _jm_journey
from src.journey_model import leg as _jm_leg
from src.journey_model import sort_journeys as _jm_sort_journeys
from src.journey_model import station as _jm_station

TIMEOUT = 20
# ViaggiaTreno blocks non-browser agents (Akamai): a browser-like
# UA is required, kept honest with the app token.
UA_IT = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
         "AppleWebKit/537.36 (KHTML, like Gecko) "
         "Chrome/126.0 Safari/537.36 (uk-train-tracker/0.1)")
UA = "uk-train-tracker/0.1"

# Upstream response cache (see src/cache.py). Boards and journeys
# are asked for repeatedly — page refresh, nearby fan-out, station
# panel, clicking between trains — and every repeat used to be a
# fresh upstream call from Render's single IP. Raw upstream payloads
# are cached here, at the fetch point, so every caller above
# (panel, search, nearby) shares them; parsing/selection still runs
# per request, so rows/filters/anchors keep their exact semantics.
# Concurrent identical fetches coalesce into one upstream call.
# TTLs (caching audit, James 6 Dec 2026 — cache Trenitalia data
# to avoid constantly spamming them): board slices 120s soft /
# 15min stale (recent slices 300s: history barely changes),
# Italian route details 300s soft (stops static, delay/position
# still fresh enough at 5min; the route response cache above
# rebuilds positions from these), search 600s, station lists
# 24h. Belgium journeys carry iRail's live position: 30s.
# Empty/negative answers get short TTLs via ttl_for/error_ttl
# at the call sites, never the full TTL.
BOARD_CACHE_TTL_SECONDS = 120.0
BOARD_STALE_SECONDS = 900.0
RECENT_SLICE_TTL_SECONDS = 300.0
DETAILS_CACHE_TTL_SECONDS = 60.0
IT_DETAILS_CACHE_TTL_SECONDS = 300.0
BE_DETAILS_CACHE_TTL_SECONDS = 30.0
SEARCH_CACHE_TTL_SECONDS = 600.0
STATION_LIST_TTL_SECONDS = 86400.0
NEGATIVE_TTL_SECONDS = 60.0
_upstream_cache = TTLCache(max_entries=400)
# Persist boards/details/search across restarts (Upstash, debounced).
_register_persistent("europe-upstream", _upstream_cache)


def canonical_service_key(country: str, service_id) -> str:
    """Canonical identity of a service, for dedupe and cache keys.

    Italy ids are IT:{origin}:{number}:{timestampMs}, but the
    timestamp is not stable: boards embed the service DATE at
    midnight (ViaggiaTreno's dataPartenzaTreno), while a deep link
    may embed the departure moment itself (the parent computed
    22:39 for train 3447; the board's id for the same train ends
    in that date's midnight). Exact-string comparison therefore
    let 3447 appear as its own neighbour, and cache entries keyed
    by raw id miss each other. Canonicalise the timestamp to its
    Europe/Rome calendar date; origin + number + date identifies
    the working. Other countries' ids are already stable, so they
    key on the exact string."""
    sid = str(service_id or "")
    if country == "it":
        parts = sid.split(":")
        if len(parts) == 4 and parts[0] == "IT":
            try:
                ts_ms = int(parts[3])
            except ValueError:
                return sid
            day = datetime.fromtimestamp(
                ts_ms / 1000, ZoneInfo("Europe/Rome")).date()
            return f"IT:{parts[1]}:{parts[2]}:{day.isoformat()}"
    if country == "uk":
        # Darwin serviceIDs are "<RID><TIPLOC of the board
        # station>" — the SAME train seen on two boards has two
        # different ids ("11597347VICTRIC_" on the Victoria
        # board, "11597347HORSHAM_" on the Horsham board).
        # Exact-string keys let it appear twice in nearby
        # (once routed at its true position, once board-filled
        # at the board station) and eat two slots. The RID
        # (leading digits) identifies the working for the day.
        # Demo ids ("DEMO-HRH-1430-0") have no leading digits
        # and key on the exact string as before.
        m = re.match(r"^(\d+)", sid)
        if m:
            return f"UK:{m.group(1)}"
    return sid


def _search_rank(name: str, needle: str) -> int:
    """Exact, then prefix, then word-prefix, then substring."""
    n = (name or "").strip().lower()
    if n == needle:
        return 0
    if n.startswith(needle):
        return 1
    if any(word.startswith(needle) for word in n.replace("-", " ").split()):
        return 2
    return 3


def _in_bbox(lat, lon, lat_lo, lat_hi, lon_lo, lon_hi) -> bool:
    try:
        lat, lon = float(lat), float(lon)
    except (TypeError, ValueError):
        return False
    return lat_lo <= lat <= lat_hi and lon_lo <= lon <= lon_hi


def _is_belgian_station(s: dict) -> bool:
    """iRail's station list is international (NMBS sells tickets to
    Venezia Santa Lucia, Paris Nord, ...), so substring search
    returned foreign stations tagged "(Belgium)" in unified
    search. The BE.NMBS.* id prefix does NOT separate them: NMBS
    assigns its own ids to foreign stations too (Venezia Santa
    Lucia is BE.NMBS.008302593, Paris Nord BE.NMBS.008727100 —
    verified against the live list 6 Dec 2026). Coordinates are
    therefore the primary signal: a Belgium bounding box on the
    coordinates iRail reports (locationX = lon, locationY = lat).
    The numeric part of the id embeds the UIC country code
    (00 + country + station: Belgium 88, France 87, Italy 83,
    Netherlands 84, Germany 80, Luxembourg 82), so a parseable
    foreign code vetoes the border cities a rectangle cannot
    exclude (Lille, Maastricht, Aachen, Roosendaal, Luxembourg).
    Genuinely Belgian border stations (Eupen, Welkenraedt, Arlon,
    De Panne, Essen...) sit inside the box with 0088 codes and
    are kept. Only when coordinates are missing/unparseable does
    the id decide alone, and then it must carry the Belgian 0088
    code.
    """
    sid = str(s.get("id") or "")
    m = re.fullmatch(r"BE\.NMBS\.00(\d{2})\d{5}", sid)
    uic_country = m.group(1) if m else None
    try:
        lat, lon = float(s.get("locationY")), float(s.get("locationX"))
    except (TypeError, ValueError):
        return uic_country == "88"
    if not (49.45 <= lat <= 51.55 and 2.50 <= lon <= 6.45):
        return False
    return uic_country in (None, "88")


def _is_german_station(d: dict) -> bool:
    """db.transport.rest locations search is likewise cross-border
    (DB sells to Venezia, Salzburg, Amsterdam...). German stops
    carry an 80xxxxx EVA id; foreign UIC ids start with their
    country code (83 Italy, 81 Austria, 84 Netherlands...). When
    the id is missing/unrecognised, fall back to a Germany
    bounding box. Non-stop results (addresses, POIs) are dropped.
    """
    if d.get("type") not in (None, "stop", "station"):
        return False
    sid = str(d.get("id") or "")
    if sid.startswith("80"):
        return True
    if sid[:2].isdigit():
        return False
    loc = d.get("location") or {}
    return _in_bbox(loc.get("latitude"), loc.get("longitude"),
                    47.25, 55.10, 5.85, 15.05)


# ------------------------------------------------------------ common model

def _hhmm(dt: datetime) -> str:
    return dt.strftime("%H:%M")


def _expected(scheduled: datetime, delay_minutes: int | None, cancelled: bool) -> str:
    # Always a clock time: callers render "Departs <station>
    # <expected>", so returning "On time" here produced "Departs
    # Venezia S.lucia On time · On time". On-time-ness is status.
    if cancelled:
        return "Cancelled"
    if delay_minutes is None:
        return _hhmm(scheduled)
    return _hhmm(scheduled + timedelta(minutes=delay_minutes))


def _status(delay_minutes: int | None, cancelled: bool) -> str:
    if cancelled:
        return "Cancelled"
    if delay_minutes is None:
        return "Scheduled"
    if delay_minutes < 0:
        return f"{-delay_minutes} min early"
    if delay_minutes == 0:
        return "On time"
    return f"{delay_minutes} min late"


def _service(*, service_id: str, uid: str, operator: str, scheduled: datetime,
             delay_minutes: int | None, cancelled: bool, platform: str,
             other_name: str, other_crs: str, kind: str,
             cancel_reason: str = "", delay_reason: str = "") -> dict:
    svc = {
        "service_id": service_id,
        "uid": uid,
        "operator": operator,
        "scheduled": _hhmm(scheduled),
        "scheduled_date": scheduled.date().isoformat(),
        "scheduled_ts": int(scheduled.timestamp()),
        "expected": _expected(scheduled, delay_minutes, cancelled),
        "platform": platform or "",
        "status": _status(delay_minutes, cancelled),
        "delay_minutes": delay_minutes,
        "cancelled": bool(cancelled),
        "cancel_reason": cancel_reason,
        "delay_reason": delay_reason,
    }
    if kind == "departure":
        svc["destination"] = other_name
        svc["destination_crs"] = other_crs
    else:
        svc["origin"] = other_name
        svc["origin_crs"] = other_crs
    return svc


def _board(*, source: str, country: str, station_id: str, station_name: str,
           kind: str, services: list, filter_to: str | None = None,
           note: str | None = None) -> dict:
    board = {
        "source": source,
        "country": country,
        "station": f"{country.upper()}:{station_id}",
        "station_id": station_id,
        "station_name": station_name,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "kind": kind,
        "filter_to": filter_to,
        "services": services,
    }
    if note:
        board["note"] = note
    return board


def _title(name: str) -> str:
    out = []
    for w in (name or "").strip().split():
        # Keep short all-caps abbreviations (e.g. "L.L.", "S.M.N.") as-is.
        out.append(w if (w.isupper() and len(w) <= 5) else w.capitalize())
    return " ".join(out)


# ------------------------------------------------ ViaggiaTreno gate
# Respect the upstream (caching audit, 6 Dec 2026): never more
# than 4 concurrent ViaggiaTreno requests from this IP (nearby /
# station-graph fan-outs queue here instead of bursting), and a
# 403/429 (Akamai rate-limit) pauses ALL ViaggiaTreno calls for
# 5 minutes — callers fail fast and the caches serve stale
# instead of hammering a host that just told us to stop.
_VT_SEMAPHORE = threading.BoundedSemaphore(4)
_VT_PAUSE_SECONDS = 300.0
_vt_pause_lock = threading.Lock()
_vt_pause_until = 0.0


def _vt_reset_pause() -> None:
    global _vt_pause_until
    with _vt_pause_lock:
        _vt_pause_until = 0.0


def _vt_paused() -> bool:
    with _vt_pause_lock:
        return _vt_pause_until > time.monotonic()


def _vt_note_rate_limited() -> None:
    global _vt_pause_until
    with _vt_pause_lock:
        _vt_pause_until = max(
            _vt_pause_until, time.monotonic() + _VT_PAUSE_SECONDS)


def _is_viaggiatreno(url: str) -> bool:
    return "viaggiatreno.it" in (url or "")


def _open_upstream(url: str, req, timeout: float):
    """urlopen with the ViaggiaTreno gate applied when relevant.
    Returns the response context manager's entered response body
    bytes + status. Raises RuntimeError fast while paused."""
    _t0 = time.monotonic()
    _parts = urllib.parse.urlsplit(url)
    try:
        result = _open_upstream_inner(url, req, timeout)
    except Exception as exc:
        debug_log.upstream_call(
            _parts.netloc, _parts.path,
            (time.monotonic() - _t0) * 1000,
            status=getattr(exc, "code", None),
            error=f"{type(exc).__name__}: {exc}")
        raise
    debug_log.upstream_call(_parts.netloc, _parts.path,
                            (time.monotonic() - _t0) * 1000,
                            status=result[0])
    return result


def _open_upstream_inner(url: str, req, timeout: float):
    if not _is_viaggiatreno(url):
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read()
    if _vt_paused():
        raise RuntimeError(
            "ViaggiaTreno paused after HTTP 403/429 "
            "(rate-limit backoff; serving cached data)")
    with _VT_SEMAPHORE:
        if _vt_paused():
            raise RuntimeError(
                "ViaggiaTreno paused after HTTP 403/429 "
                "(rate-limit backoff; serving cached data)")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.status, resp.read()
        except urllib.error.HTTPError as exc:
            if exc.code in (403, 429):
                _vt_note_rate_limited()
            raise


def _get_json(url: str, label: str, headers: dict | None = None,
              timeout: float | None = None, retries: int = 0):
    """GET JSON. ``retries`` re-asks once per retry on the
    transient failures boards actually hit (timeout, connection
    reset, upstream 5xx — Lecce intermittent 502s, 6 Dec 2026);
    4xx and non-JSON are deterministic and never retried."""
    attempt = 0
    while True:
        attempt += 1
        req = urllib.request.Request(
            url, headers=headers or {"User-Agent": UA})
        try:
            status, raw = _open_upstream(
                url, req, TIMEOUT if timeout is None else timeout)
            body = raw.decode()
            if not body.strip():
                # ViaggiaTreno answers 204 No Content for a train/origin
                # combination it has no data for — not a client error.
                raise RuntimeError(
                    f"{label} returned no data (HTTP {status}) for this train")
            try:
                return json.loads(body)
            except ValueError as exc:
                raise RuntimeError(
                    f"{label} returned non-JSON data: {body[:200]}") from exc
        except urllib.error.HTTPError as exc:
            body = exc.read().decode(errors="replace")[:300]
            if attempt <= retries and exc.code >= 500:
                time.sleep(0.4 * attempt)
                continue
            raise RuntimeError(f"{label} HTTP {exc.code}: {body}") from exc
        except urllib.error.URLError as exc:
            if attempt <= retries:
                time.sleep(0.4 * attempt)
                continue
            raise RuntimeError(f"{label} request failed: {exc}") from exc


def _parse_iso(value: str) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def _dt_from_epoch(value, tz: ZoneInfo) -> datetime | None:
    try:
        return datetime.fromtimestamp(int(value) / 1000 if int(value) > 10_000_000_000 else int(value), tz)
    except (TypeError, ValueError, OverflowError, OSError):
        return None


# ------------------------------------------------------------------- Italy

IT_NOTE = (
    "ViaggiaTreno (Trenitalia/RFI) — unofficial, undocumented API; "
    "may change without notice. Covers Trenitalia and regional RFI "
    "operators, NOT Italo. Cross-border Railjet/Nightjet/EC trains "
    "are merged into the same board from ÖBB Scotty."
)
# Italian stations whose Scotty extId is verified and is NOT the
# S-code transform (Venezia S.lucia S02593 -> 8300094). Others are
# resolved by name through Scotty LocMatch and cached.
_IT_SCOTTY_EXTID = {"S02593": "8300094", "S02589": "8300093"}
# Categories that are cross-border by nature on Italian boards:
# ViaggiaTreno truncates RJ/EC at the border (RJ 84 Venezia ->
# Brennero) and omits Nightjets entirely, so these come from
# Scotty and merge into the SAME chronological board — never a
# separate section (James, 6 Dec 2026: "I expect the railjet to
# appear with the Trenitalia services").
_CROSS_BORDER_CATS = {"RJ", "RJX", "NJ", "EN", "EC", "ICE"}


def _bare_train_number(uid, service_id="") -> str:
    for text in (str(uid or ""), str(service_id or "")):
        nums = re.findall(r"\d+", text)
        if nums:
            # uid "RJ 84" -> 84; service id AT:84:... -> 84,
            # IT:S02593:84:... -> 84 (station code digits first
            # only when uid gave nothing).
            if text == str(uid or ""):
                return nums[-1].lstrip("0") or "0"
            parts = text.split(":")
            if len(parts) >= 3 and parts[0] in ("IT", "AT", "FR", "CH"):
                return parts[2 if parts[0] == "IT" else 1].lstrip("0") or "0"
            return nums[-1].lstrip("0") or "0"
    return ""


def _train_category(uid) -> str:
    m = re.match(r"\s*([A-Za-z]+)", str(uid or ""))
    return m.group(1).upper() if m else ""
IT_FALLBACK = [
    {"stationName": "Roma Termini", "stationId": "S08409"},
    {"stationName": "Milano Centrale", "stationId": "S01700"},
    {"stationName": "Napoli Centrale", "stationId": "S09218"},
    {"stationName": "Venezia S. Lucia", "stationId": "S02593"},
    {"stationName": "Torino Porta Nuova", "stationId": "S00243"},
    {"stationName": "Firenze S. Maria Novella", "stationId": "S00343"},
    {"stationName": "Bologna Centrale", "stationId": "S00402"},
    {"stationName": "Verona Porta Nuova", "stationId": "S00616"},
    {"stationName": "Genova Piazza Principe", "stationId": "S00820"},
    {"stationName": "Bari Centrale", "stationId": "S01111"},
    {"stationName": "Reggio di Calabria Centrale",
     "stationId": "S11781"},
    {"stationName": "Trieste Centrale", "stationId": "S03317"},
    {"stationName": "Treviso Centrale", "stationId": "S02712"},
    {"stationName": "Venezia Mestre", "stationId": "S02589"},
    {"stationName": "Ancona", "stationId": "S07113"},
]

_SAN_TOKENS = {"san", "santa", "santo", "sant", "s"}


def _norm_tokens(text: str) -> list[str]:
    """Lowercase word tokens, diacritics stripped and every
    apostrophe/backtick/dot treated as a space:
    "S.dona` Di Piave-jesolo" -> [s, dona, di, piave, jesolo]."""
    decomposed = unicodedata.normalize("NFD", text or "")
    plain = "".join(c for c in decomposed if not unicodedata.combining(c))
    return re.sub(r"[^a-z0-9]+", " ", plain.lower()).split()


def _canon_tokens(text: str) -> list[str]:
    """Normalised tokens with San/Santa/Santo/Sant/S. all folded to
    "s", so a user's "San Dona di Piave" compares equal to
    ViaggiaTreno's abbreviated "S.dona` Di Piave"."""
    return ["s" if t in _SAN_TOKENS else t for t in _norm_tokens(text)]


def _italy_search_variants(q: str) -> list[str]:
    """cercaStazione is a PREFIX search over abbreviated names
    (San -> S. glued to the next word, accents written as
    backticks): live, "San Dona di Piave", "San Dona", "Dona" and
    "Piave" all return [], while "S.dona" finds S.dona` Di Piave.
    So search the query as typed plus normalised variants —
    bounded, deduped, each cached/coalesced by the caller — and
    rank the merged results against the user's own words."""
    raw = q.strip()
    tokens = _norm_tokens(raw)
    variants = [raw.upper()] if raw else []
    if len(tokens) >= 2 and tokens[0] in _SAN_TOKENS:
        # Leading San/Santa/...: the stored name contracts it and
        # glues it on ("S.DONA` ..."); a longer prefix would
        # diverge at the backtick/space, so keep this one short.
        variants.append("S." + tokens[1].upper())
    for i in range(1, len(tokens) - 1):
        if tokens[i] in _SAN_TOKENS:
            # Mid-name contraction: "Firenze Santa Maria Novella"
            # is stored "FIRENZE S.MARIA NOVELLA", "Castel San
            # Pietro" as "CASTEL S.PIETRO ...".
            contracted = tokens[:i] + ["s." + tokens[i + 1]] + tokens[i + 2:]
            variants.append(" ".join(contracted).upper())
            break
    if tokens and tokens[0] not in _SAN_TOKENS and (
            len(tokens) >= 2 or tokens[0].upper() != raw.upper()):
        # First word alone: catches names abbreviated later on
        # ("Firenze ..." for Firenze S.Maria Novella) and strips
        # diacritics the stored name writes as backticks
        # ("Forlì" -> "FORLI" prefix-matches "FORLI`").
        variants.append(tokens[0].upper())
    seen: set[str] = set()
    out = []
    for v in variants:
        if v and v not in seen:
            seen.add(v)
            out.append(v)
    return out[:4]


def _italy_search_score(query_tokens: list[str], name: str) -> tuple:
    """Similarity of a station name to the user's query, best
    first: exact (after San/S. folding), then name starting with
    the query, then every query word present, then partial word
    overlap. Ties keep upstream order (caller adds the index)."""
    name_tokens = _canon_tokens(name)
    cq, cn = " ".join(query_tokens), " ".join(name_tokens)
    matched = sum(
        1 for t in query_tokens
        if any(nt == t or (len(t) >= 3 and nt.startswith(t))
               for nt in name_tokens))
    if cn == cq:
        rank = 0
    elif cn.startswith(cq):
        rank = 1
    elif query_tokens and matched == len(query_tokens):
        rank = 2
    else:
        rank = 3
    return (rank, -matched)


class ItalyProvider:
    country = "it"
    label = "ViaggiaTreno"
    source = "viaggiatreno"
    tz = ZoneInfo("Europe/Rome")
    note = IT_NOTE
    verified_live = True
    base = "http://www.viaggiatreno.it/infomobilita/resteasy/viaggiatreno"

    def search_stations(self, q: str) -> list[dict]:
        # cercaStazione only prefix-matches abbreviated names, so
        # one call with the query as typed misses "San Dona di
        # Piave" entirely. Try the bounded variant set (each call
        # cached/coalesced), merge, dedupe by station id, and rank
        # against the user's words with San/S. folding.
        variants = _italy_search_variants(q)
        if not variants:
            return []
        merged: dict[str, dict] = {}
        order: list[str] = []
        failures = 0

        def fetch_variant(variant):
            return _upstream_cache.get_or_fetch(
                ("it-search", variant), SEARCH_CACHE_TTL_SECONDS,
                lambda: _get_json(
                    f"{self.base}/cercaStazione/"
                    f"{urllib.parse.quote(variant)}",
                    self.label, headers={"User-Agent": UA_IT}),
                stale_ttl=3600.0,
                ttl_for=lambda v: (SEARCH_CACHE_TTL_SECONDS if v
                                   else NEGATIVE_TTL_SECONDS),
                error_ttl=NEGATIVE_TTL_SECONDS)

        # Variants in parallel (bounded, cached/coalesced): serial
        # variant calls were most of the "San Dona is slow" report —
        # up to 4 sequential upstream round-trips before anything
        # rendered. Order of results is preserved for ranking.
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=min(4, len(variants))) as pool:
            futures = [pool.submit(fetch_variant, v) for v in variants]
            results = []
            for fut in futures:
                try:
                    results.append(fut.result())
                except Exception:  # noqa: BLE001 — other variants may work
                    failures += 1
                    results.append(None)
        for data in results:
            for d in data or []:
                if not isinstance(d, dict) or not d.get("id"):
                    continue
                sid = d["id"]
                if sid not in merged:
                    merged[sid] = {
                        "stationName": _title(d.get("nomeBreve")
                                              or d.get("nomeLungo") or ""),
                        "stationId": sid}
                    order.append(sid)
        query_tokens = _canon_tokens(q)
        if failures == len(variants):
            # Upstream unreachable: fall back to the known
            # stations, ranked the same way ("Venezia Santa
            # Lucia" still finds Venezia S. Lucia).
            scored = [(_italy_search_score(query_tokens, s["stationName"]),
                       i, s) for i, s in enumerate(IT_FALLBACK)]
            # Rank <= 2 only: a lone shared "s"/"di" token must not
            # surface unrelated fallback stations.
            return [s for score, _, s in
                    sorted(scored, key=lambda x: (x[0], x[1]))
                    if score[0] <= 2][:10]
        ranked = sorted(
            enumerate(order),
            key=lambda p: (_italy_search_score(
                query_tokens, merged[p[1]]["stationName"]), p[0]))
        return [merged[sid] for _, sid in ranked[:20]]

    def _date_str(self, dt: datetime | None = None) -> str:
        dt = dt or datetime.now(self.tz)
        return dt.strftime("%a %b %d %Y %H:%M:%S")

    def _fetch_slice(self, station: str, kind: str, dt: datetime,
                     ttl: float = BOARD_CACHE_TTL_SECONDS) -> list:
        """One ViaggiaTreno board slice: trains from ``dt`` onwards
        on that date. Raises on upstream failure (the caller decides
        whether that is fatal).

        Cached raw, keyed by station + kind + the 5-MINUTE bucket
        containing ``dt``, upstream query at that bucket start.
        Minute buckets (pre-audit) meant a cold fetch every minute
        per slice despite the TTL — the 30s refresh crossed a
        minute boundary and re-asked ViaggiaTreno for data already
        on screen (stub count: 30 slice calls / 5 refresh-minutes).
        Querying up to 5min earlier only widens the slice;
        get_board selection against the real anchor is unchanged.
        Soft TTL 120s / stale 15min (recent slices 300s — history
        barely changes); empty slices negative-cached 60s only.
        Failures raise, negative-cache briefly, never evict stale."""
        bucket = dt.replace(minute=(dt.minute // 5) * 5, second=0,
                            microsecond=0)
        endpoint = "arrivi" if kind == "arrival" else "partenze"
        url = (f"{self.base}/{endpoint}/{station}/"
               f"{urllib.parse.quote(self._date_str(bucket))}")
        # 9s + one retry, not a single 20s wait: a hung slice
        # used to eat the client's whole 25s budget (plus the
        # recent slice and Scotty merge) and surface as
        # "Could not load departures or arrivals" (Lecce).
        key = ("it-slice", station, kind, int(bucket.timestamp()))
        if _upstream_cache.peek(key) is None:
            # Bucket boundary: the previous bucket's slice (queried
            # 5min earlier) still covers this anchor — selection
            # filters by anchor — so reuse it while fresh instead
            # of a cold upstream fetch every 5 minutes.
            prev = _upstream_cache.peek(
                ("it-slice", station, kind,
                 int(bucket.timestamp()) - 300))
            if prev is not None and prev[1] > time.monotonic():
                return prev[0] or []
        data = _upstream_cache.get_or_fetch(
            key,
            ttl,
            lambda: _get_json(url, self.label,
                              headers={"User-Agent": UA_IT},
                              timeout=9, retries=1),
            stale_ttl=BOARD_STALE_SECONDS,
            ttl_for=lambda v: ttl if v else NEGATIVE_TTL_SECONDS,
            error_ttl=30.0)
        return data or []

    def _parse_slice(self, data: list, station: str, kind: str,
                     to: str | None) -> list[tuple[datetime, dict]]:
        """Parse one slice into [(scheduled datetime, service)] pairs.
        Capped well above ``rows``: the caller merges slices, drops
        anything older than its window, and only then takes ``rows``.
        """
        out: list[tuple[datetime, dict]] = []
        for item in data:
            if not isinstance(item, dict):
                continue
            if kind == "arrival":
                sched_ms = item.get("orarioArrivo")
                other = item.get("origine") or ""
                other_crs = item.get("codOrigine") or ""
                platform = (item.get("binarioEffettivoArrivoDescrizione")
                            or item.get("binarioProgrammatoArrivoDescrizione") or "")
            else:
                sched_ms = item.get("orarioPartenza")
                other = item.get("destinazione") or ""
                other_crs = item.get("codDestinazione") or ""
                platform = (item.get("binarioEffettivoPartenzaDescrizione")
                            or item.get("binarioProgrammatoPartenzaDescrizione") or "")
            if to and other_crs and other_crs.upper() != to.upper():
                continue
            scheduled = _dt_from_epoch(sched_ms, self.tz)
            if scheduled is None:
                continue
            delay = item.get("ritardo")
            delay_minutes = int(delay) if isinstance(delay, (int, float)) else None
            cancelled = item.get("provvedimento") == 1
            origin = item.get("codOrigine") or station
            ts = item.get("dataPartenzaTreno")
            svc = _service(
                service_id=f"IT:{origin}:{item.get('numeroTreno')}:{ts}",
                uid=str(item.get("numeroTreno") or ""),
                operator="Trenitalia",
                scheduled=scheduled, delay_minutes=delay_minutes,
                cancelled=cancelled, platform=str(platform or ""),
                other_name=_title(other), other_crs=other_crs, kind=kind,
                cancel_reason="Cancelled by operator" if cancelled else "",
            )
            # Both ends named, whichever board this is: the board
            # station's own name is derivable from trains that
            # start/end there (cold deep link showed "S02712"
            # because station_name only knew a 10-station list).
            svc["country"] = "it"
            svc["origin"] = _title(item.get("origine") or "")
            svc["origin_crs"] = item.get("codOrigine") or ""
            svc["destination"] = _title(item.get("destinazione") or "")
            svc["destination_crs"] = item.get("codDestinazione") or ""
            out.append((scheduled, svc))
            if len(out) >= 300:
                break
        return out

    def get_board(self, station: str, kind: str = "departure",
                  rows: int = 10, to: str | None = None,
                  when: datetime | None = None,
                  recent_cap: int | None = None) -> dict:
        """Board as of ``when`` (default now): a few recent services
        plus upcoming ones, across midnight.

        Verified ViaggiaTreno behaviour (do not regress): a board
        query returns trains from the given time onwards on that
        date, within a limited upcoming window. Future-time
        queries work fine (tomorrow 08:00 returns that morning's
        trains). A small past offset is tolerated (00:00 queried
        at 00:13 and 00:27 returned trains), but a past-time
        query ~2h back returns NOTHING — querying from
        anchor − 2h therefore emptied every daytime board and
        left only tomorrow's midnight trains (James, 6 Dec 2026:
        Trieste Centrale showed 0 departures at 07:57 Rome).

        So: slice (a) queries from the anchor itself, which
        returns the upcoming window reliably. A best-effort slice
        from anchor − 30min adds recent trains when the upstream
        tolerates it; the board never depends on it. Slice (b),
        tomorrow from 00:00, is fetched only when upcoming is
        thin (late evening), so after-midnight trains still show
        — but not for a replay anchor deep in the past, where an
        empty anchor slice means the feed has no past board and
        tomorrow's trains would be misleading. Selection takes
        up to ``rows`` upcoming plus up to 5 recent, so recent
        trains never crowd out upcoming ones. ``when`` is a
        replay/nearby anchor: the same merge, centred on it.

        ``recent_cap`` widens the recent side for train-number
        search (James: 3400 departed Trieste 08:58, searched
        09:26, "No train 3400" — the default board's recent
        slice/cap missed it). A wider cap also tries recent
        slices at several past offsets, merged: the upstream's
        past-offset tolerance is verified at 13/27 minutes and
        dead at ~2h, so whichever offsets it tolerates
        contribute, and dead ones return [] harmlessly. Slices
        are cached/coalesced, so the extra calls are shared.
        """
        station = station.strip().upper()
        anchor = when or datetime.now(self.tz)
        if anchor.tzinfo is None:
            anchor = anchor.replace(tzinfo=self.tz)
        else:
            anchor = anchor.astimezone(self.tz)
        day_start = anchor.replace(hour=0, minute=0, second=0, microsecond=0)
        # Slice (a): from the anchor itself. Fatal on failure —
        # this is the board.
        pairs = self._parse_slice(
            self._fetch_slice(station, kind, anchor), station, kind, to)
        # Recent slice(s): best-effort, small past offsets only.
        cap = 5 if recent_cap is None else max(0, recent_cap)
        offsets = (30,) if cap <= 5 else (15, 30, 55)
        for minutes in offsets:
            try:
                pairs = pairs + self._parse_slice(
                    self._fetch_slice(station, kind,
                                      anchor - timedelta(minutes=minutes),
                                      ttl=RECENT_SLICE_TTL_SECONDS),
                    station, kind, to)
            except Exception:  # noqa: BLE001 — recent trains are a bonus
                pass
        upcoming = [p for p in pairs if p[0] >= anchor]
        anchor_is_current = anchor >= datetime.now(self.tz) - timedelta(minutes=30)
        # Slice (b) only when upcoming is genuinely near-empty or
        # it is late evening. The station panel asks for rows=30,
        # so "fewer than rows" was true all day at sparse stations
        # and the board padded itself with tonight/tomorrow trains
        # sitting after the morning ones with no date context —
        # end user: San Dona di Piave "listed trains around 2300
        # last night" (6 Dec 2026, 09:51 Rome: 7 morning trains
        # then 17079 23:58). Tonight's last train from slice (a)
        # itself is fine — services now carry scheduled_date and
        # the UI labels it — but never pad a daytime board.
        late_evening = anchor.hour >= 21
        if (len(upcoming) < 3 or (late_evening and len(upcoming) < rows)) \
                and (pairs or anchor_is_current):
            # Slice (b) is best-effort: a failed tomorrow fetch
            # must not break a board that already has services.
            try:
                pairs = pairs + self._parse_slice(
                    self._fetch_slice(station, kind,
                                      day_start + timedelta(days=1),
                                      ttl=3600.0),
                    station, kind, to)
            except Exception:  # noqa: BLE001 — keep slices (a) only
                pass
        window_start = anchor - timedelta(hours=2)
        seen: set[str] = set()
        recent: list[dict] = []
        upcoming_services: list[dict] = []
        for sched, svc in sorted(pairs, key=lambda p: p[0]):
            if sched < window_start or svc["service_id"] in seen:
                continue
            seen.add(svc["service_id"])
            if sched < anchor:
                recent.append(svc)
            elif len(upcoming_services) < rows:
                upcoming_services.append(svc)
        services = (recent[-cap:] if cap else []) + upcoming_services
        # The recent tail is in time order and all before the
        # anchor, upcoming after it: the merge is already sorted.
        station_name = next((s["stationName"] for s in IT_FALLBACK
                             if s["stationId"] == station), None)
        if not station_name:
            for svc in services:
                if svc.get("origin_crs") == station and svc.get("origin"):
                    station_name = svc["origin"]
                    break
                if (svc.get("destination_crs") == station
                        and svc.get("destination")):
                    station_name = svc["destination"]
                    break
        station_name = station_name or station
        # Railjets/Nightjets/ECs with the Trenitalia services,
        # one board (James, 6 Dec 2026) — see _merge_cross_border.
        services = self._merge_cross_border(
            station, station_name, kind, services, anchor, rows,
            cap, to)
        return _board(source=self.source, country=self.country,
                      station_id=station, station_name=station_name,
                      kind=kind, services=services, filter_to=to, note=self.note)


    def _scotty_ext_id(self, station: str, station_name: str):
        """Scotty extId for this Italian station, or None.
        Verified map first; otherwise LocMatch by name (retains
        foreign stations), accepting only an Italian (83*) extId
        so a loose name match can never board the wrong country.
        Cached incl. negatives: station identity is stable, and
        nearby fan-out asks for several Italian boards at once."""
        if station in _IT_SCOTTY_EXTID:
            return _IT_SCOTTY_EXTID[station]
        if not station_name or station_name == station:
            return None

        def resolve():
            provider = PROVIDERS.get("at")
            resolver = getattr(provider, "resolve_ext_id", None)
            if resolver is None:
                return None
            try:
                resolved = resolver(station_name)
            except Exception:  # noqa: BLE001 — merge is best-effort
                return None
            ext_id = str(resolved[0]) if resolved else ""
            return ext_id if ext_id.startswith("83") else None

        return _upstream_cache.get_or_fetch(
            ("it-scotty-extid", station), STATION_LIST_TTL_SECONDS,
            resolve, stale_ttl=STATION_LIST_TTL_SECONDS)

    def _merge_cross_border(self, station: str, station_name: str,
                            kind: str, services: list, anchor,
                            rows: int, cap: int,
                            to: str | None) -> list:
        """Merge Scotty cross-border trains (RJ/NJ/EC/EN/ICE and
        other foreign-endpoint services) into the Trenitalia
        board: one chronological list, deduped by bare number +
        scheduled time, Scotty's fuller row winning (full
        destination München Hbf, not ViaggiaTreno's truncated
        Brennero) with Trenitalia platform/delay filling gaps.
        Best-effort and time-bounded: Scotty failing or slow
        leaves the Trenitalia board untouched, never blocks it."""
        def fetch():
            ext_id = self._scotty_ext_id(station, station_name)
            if not ext_id:
                return []
            provider = PROVIDERS.get("at")
            if provider is None:
                return []
            board = provider.get_board(
                ext_id, kind=kind, rows=50, when=anchor,
                recent_cap=max(cap, 10))
            return board.get("services") or []

        try:
            with ThreadPoolExecutor(max_workers=1) as pool:
                scotty = pool.submit(fetch).result(timeout=3.5)
        except Exception:  # noqa: BLE001 — incl. timeout: Trenitalia only
            return services
        if not scotty:
            return services

        def is_cross_border(svc) -> bool:
            cat = _train_category(svc.get("uid"))
            if cat in _CROSS_BORDER_CATS:
                return True
            if cat in ("S", "R", "U", "MEX"):
                return False
            endpoint = str(svc.get("destination_crs")
                           or svc.get("origin_crs") or "")
            # Foreign endpoint (UIC not 83 Italy): a cross-border
            # IC/RE the Trenitalia board truncates or omits.
            return endpoint.isdigit() and not endpoint.startswith("83")

        merged = list(services)
        for raw in scotty:
            if not is_cross_border(raw):
                continue
            svc = dict(raw)
            svc["country"] = "at"
            svc["cross_border"] = True
            op = str(svc.get("operator") or "")
            if op.upper().startswith("ÖBB") or op.upper().startswith("OBB"):
                svc["operator"] = "ÖBB"
            # Both ends named, like Trenitalia rows: Scotty
            # departures carry only destination, arrivals only
            # origin — the board station is the other end.
            if kind == "departure":
                svc.setdefault("origin", station_name)
                svc["origin_crs"] = station
            else:
                svc.setdefault("destination", station_name)
                svc["destination_crs"] = station
            if to:
                other = (svc.get("destination") if kind == "departure"
                         else svc.get("origin")) or ""
                code = (svc.get("destination_crs")
                        if kind == "departure"
                        else svc.get("origin_crs")) or ""
                if str(code).upper() != to.upper() \
                        and to.lower() not in str(other).lower():
                    continue
            number = _bare_train_number(svc.get("uid"),
                                         svc.get("service_id"))
            ts = svc.get("scheduled_ts")
            dup_idx = None
            for i, existing in enumerate(merged):
                if _bare_train_number(existing.get("uid"),
                                      existing.get("service_id")) != number:
                    continue
                ets = existing.get("scheduled_ts")
                if ts is not None and ets is not None \
                        and abs(int(ts) - int(ets)) <= 600:
                    dup_idx = i
                    break
                if ts is None and existing.get("scheduled") == svc.get("scheduled"):
                    dup_idx = i
                    break
            if dup_idx is None:
                merged.append(svc)
            else:
                # Same train, two providers: Scotty row wins
                # (category uid, full destination, ÖBB operator),
                # Trenitalia fills platform/delay gaps.
                existing = merged[dup_idx]
                for field in ("platform", "delay_minutes", "expected",
                              "status"):
                    if not svc.get(field) and existing.get(field):
                        svc[field] = existing[field]
                merged[dup_idx] = svc
        # One chronological board, recent/upcoming caps re-applied
        # exactly as the Trenitalia selection applied them, so an
        # RJ slots in by time among Trenitalia services.
        anchor_ts = int(anchor.timestamp())
        window_start = anchor_ts - 2 * 3600
        ordered = sorted(
            (s for s in merged
             if s.get("scheduled_ts") is not None
             and int(s["scheduled_ts"]) >= window_start),
            key=lambda s: int(s["scheduled_ts"]))
        recent = [s for s in ordered
                  if int(s["scheduled_ts"]) < anchor_ts]
        upcoming = [s for s in ordered
                    if int(s["scheduled_ts"]) >= anchor_ts]
        return (recent[-cap:] if cap else []) + upcoming[:rows]

    def search_train(self, number: str) -> list[dict]:
        """Direct train-number lookup (cercaNumeroTreno): resolves
        a bare number to its origin + origin timestamp with NO
        station board involved — "RJ 84" with no station selected
        must not check any station (James, 6 Dec 2026). Response
        shape is undocumented, so parsing is defensive: JSON
        list/dict with codOrigine/dataPartenza-style fields, or
        autocomplete text carrying an S-code + timestamp."""
        bare = str(number or "").split()[-1].lstrip("0") or "0"
        if not bare.isdigit():
            return []

        def fetch():
            try:
                return _get_json(
                    f"{self.base}/cercaNumeroTreno/{bare}",
                    self.label, headers={"User-Agent": UA_IT},
                    timeout=6)
            except Exception:
                # Autocomplete variant answers plain text lines.
                req = urllib.request.Request(
                    f"{self.base}/cercaNumeroTrenoTrenoAutocomplete/{bare}",
                    headers={"User-Agent": UA_IT})
                _status, raw = _open_upstream(req.full_url, req, 6)
                return raw.decode(errors="replace")

        data = _upstream_cache.get_or_fetch(
            ("it-train-search", bare), SEARCH_CACHE_TTL_SECONDS,
            fetch, stale_ttl=3600.0,
            ttl_for=lambda v: (SEARCH_CACHE_TTL_SECONDS if v
                               else NEGATIVE_TTL_SECONDS),
            error_ttl=NEGATIVE_TTL_SECONDS)
        items = data if isinstance(data, list) else [data]
        out: list[dict] = []
        seen: set[str] = set()
        for item in items:
            origin = ts = origin_name = dest_name = ""
            if isinstance(item, dict):
                origin = str(item.get("codOrigine")
                             or item.get("codiceOrigine")
                             or item.get("origineCodice") or "")
                ts = item.get("dataPartenza") or item.get("dataPartenzaTreno") \
                    or item.get("timestamp") or ""
                origin_name = _title(str(item.get("origine") or ""))
                dest_name = _title(str(item.get("destinazione") or ""))
                if not origin:
                    blob = json.dumps(item)
                    m = re.search(r"\bS\d{5}\b", blob)
                    origin = m.group(0) if m else ""
                    m = re.search(r"\b1[5-9]\d{11}\b", blob)
                    ts = m.group(0) if m else ts
            elif isinstance(item, str):
                m = re.search(r"\bS\d{5}\b", item)
                origin = m.group(0) if m else ""
                m = re.search(r"\b1[5-9]\d{11}\b", item)
                ts = m.group(0) if m else ""
                origin_name = _title(
                    re.split(r"[-|]", item)[-1].strip()) if origin else ""
            if not origin or not str(ts).isdigit():
                continue
            sid = f"IT:{origin}:{bare}:{ts}"
            if sid in seen:
                continue
            seen.add(sid)
            dep = _dt_from_epoch(int(ts), self.tz)
            # cercaNumeroTreno's timestamp is often the service
            # DATE (midnight), not departure: never present it
            # as a 00:00 departure (RJ 84 live check). Origin
            # name falls back to the seeded station list by
            # code. uid is the bare number from the source —
            # NEVER echo the query category: "RJ 84" resolving
            # to regional 84 Laveno->Milano Cadorna was
            # mislabelled "RJ 84" (James, 6 Dec 2026). A real
            # cross-border RJ keeps its category via the ÖBB
            # row / same-train enrichment in the page.
            if not origin_name:
                origin_name = next(
                    (s["stationName"] for s in IT_FALLBACK
                     if s["stationId"] == origin), "")
            sched = _hhmm(dep) if dep else ""
            if sched == "00:00":
                sched = ""
            uid = bare
            out.append({
                "service_id": sid, "uid": uid, "country": "it",
                "operator": "Trenitalia",
                "origin": origin_name, "destination": dest_name,
                "scheduled": sched,
                "delay_minutes": None, "cancelled": False,
            })
        # Enrich blanks from the route itself (cached andamento):
        # cercaNumeroTreno often returns only origin code + date
        # (1588: IT:S11781:1588 blank origin/destination/time),
        # which buried the Italian result under Austria's richer
        # IC 1588 row for the same train (James, 6 Dec 2026).
        for row in out:
            if row["origin"] and row["destination"] \
                    and row["scheduled"]:
                continue
            try:
                details = self.get_service_details(row["service_id"])
            except Exception:  # noqa: BLE001 — keep the bare row
                continue
            if not isinstance(details, dict):
                continue
            row["origin"] = row["origin"] or details.get("origin") or ""
            row["destination"] = row["destination"] \
                or details.get("destination") or ""
            if not row["scheduled"] \
                    and details.get("scheduled") != "00:00":
                row["scheduled"] = details.get("scheduled") or ""
            points = details.get("calling_points") or []
            if points and row["delay_minutes"] is None:
                row["delay_minutes"] = points[0].get("delay_minutes")
            row["cancelled"] = bool(details.get("cancelled"))
        return out

    def get_service_details(self, service_id: str,
                            when: datetime | None = None) -> dict:
        # ``when`` is accepted for a uniform provider signature and
        # ignored: the service id embeds the origin timestamp, so
        # the route is already date-correct.
        # Cached by canonical key (origin + number + Rome date), so
        # the board spelling (midnight timestamp) and a deep-link
        # spelling (departure moment) of the same train share one
        # andamentoTreno call. The nearby fan-out routes up to 8
        # trains and the page then fetches the same routes as
        # branches; without this each was a fresh upstream call.
        return _upstream_cache.get_or_fetch(
            ("it-details", canonical_service_key("it", service_id)),
            IT_DETAILS_CACHE_TTL_SECONDS,
            lambda: self._fetch_service_details(service_id),
            stale_ttl=900.0, error_ttl=NEGATIVE_TTL_SECONDS)

    def _fetch_service_details(self, service_id: str) -> dict:
        # service_id: "IT:{originId}:{trainNumber}:{originTimestampMs}"
        parts = service_id.split(":")
        if len(parts) != 4 or parts[0] != "IT":
            raise RuntimeError(f"Unrecognised Italian service id: {service_id}")
        _, origin, number, ts = parts
        # Firm 15s timeout (not the shared 20s): the Track flow waits
        # on this call for the route, and a slow ViaggiaTreno must
        # degrade to a fast clear error, never hang the route for 60s+.
        data = _get_json(f"{self.base}/andamentoTreno/{origin}/{number}/{ts}",
                         self.label, headers={"User-Agent": UA_IT}, timeout=15)
        points = []
        for stop in data.get("fermate") or []:
            sched_ms = stop.get("programmata") or stop.get("partenza_teorica") or stop.get("arrivo_teorico")
            scheduled = _dt_from_epoch(sched_ms, self.tz)
            if scheduled is None:
                continue
            delay = stop.get("ritardo")
            delay_minutes = int(delay) if isinstance(delay, (int, float)) else None
            platform = (stop.get("binarioEffettivoPartenzaDescrizione")
                        or stop.get("binarioEffettivoArrivoDescrizione")
                        or stop.get("binarioProgrammatoPartenzaDescrizione")
                        or stop.get("binarioProgrammatoArrivoDescrizione") or "")
            # expected_ts: the "effettiva" time when given, else the
            # scheduled time plus the reported delay (minutes).
            effettiva = _dt_from_epoch(stop.get("effettiva"), self.tz)
            if effettiva is not None:
                expected_ts = int(effettiva.timestamp())
            elif delay_minutes is not None:
                expected_ts = int(scheduled.timestamp()) + delay_minutes * 60
            else:
                expected_ts = int(scheduled.timestamp())
            points.append({
                "name": _title(stop.get("stazione") or ""),
                "crs": stop.get("id") or "",
                "scheduled": _hhmm(scheduled),
                "expected": _expected(scheduled, delay_minutes, False),
                "actual": "",
                "platform": str(platform or ""),
                "cancelled": False,
                "scheduled_ts": int(scheduled.timestamp()),
                "expected_ts": expected_ts,
                "delay_minutes": delay_minutes,
                "arrived": stop.get("arrivoReale") is not None,
                "departed": stop.get("partenzaReale") is not None,
            })
        if not points:
            raise RuntimeError("ViaggiaTreno returned no calling points for this train")
        first, last = points[0], points[-1]
        return {
            "source": self.source, "country": self.country,
            "service_id": service_id, "operator": "Trenitalia",
            "scheduled": first["scheduled"], "expected": first["expected"],
            "platform": first["platform"], "cancelled": False,
            "origin": first["name"], "destination": last["name"],
            "calling_points": points, "note": self.note,
        }


    def plan(self, from_id: str, to_id: str, when: datetime | None,
             from_name: str | None = None,
             to_name: str | None = None) -> list[dict]:
        """Direct trains only (v1): ViaggiaTreno has no journey
        planner, so derive them from boards.

        A single departure board at a busy station (Venezia)
        only spans the next half hour or so, which yielded just
        two Venezia -> Treviso trains. So merge cached board
        slices over the next four hours: departures from
        ``from_id`` and arrivals at ``to_id``, matched by
        canonical service identity. A matched pair proves the
        train calls at both stations and gives departure and
        arrival times/platforms with no route fetch at all.
        Unmatched candidates (arrival slice missed the train,
        or the arrival board failed) fall back to route
        confirmation, bounded to 15 parallel cached detail
        fetches, terminating trains and the earliest departures
        first. Slices are the existing cached/coalesced
        _fetch_slice calls; later slices and the whole arrival
        side are best-effort, only the first departure slice is
        fatal. Candidates departing before ``when`` minus the
        just-departing grace are dropped — the board's recent
        slice must never leak past trains into journeys.
        Cancelled trains are included, marked cancelled.
        """
        from_id = str(from_id or "").strip().upper()
        to_id = str(to_id or "").strip().upper()
        if not from_id or not to_id or from_id == to_id:
            return []
        anchor = when or datetime.now(self.tz)
        if anchor.tzinfo is None:
            anchor = anchor.replace(tzinfo=self.tz)
        else:
            anchor = anchor.astimezone(self.tz)
        earliest = anchor - timedelta(
            seconds=DEPARTURE_GRACE_SECONDS)
        window_end = anchor + timedelta(hours=4)

        def fetch_slices(station, kind, offsets, fatal_first=False):
            def one(offset):
                try:
                    return self._parse_slice(
                        self._fetch_slice(
                            station, kind,
                            anchor + timedelta(minutes=offset)),
                        station, kind, None)
                except Exception:  # noqa: BLE001 — best-effort slice
                    if fatal_first and offset == offsets[0]:
                        raise
                    return []
            from concurrent.futures import ThreadPoolExecutor
            with ThreadPoolExecutor(
                    max_workers=min(4, len(offsets))) as pool:
                slices = list(pool.map(one, offsets))
            return [pair for pairs in slices for pair in pairs]

        dep_pairs = fetch_slices(
            from_id, "departure", (-2, 45, 90, 135, 180),
            fatal_first=True)
        arr_pairs = fetch_slices(
            to_id, "arrival", (0, 45, 90, 135, 180, 225))

        candidates: dict[str, tuple[datetime, dict]] = {}
        for dep, svc in sorted(dep_pairs, key=lambda p: p[0]):
            if not (earliest <= dep <= window_end):
                continue
            if not svc.get("service_id"):
                continue
            key = canonical_service_key("it", svc["service_id"])
            candidates.setdefault(key, (dep, svc))
        arrivals: dict[str, list[tuple[datetime, dict]]] = {}
        for arr, svc in sorted(arr_pairs, key=lambda p: p[0]):
            if not svc.get("service_id"):
                continue
            key = canonical_service_key("it", svc["service_id"])
            arrivals.setdefault(key, []).append((arr, svc))

        fallback_name = next(
            (s["stationName"] for s in IT_FALLBACK
             if s["stationId"] == from_id), from_id)
        from_station = _jm_station(
            from_name or fallback_name, from_id, "it")
        dest_fallback = next(
            (s["stationName"] for s in IT_FALLBACK
             if s["stationId"] == to_id), to_id)

        def make_journey(dep, svc, arr, arr_platform,
                         arr_cancelled=False, dest_name=None):
            dep_platform = svc.get("platform") or None
            cancelled = bool(svc.get("cancelled") or arr_cancelled)
            return _jm_journey(
                legs=[_jm_leg(
                    uid=svc.get("uid") or "",
                    operator="Trenitalia",
                    from_station=from_station,
                    to_station=_jm_station(
                        to_name or dest_name or dest_fallback,
                        to_id, "it"),
                    dep=dep, arr=arr,
                    dep_platform=dep_platform,
                    arr_platform=arr_platform or None,
                    platform_note=(None if dep_platform
                                   else "platform not published"),
                    delay_minutes=(None if cancelled
                                   else svc.get("delay_minutes")),
                    cancelled=cancelled,
                    service_id=svc.get("service_id"),
                    service_country="it")],
                source=self.source, note="Direct trains")

        journeys: dict[str, dict] = {}
        for key, (dep, svc) in candidates.items():
            for arr, arr_svc in arrivals.get(key) or []:
                # The call must be after this departure (a route
                # can pass the destination before the origin on
                # a loop working) and plausibly the same run.
                if dep < arr <= dep + timedelta(hours=12):
                    journeys[key] = make_journey(
                        dep, svc, arr, arr_svc.get("platform"),
                        arr_cancelled=bool(arr_svc.get("cancelled")))
                    break

        unmatched = [(dep, svc) for key, (dep, svc)
                     in candidates.items() if key not in journeys]
        unmatched.sort(key=lambda p: p[0])
        selected: list[tuple[datetime, dict]] = []
        if unmatched and len(journeys) < 8:
            terminating = [
                p for p in unmatched
                if str(p[1].get("destination_crs") or "").upper()
                == to_id]
            selected = terminating[:8]
            chosen = {id(svc) for _, svc in selected}
            matched_deps = sorted(
                j["depart_ts"] for j in journeys.values())
            # Fill the fetch budget with the earliest others —
            # but once six journeys are confirmed, only trains
            # leaving before the sixth can improve the list.
            horizon = (datetime.fromtimestamp(matched_deps[5],
                                              self.tz)
                       if len(matched_deps) >= 6 else window_end)
            for dep, svc in unmatched:
                if len(selected) >= 15:
                    break
                if dep > horizon:
                    break
                if id(svc) not in chosen:
                    selected.append((dep, svc))
                    chosen.add(id(svc))

        if selected:
            def fetch_route(pair):
                dep, svc = pair
                try:
                    return dep, svc, self.get_service_details(
                        svc["service_id"]), None
                except Exception as exc:  # noqa: BLE001
                    return dep, svc, None, exc

            from concurrent.futures import ThreadPoolExecutor
            with ThreadPoolExecutor(
                    max_workers=min(8, len(selected))) as pool:
                results = list(pool.map(fetch_route, selected))
            failures = [exc for _, _, details, exc in results
                        if details is None]
            if len(failures) == len(results) and not journeys:
                raise RuntimeError(
                    "ViaggiaTreno journey search failed: "
                    f"{failures[0]}")
            for dep, svc, details, _exc in results:
                if not details:
                    continue
                calling = None
                for point in details.get("calling_points") or []:
                    if str(point.get("crs") or "").upper() != to_id:
                        continue
                    arr = _dt_from_epoch(
                        point.get("scheduled_ts"), self.tz)
                    if arr is not None and dep < arr \
                            <= dep + timedelta(hours=12):
                        calling = (arr, point)
                        break
                if calling is None:
                    continue
                arr, point = calling
                key = canonical_service_key(
                    "it", svc.get("service_id"))
                journeys.setdefault(key, make_journey(
                    dep, svc, arr, point.get("platform"),
                    arr_cancelled=bool(point.get("cancelled")),
                    dest_name=point.get("name")))

        result = _jm_sort_journeys(_jm_filter_departures(
            list(journeys.values()),
            int(anchor.timestamp())))[:8]
        if len(result) < 4:
            # Sparse service: say how far ahead we looked rather
            # than implying these are all the trains there are.
            for journey in result:
                journey["note"] = (
                    "Direct trains in the next 4 hours")
        return result


def _italy_service_dep(svc: dict, tz: ZoneInfo) -> datetime | None:
    """Board service departure as an aware datetime: the epoch
    when present (the real board always carries it), else the
    scheduled_date + HH:MM pair."""
    dep = _dt_from_epoch(svc.get("scheduled_ts"), tz)
    if dep is not None:
        return dep
    date = svc.get("scheduled_date")
    clock = svc.get("scheduled")
    if date and clock:
        try:
            return datetime.fromisoformat(f"{date}T{clock}").replace(
                tzinfo=tz)
        except ValueError:
            return None
    return None


# ---------------------------------------------------------------- Belgium

BE_NOTE = "iRail (SNCB/NMBS) — community JSON API, no key. Rate limit 3 req/sec."
BE_FALLBACK = [
    {"stationName": "Brussels-South", "stationId": "Brussels-South"},
    {"stationName": "Brussels-Central", "stationId": "Brussels-Central"},
    {"stationName": "Antwerp-Central", "stationId": "Antwerp-Central"},
    {"stationName": "Ghent-Sint-Pieters", "stationId": "Ghent-Sint-Pieters"},
    {"stationName": "Bruges", "stationId": "Bruges"},
    {"stationName": "Leuven", "stationId": "Leuven"},
    {"stationName": "Liège-Guillemins", "stationId": "Liège-Guillemins"},
]


def _belgium_occupancy(raw) -> str | None:
    """Normalise iRail's occupancy object to "low"/"medium"/"high".

    iRail returns e.g. {"@id": "http://api.irail.be/terms/low", "name": "low"}.
    A missing object, or "unknown", carries no information, so it is None.
    """
    if not isinstance(raw, dict):
        return None
    name = str(raw.get("name") or "").strip().lower()
    if name in ("low", "medium", "high"):
        return name
    tail = str(raw.get("@id") or "").rstrip("/").rsplit("/", 1)[-1].lower()
    if tail in ("low", "medium", "high"):
        return tail
    return None


# UIC country codes embedded in iRail station ids
# (BE.NMBS.00<country><station>): connections can start/end
# abroad (Paris Nord 87, Amsterdam 84, Luxembourg 82...), and
# the leg's station country should say so, not claim Belgium.
_BE_UIC_COUNTRIES = {"88": "be", "87": "fr", "84": "nl", "80": "de",
                     "82": "lu", "83": "it", "81": "at", "85": "ch",
                     "71": "es", "70": "uk"}


def _belgium_station_country(info: dict) -> str:
    m = re.fullmatch(r"BE\.NMBS\.00(\d{2})\d{5}",
                     str((info or {}).get("id") or ""))
    if m:
        return _BE_UIC_COUNTRIES.get(m.group(1), "be")
    return "be"


def _belgium_delay_minutes(value) -> int | None:
    """iRail delay seconds (string or int) -> whole minutes."""
    if value is None or not str(value).lstrip("-").isdigit():
        return None
    return round(int(value) / 60)


def _belgium_platform(value) -> str | None:
    """iRail platform "?" (or blank/missing) means not shown:
    None, never a guessed platform."""
    platform = str(value or "").strip()
    return platform if platform and platform != "?" else None


class BelgiumProvider:
    country = "be"
    label = "iRail"
    source = "irail"
    tz = ZoneInfo("Europe/Brussels")
    note = BE_NOTE
    verified_live = True
    base = "https://api.irail.be/v1"

    def search_stations(self, q: str) -> list[dict]:
        try:
            # The full station list, cached: search-as-you-type must
            # not re-download it for every query.
            data = _upstream_cache.get_or_fetch(
                ("be-stations",), STATION_LIST_TTL_SECONDS,
                lambda: _get_json(f"{self.base}/stations/?format=json&lang=en",
                                  self.label))
            all_stations = data.get("station") or []
        except Exception:  # noqa: BLE001
            all_stations = []
        needle = q.strip().lower()
        if all_stations:
            matches = []
            for s in all_stations:
                if not _is_belgian_station(s):
                    continue
                name = s.get("name") or ""
                standard = s.get("standardname") or ""
                if needle in name.lower() or needle in standard.lower():
                    matches.append((min(_search_rank(name, needle),
                                        _search_rank(standard, needle)),
                                    len(name),
                                    {"stationName": name,
                                     "stationId": name}))
            matches.sort(key=lambda m: (m[0], m[1]))
            return [m[2] for m in matches[:10]]
        return [s for s in BE_FALLBACK if needle in s["stationName"].lower()]

    def get_board(self, station: str, kind: str = "departure",
                  rows: int = 10, to: str | None = None,
                  when: datetime | None = None,
                  recent_cap: int | None = None) -> dict:
        # ``recent_cap`` is accepted for a uniform provider
        # signature: the liveboard list already starts with
        # just-departed trains, so widening ``rows`` (which
        # train-number search does) is the lever here.
        # iRail liveboard accepts date/time and serves the board as
        # of that moment — verified live 6 Dec 2026: tonight 22:00
        # returned tonight's departures. A PAST moment returns an
        # empty board (also verified), so ``when`` only anchors to
        # now or the future; the caller (route.build_nearby) does
        # not ask for past Belgium boards and says so instead.
        station = station.strip()
        url = (f"{self.base}/liveboard/?station={urllib.parse.quote(station)}"
               f"&format=json&lang=en")
        # Cache the raw liveboard: it carries departures AND
        # arrivals, so the station panel's two boards are one
        # upstream call, shared with the nearby fan-out. The anchor
        # bucket is the minute (the URL's own precision); a live
        # board (no anchor) is its own bucket.
        bucket = "live"
        if when is not None:
            anchor = when.astimezone(self.tz) if when.tzinfo else when
            url += (f"&date={anchor.strftime('%d%m%y')}"
                    f"&time={anchor.strftime('%H%M')}")
            bucket = int(anchor.replace(second=0, microsecond=0).timestamp())
        data = _upstream_cache.get_or_fetch(
            ("be-board", station, bucket), BOARD_CACHE_TTL_SECONDS,
            lambda: _get_json(url, self.label, timeout=12, retries=1))
        key = "arrivals" if kind == "arrival" else "departures"
        raw = (data.get(key) or {}).get("departure" if kind == "departure" else "arrival") or []
        if isinstance(raw, dict):
            raw = [raw]
        services = []
        for item in raw:
            if not isinstance(item, dict):
                continue
            scheduled = _dt_from_epoch(item.get("time"), self.tz)
            if scheduled is None:
                continue
            delay_sec = item.get("delay")
            delay_minutes = (round(int(delay_sec) / 60)
                             if isinstance(delay_sec, (int, float, str)) and str(delay_sec).lstrip("-").isdigit()
                             else None)
            cancelled = str(item.get("canceled")) == "1"
            platform = item.get("platform") or ""
            if platform == "?":
                platform = ""
            info = item.get("stationinfo") or {}
            vehicle = item.get("vehicle") or ""
            vinfo = item.get("vehicleinfo") or {}
            svc = _service(
                service_id=vehicle, uid=str(vinfo.get("number") or vehicle),
                operator="SNCB/NMBS", scheduled=scheduled,
                delay_minutes=delay_minutes, cancelled=cancelled,
                platform=str(platform),
                other_name=item.get("station") or "",
                other_crs=info.get("id") or "", kind=kind,
                cancel_reason="Cancelled by operator" if cancelled else "",
            )
            svc["occupancy"] = _belgium_occupancy(item.get("occupancy"))
            services.append(svc)
            if len(services) >= rows:
                break
        return _board(source=self.source, country=self.country,
                      station_id=station, station_name=data.get("station") or station,
                      kind=kind, services=services, filter_to=to, note=self.note)

    def search_train(self, number: str) -> list[dict]:
        """Direct vehicle lookup by number — no station board.
        iRail vehicle ids are BE.NMBS.<CAT><number>; try the
        typed category first, then the common SNCB categories."""
        parts = str(number or "").strip().upper().split()
        if not parts:
            return []
        bare = parts[-1].lstrip("0") or "0"
        cats = []
        if len(parts) > 1:
            cats.append(parts[0])
        cats += [c for c in ("IC", "IR", "S", "L", "P", "ICE", "THA")
                 if c not in cats]
        out = []
        for cat in cats:
            vehicle = f"BE.NMBS.{cat}{bare}"
            try:
                details = self.get_service_details(vehicle)
            except Exception:  # noqa: BLE001 — not that category
                continue
            out.append({
                "service_id": vehicle, "uid": f"{cat} {bare}",
                "country": "be", "operator": "SNCB/NMBS",
                "origin": details.get("origin") or "",
                "destination": details.get("destination") or "",
                "scheduled": details.get("scheduled") or "",
                "delay_minutes": None,
                "cancelled": bool(details.get("cancelled")),
            })
            if len(parts) > 1:
                break  # category typed: exact match is the answer
        return out

    def get_service_details(self, service_id: str,
                            when: datetime | None = None) -> dict:
        vehicle = service_id[3:] if service_id.startswith("BE:") else service_id
        # Cached per vehicle + date bucket. Shorter TTL than the
        # other providers: the payload carries iRail's live
        # position, the one truly live feed here.
        bucket = "live"
        if when is not None:
            anchor = when.astimezone(self.tz) if when.tzinfo else when
            bucket = anchor.strftime("%d%m%y")
        return _upstream_cache.get_or_fetch(
            ("be-details", vehicle, bucket), BE_DETAILS_CACHE_TTL_SECONDS,
            lambda: self._fetch_service_details(vehicle, when))

    def _fetch_service_details(self, vehicle: str,
                               when: datetime | None = None) -> dict:
        url = f"{self.base}/vehicle/?id={urllib.parse.quote(vehicle)}&format=json"
        if when is not None:
            # Anchored nearby (tracked train departing tonight):
            # ask for that date's journey, not whichever run of
            # this vehicle number iRail would otherwise return.
            anchor = when.astimezone(self.tz) if when.tzinfo else when
            url += f"&date={anchor.strftime('%d%m%y')}"
        data = _get_json(url, self.label)
        stops = (data.get("stops") or {}).get("stop") or []
        if isinstance(stops, dict):
            stops = [stops]
        points = []
        for stop in stops:
            sched = stop.get("scheduledDepartureTime") or stop.get("scheduledArrivalTime")
            scheduled = _dt_from_epoch(sched, self.tz)
            if scheduled is None:
                continue
            delay_sec = stop.get("departureDelay") or stop.get("arrivalDelay") or stop.get("delay")
            delay_minutes = (round(int(delay_sec) / 60)
                             if delay_sec is not None and str(delay_sec).lstrip("-").isdigit()
                             else None)
            cancelled = (str(stop.get("departureCanceled")) == "1"
                         or str(stop.get("arrivalCanceled")) == "1")
            platform = stop.get("platform") or ""
            if platform == "?":
                platform = ""
            info = stop.get("stationinfo") or {}
            lat = lon = None
            try:
                lat, lon = float(info.get("locationY")), float(info.get("locationX"))
            except (TypeError, ValueError):
                lat = lon = None
            scheduled_ts = int(scheduled.timestamp())
            expected_ts = (scheduled_ts + int(delay_sec)
                           if delay_sec is not None and str(delay_sec).lstrip("-").isdigit()
                           else scheduled_ts)
            points.append({
                "name": stop.get("station") or "",
                "crs": info.get("id") or "",
                "scheduled": _hhmm(scheduled),
                "expected": _expected(scheduled, delay_minutes, cancelled),
                "actual": "",
                "platform": str(platform),
                "cancelled": cancelled,
                "scheduled_ts": scheduled_ts,
                "expected_ts": expected_ts,
                "delay_minutes": delay_minutes,
                "arrived": str(stop.get("arrived")) == "1",
                "departed": str(stop.get("left")) == "1",
                "occupancy": _belgium_occupancy(stop.get("occupancy")),
                "lat": lat,
                "lon": lon,
            })
        if not points:
            raise RuntimeError("iRail returned no stops for this train")
        first, last = points[0], points[-1]
        vinfo = data.get("vehicleinfo") or {}
        # iRail reports the train's live position in vehicleinfo.
        live_position = None
        try:
            live_position = {"lat": float(vinfo.get("locationY")),
                             "lon": float(vinfo.get("locationX"))}
        except (TypeError, ValueError):
            live_position = None
        result = {
            "source": self.source, "country": self.country,
            "service_id": vehicle, "operator": "SNCB/NMBS",
            "scheduled": first["scheduled"], "expected": first["expected"],
            "platform": first["platform"],
            "cancelled": any(p["cancelled"] for p in points),
            "origin": first["name"], "destination": last["name"],
            "calling_points": points, "note": self.note,
        }
        if live_position:
            result["live_position"] = live_position
        return result


    def plan(self, from_id: str, to_id: str, when: datetime | None,
             from_name: str | None = None,
             to_name: str | None = None) -> list[dict]:
        """iRail connections: direct and changing journeys.

        ``from_id``/``to_id`` are station names (this app's
        Belgian id scheme); for border journeys they may be
        foreign station names iRail knows (Paris Nord, ...).
        Verified live 6 Dec 2026 (Brussels-South ->
        Antwerp-Central direct, De Panne -> Eupen one change):
        ``connection`` is a list (a single connection may be a
        dict); each has ``departure``/``arrival`` nodes and,
        only when changing, ``vias.via[]`` where each via has
        an ``arrival`` node (the train you get off) and a
        ``departure`` node (the train you get on). Node shape:
        station + stationinfo, ``time`` epoch seconds
        (scheduled; ``delay`` is separate seconds), ``platform``
        ("?" when not shown), ``canceled`` "1"/"0", ``vehicle``
        e.g. "BE.NMBS.IC3120" with ``vehicleinfo.number``, and
        ``occupancy`` on departure nodes. Legs are therefore
        departure->via[0].arrival, via[i].departure->
        via[i+1].arrival, ..., via[-1].departure->arrival.
        Raw payload cached 60s, minute-bucketed (the URL's own
        precision), so refreshes share one upstream call.
        """
        from_id = str(from_id or "").strip()
        to_id = str(to_id or "").strip()
        if not from_id or not to_id or from_id == to_id:
            return []
        anchor = when or datetime.now(self.tz)
        if anchor.tzinfo is None:
            anchor = anchor.replace(tzinfo=self.tz)
        else:
            anchor = anchor.astimezone(self.tz)
        bucket = anchor.replace(second=0, microsecond=0)
        url = (f"{self.base}/connections/"
               f"?from={urllib.parse.quote(from_id)}"
               f"&to={urllib.parse.quote(to_id)}"
               f"&date={bucket.strftime('%d%m%y')}"
               f"&time={bucket.strftime('%H%M')}"
               f"&format=json&lang=en&typeOfTransport=trains")
        try:
            data = _upstream_cache.get_or_fetch(
                ("be-connections", from_id, to_id,
                 int(bucket.timestamp())),
                BOARD_CACHE_TTL_SECONDS,
                lambda: _get_json(url, self.label))
        except RuntimeError as exc:
            raise RuntimeError(
                f"iRail journey search failed: {exc}") from exc
        if not isinstance(data, dict):
            raise RuntimeError(
                "iRail journey search returned unexpected data")
        connections = data.get("connection") or []
        if isinstance(connections, dict):
            connections = [connections]
        journeys = []
        for conn in connections:
            if not isinstance(conn, dict):
                continue
            journey = self._connection_journey(conn, from_name, to_name)
            if journey:
                journeys.append(journey)
        return _jm_sort_journeys(_jm_filter_departures(
            journeys, int(anchor.timestamp())))[:8]

    def _connection_journey(self, conn: dict, from_name, to_name):
        departure = conn.get("departure") or {}
        arrival = conn.get("arrival") or {}
        vias = (conn.get("vias") or {}).get("via") or []
        if isinstance(vias, dict):
            vias = [vias]
        # (get-on node, get-off node) per leg.
        segments = []
        get_on = departure
        for via in vias:
            if not isinstance(via, dict):
                return None
            segments.append((get_on, via.get("arrival") or {}))
            get_on = via.get("departure") or {}
        segments.append((get_on, arrival))
        legs = []
        for index, (dep_node, arr_node) in enumerate(segments):
            dep = _dt_from_epoch(dep_node.get("time"), self.tz)
            arr = _dt_from_epoch(arr_node.get("time"), self.tz)
            if dep is None or arr is None:
                return None
            vehicle = str(dep_node.get("vehicle") or "")
            walking = (str(dep_node.get("walking")) == "1"
                       or str(arr_node.get("walking")) == "1"
                       or not vehicle)
            dep_platform = _belgium_platform(dep_node.get("platform"))
            arr_platform = _belgium_platform(arr_node.get("platform"))
            vinfo = dep_node.get("vehicleinfo") or {}
            uid = str(vinfo.get("number")
                      or vehicle.rsplit(".", 1)[-1] or "")
            delay = _belgium_delay_minutes(dep_node.get("delay"))
            if delay is None:
                delay = _belgium_delay_minutes(arr_node.get("delay"))
            dep_info = dep_node.get("stationinfo") or {}
            arr_info = arr_node.get("stationinfo") or {}
            dep_station_name = (dep_node.get("station")
                                or dep_info.get("name") or "")
            arr_station_name = (arr_node.get("station")
                                or arr_info.get("name") or "")
            if index == 0 and from_name:
                dep_station_name = from_name
            if index == len(segments) - 1 and to_name:
                arr_station_name = to_name
            legs.append(_jm_leg(
                uid="" if walking else uid,
                operator="Walk" if walking else "SNCB/NMBS",
                # Belgian station ids in this app are names.
                from_station=_jm_station(
                    dep_station_name, dep_station_name,
                    _belgium_station_country(dep_info)),
                to_station=_jm_station(
                    arr_station_name, arr_station_name,
                    _belgium_station_country(arr_info)),
                dep=dep, arr=arr,
                dep_platform=None if walking else dep_platform,
                arr_platform=None if walking else arr_platform,
                platform_note=(
                    "platform shown at station"
                    if not walking
                    and (dep_platform is None or arr_platform is None)
                    else None),
                delay_minutes=None if walking else delay,
                cancelled=(str(dep_node.get("canceled")) == "1"
                           or str(arr_node.get("canceled")) == "1"),
                service_id=None if walking else vehicle,
                service_country="be",
                occupancy=(None if walking else
                           _belgium_occupancy(
                               dep_node.get("occupancy")))))
        return _jm_journey(legs=legs, source=self.source)


# ------------------------------------------------- Belgium disturbances

_DISTURBANCES_URL = "https://api.irail.be/v1/disturbances/?format=json&lang=en"
_DISTURBANCES_TIMEOUT = 10
_DISTURBANCES_TTL_SECONDS = 300  # 5 minutes, in memory
_disturbances_cache: dict = {"at": 0.0, "items": []}


def belgium_disturbances() -> list[dict]:
    """Current Belgian rail disruptions and planned works, from iRail.

    Returns a list of {title, description, type, timestamp}, where type is
    "disturbance" or "planned" when iRail says so, else "", and timestamp is
    the epoch-seconds int iRail reports (None when unparseable). Results are
    cached in memory for ~5 minutes so repeated calls don't hammer iRail.
    Never raises: any fetch/parse failure returns [] — a failed
    disturbances fetch must never break boards or routes. No HTTP endpoint
    is added here; that wiring lives in app.py.
    """
    now = time.monotonic()
    cached = _disturbances_cache
    if cached["items"] and now - cached["at"] < _DISTURBANCES_TTL_SECONDS:
        return list(cached["items"])
    try:
        req = urllib.request.Request(_DISTURBANCES_URL, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=_DISTURBANCES_TIMEOUT) as resp:
            data = json.loads(resp.read().decode())
        raw_items = data.get("disturbance") or []
        if isinstance(raw_items, dict):
            raw_items = [raw_items]
        items = []
        for raw in raw_items:
            if not isinstance(raw, dict):
                continue
            dtype = str(raw.get("type") or "").strip().lower()
            if dtype not in ("disturbance", "planned"):
                dtype = ""
            ts = raw.get("timestamp")
            try:
                ts = int(ts)
            except (TypeError, ValueError):
                ts = None
            items.append({
                "title": str(raw.get("title") or ""),
                "description": str(raw.get("description") or ""),
                "type": dtype,
                "timestamp": ts,
            })
        _disturbances_cache.update({"at": now, "items": items})
        return list(items)
    except Exception:  # noqa: BLE001 — disturbances are best-effort only
        return []


# ---------------------------------------------------------------- Germany

DE_NOTE = (
    "db.transport.rest (Deutsche Bahn HAFAS) — free, no key, community "
    "proxy, best-effort. Live checks from this server repeatedly fail "
    "with the connection closing, so German boards may return a 502; "
    "the bahn.de departures endpoint is also blocked for this client "
    "(OPS_BLOCKED). No data is faked."
)
DE_FALLBACK = [
    {"stationName": "Berlin Hbf", "stationId": "8011160"},
    {"stationName": "München Hbf", "stationId": "8000261"},
    {"stationName": "Hamburg Hbf", "stationId": "8002549"},
    {"stationName": "Frankfurt (Main) Hbf", "stationId": "8000105"},
    {"stationName": "Köln Hbf", "stationId": "8000207"},
    {"stationName": "Stuttgart Hbf", "stationId": "8000096"},
    {"stationName": "Düsseldorf Hbf", "stationId": "8000086"},
    {"stationName": "Leipzig Hbf", "stationId": "8010205"},
]


class GermanyProvider:
    country = "de"
    label = "db.transport.rest"
    source = "db-transport-rest"
    tz = ZoneInfo("Europe/Berlin")
    note = DE_NOTE
    verified_live = False
    base = "https://v6.db.transport.rest"

    def search_stations(self, q: str) -> list[dict]:
        try:
            data = _upstream_cache.get_or_fetch(
                ("de-search", q.strip().lower()), SEARCH_CACHE_TTL_SECONDS,
                lambda: _get_json(
                    f"{self.base}/locations?query={urllib.parse.quote(q.strip())}&results=20",
                    self.label))
            needle = q.strip().lower()
            matches = [{"stationName": d.get("name", ""),
                        "stationId": str(d.get("id", ""))}
                       for d in (data or [])
                       if isinstance(d, dict) and d.get("id")
                       and _is_german_station(d)]
            matches.sort(key=lambda m: (
                _search_rank(m["stationName"], needle),
                len(m["stationName"])))
            return matches[:10]
        except Exception:  # noqa: BLE001 — v6 is flaky from here; fall back
            needle = q.strip().lower()
            return [s for s in DE_FALLBACK if needle in s["stationName"].lower()]

    def _board_list(self, station: str, kind: str, rows: int) -> list:
        endpoint = "arrivals" if kind == "arrival" else "departures"
        url = (f"{self.base}/stops/{urllib.parse.quote(station)}/{endpoint}"
               f"?duration=120&results={rows}")
        data = _upstream_cache.get_or_fetch(
            ("de-board", station, kind, rows), BOARD_CACHE_TTL_SECONDS,
            lambda: _get_json(url, self.label))
        if isinstance(data, dict):
            return data.get(endpoint) or data.get("departures") or data.get("arrivals") or []
        return data or []

    def get_board(self, station: str, kind: str = "departure",
                  rows: int = 10, to: str | None = None,
                  when: datetime | None = None,
                  recent_cap: int | None = None) -> dict:
        # ``when``/``recent_cap`` are accepted for a uniform
        # provider signature and ignored: db.transport.rest has
        # no historical boards; widening ``rows`` widens the list.
        station = station.strip()
        raw = self._board_list(station, kind, rows)
        services = []
        station_name = station
        for item in raw:
            if not isinstance(item, dict):
                continue
            stop = item.get("stop") or {}
            if stop.get("name"):
                station_name = stop["name"]
            when = _parse_iso(item.get("when") or "")
            planned = _parse_iso(item.get("plannedWhen") or "")
            scheduled = planned or (when - timedelta(seconds=item.get("delay") or 0) if when else None)
            if scheduled is None:
                continue
            if scheduled.tzinfo is None:
                scheduled = scheduled.replace(tzinfo=self.tz)
            else:
                scheduled = scheduled.astimezone(self.tz)
            delay_sec = item.get("delay")
            delay_minutes = (round(delay_sec / 60)
                             if isinstance(delay_sec, (int, float)) else None)
            cancelled = bool(item.get("cancelled"))
            line = item.get("line") or {}
            operator = (line.get("operator") or {}).get("name") or "Deutsche Bahn"
            trip_id = item.get("tripId") or ""
            services.append(_service(
                service_id=f"DE:{trip_id}" if trip_id else f"DE:{line.get('name','')}:{item.get('when','')}",
                uid=trip_id,
                operator=operator, scheduled=scheduled,
                delay_minutes=delay_minutes, cancelled=cancelled,
                platform=str(item.get("platform") or item.get("plannedPlatform") or ""),
                other_name=item.get("direction") or "",
                other_crs="", kind=kind,
                cancel_reason="Cancelled by operator" if cancelled else "",
            ))
            if len(services) >= rows:
                break
        return _board(source=self.source, country=self.country,
                      station_id=station, station_name=station_name,
                      kind=kind, services=services, filter_to=to, note=self.note)

    def get_service_details(self, service_id: str,
                            when: datetime | None = None) -> dict:
        # ``when`` accepted for a uniform provider signature, ignored.
        trip_id = service_id[3:] if service_id.startswith("DE:") else service_id
        return _upstream_cache.get_or_fetch(
            ("de-details", trip_id), DETAILS_CACHE_TTL_SECONDS,
            lambda: self._fetch_service_details(service_id, trip_id))

    def _fetch_service_details(self, service_id: str, trip_id: str) -> dict:
        data = _get_json(f"{self.base}/trips/{urllib.parse.quote(trip_id)}", self.label)
        trip = data.get("trip") if isinstance(data, dict) else data
        if not isinstance(trip, dict):
            raise RuntimeError("db.transport.rest returned no trip for this id")
        stopovers = trip.get("stopovers") or []
        points = []
        for so in stopovers:
            stop = so.get("stop") or {}
            sched_s = so.get("plannedDeparture") or so.get("plannedArrival")
            exp_s = so.get("departure") or so.get("arrival")
            scheduled = _parse_iso(sched_s or "")
            expected_dt = _parse_iso(exp_s or "")
            if scheduled is None:
                continue
            if scheduled.tzinfo is not None:
                scheduled = scheduled.astimezone(self.tz)
            delay_minutes = None
            if expected_dt is not None:
                if expected_dt.tzinfo is not None:
                    expected_dt = expected_dt.astimezone(self.tz)
                delay_minutes = round((expected_dt - scheduled).total_seconds() / 60)
            cancelled = bool(so.get("cancelled"))
            lat = lon = None
            try:
                lat, lon = float(stop.get("latitude")), float(stop.get("longitude"))
            except (TypeError, ValueError):
                lat = lon = None
            now_ts = datetime.now(self.tz).timestamp()
            expected_ts = int(expected_dt.timestamp()) if expected_dt is not None else int(scheduled.timestamp())
            passed = expected_ts <= now_ts
            points.append({
                "name": stop.get("name") or "",
                "crs": str(stop.get("id") or ""),
                "scheduled": _hhmm(scheduled),
                "expected": _expected(scheduled, delay_minutes, cancelled),
                "actual": "",
                "platform": str(so.get("platform") or so.get("plannedPlatform") or ""),
                "cancelled": cancelled,
                "scheduled_ts": int(scheduled.timestamp()),
                "expected_ts": expected_ts,
                "delay_minutes": delay_minutes,
                "arrived": passed,
                "departed": passed,
                "lat": lat,
                "lon": lon,
            })
        if not points:
            raise RuntimeError("db.transport.rest returned no stopovers for this trip")
        first, last = points[0], points[-1]
        line = trip.get("line") or {}
        return {
            "source": self.source, "country": self.country,
            "service_id": service_id,
            "operator": (line.get("operator") or {}).get("name") or "Deutsche Bahn",
            "scheduled": first["scheduled"], "expected": first["expected"],
            "platform": first["platform"],
            "cancelled": any(p["cancelled"] for p in points),
            "origin": first["name"], "destination": last["name"],
            "calling_points": points, "note": self.note,
        }


from src.austria import AustriaProvider
from src.france import FranceProvider
from src.spain import SpainProvider
from src.switzerland import SwitzerlandProvider

PROVIDERS = {
    "it": ItalyProvider(),
    "be": BelgiumProvider(),
    "de": GermanyProvider(),
    "at": AustriaProvider(),
    # SpainProvider holds timetable state: instantiate once.
    "es": SpainProvider(),
    # FranceProvider likewise (windowed GTFS in memory).
    "fr": FranceProvider(),
    "ch": SwitzerlandProvider(),
}

COUNTRY_NAMES = {"it": "Italy", "be": "Belgium", "de": "Germany",
                 "at": "Austria", "es": "Spain", "fr": "France",
                 "ch": "Switzerland"}


def get_provider(country: str):
    provider = PROVIDERS.get((country or "").strip().lower())
    if provider is None:
        raise ValueError(
            f"Unknown country: {country!r} (use it, be, de, at, es, fr or ch)")
    return provider


def status() -> dict:
    return {
        "countries": {
            code: {
                "name": COUNTRY_NAMES[code],
                "source": p.source,
                "label": p.label,
                "verified_live": p.verified_live,
                "note": p.note,
            }
            for code, p in PROVIDERS.items()
        }
    }
