"""Live UK train data from National Rail Darwin (Rail Data Marketplace).

Official source: Rail Data Marketplace (RDM), free.
Product: Live Arrival and Departure Boards (arr-and-dep1_1)
  https://api1.raildata.org.uk/1010-live-arrival-and-departure-boards-arr-and-dep1_1/LDBWS/api/20220120/
  GetArrDepBoardWithDetails/{CRS} — ONE mixed board of arrivals and
  departures, with calling points. The only working endpoint on
  this product (verified live 12 Dec 2026, HRH 13:13 GMT):
  GetDepartureBoard, GetArrivalBoard, GetDepBoardWithDetails,
  GetArrBoardWithDetails, GetServiceDetails and
  GetServiceDetailsByRID all return HTTP 500
  {"fault": {"faultstring": "Unable to route the message to a
  Target Endpoint"}}. Do NOT use them. Service details are
  derived from the ArrDep board payload instead (see
  live_service_details).

Auth: header ``x-apikey: <consumer key>`` (DARWIN_API_KEY env var).

User-Agent quirk (verified 12 Dec 2026): requests with the
default ``Python-urllib/3.12`` User-Agent get an HTML 403 from
the egress path, while a browser-like User-Agent gets 200 with
identical headers. Every Darwin request therefore sends
``Mozilla/5.0 (compatible; uk-train-tracker)``.

When no key is configured the app runs in demo mode: plausible,
deterministic departures generated locally (see demo.py-style
``demo_board`` below). Every demo response is labelled
``"source": "demo"`` so it can never be mistaken for live data.

Station search uses the Huxley2 public proxy's CRS endpoint, which
works without a token:
  GET https://huxley2.azurewebsites.net/crs/{name}
  -> [{"stationName": "Horsham", "crsCode": "HRH"}]
Its live-board endpoints return 500 without a token, so they are
NOT used for boards. A small built-in list backs up the search.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from src.cache import TTLCache
from src.journey_model import DEPARTURE_GRACE_SECONDS
from src.journey_model import filter_departures
from src.journey_model import journey as _jm_journey
from src.journey_model import leg as _jm_leg
from src.journey_model import sort_journeys
from src.journey_model import station as _jm_station

_LONDON_TZ = ZoneInfo("Europe/London")

# Live Darwin responses cached briefly (see src/cache.py): the
# page refresh, station panel and nearby fan-out ask for the same
# boards/services repeatedly, and each repeat was a fresh upstream
# call. Demo data is generated locally and never cached. 60s:
# stops are static, delays move slowly, data never more than a
# minute old. Concurrent identical calls coalesce into one.
_darwin_cache = TTLCache(max_entries=200)
DARWIN_CACHE_TTL_SECONDS = 60.0

DARWIN_BASE = (
    "https://api1.raildata.org.uk/1010-live-arrival-and-departure-boards-arr-and-dep1_1"
    "/LDBWS/api/20220120"
)
# Browser-like UA: the egress path returns HTML 403 for the
# default Python-urllib User-Agent (verified 12 Dec 2026).
DARWIN_USER_AGENT = "Mozilla/5.0 (compatible; uk-train-tracker)"
HUXLEY_CRS_URL = "https://huxley2.azurewebsites.net/crs/{name}"
TIMEOUT = 15

# Fallback station list (name, CRS) — used when the Huxley CRS
# endpoint is unreachable. Covers the stations James uses most.
FALLBACK_STATIONS = [
    ("Horsham", "HRH"),
    ("London Victoria", "VIC"),
    ("London Bridge", "LBG"),
    ("London Waterloo", "WAT"),
    ("London Blackfriars", "BFR"),
    ("London Cannon Street", "CST"),
    ("London Charing Cross", "CHX"),
    ("London Kings Cross", "KGX"),
    ("London Euston", "EUS"),
    ("London Paddington", "PAD"),
    ("London St Pancras International", "STP"),
    ("London Liverpool Street", "LST"),
    ("Gatwick Airport", "GTW"),
    ("Brighton", "BTN"),
    ("Crawley", "CRW"),
    ("Three Bridges", "TBD"),
    ("Haywards Heath", "HHE"),
    ("East Croydon", "ECR"),
    ("Clapham Junction", "CLJ"),
    ("Redhill", "RDH"),
    ("Dorking", "DRK"),
    ("Guildford", "GLD"),
    ("Worthing", "WRH"),
    ("Portsmouth Harbour", "PMH"),
    ("Southampton Central", "SOU"),
    ("Bognor Regis", "BOG"),
    ("Littlehampton", "LIT"),
    ("Chichester", "CCH"),
    ("Pulborough", "PUL"),
    ("Billingshurst", "BIL"),
    ("Christ's Hospital", "CHH"),
    ("Faygate", "FGT"),
    ("Ifield", "IFI"),
    ("Hove", "HOV"),
    ("Lewes", "LWS"),
    ("Eastbourne", "EBN"),
    ("Stansted Airport", "SSD"),
    ("Luton Airport Parkway", "LTN"),
    ("Birmingham New Street", "BHM"),
    ("Manchester Piccadilly", "MAN"),
    ("Edinburgh Waverley", "EDB"),
    ("Glasgow Central", "GLC"),
]

# Realistic demo destinations/operators per station (CRS -> list of
# (destination name, destination CRS, operator)). Anything else gets
# the generic set.
DEMO_ROUTES = {
    "HRH": [
        ("London Victoria", "VIC", "Southern"),
        ("London Bridge", "LBG", "Southern"),
        ("Bognor Regis", "BOG", "Southern"),
        ("Portsmouth Harbour", "PMH", "Southern"),
        ("Littlehampton", "LIT", "Southern"),
        ("London Waterloo", "WAT", "South Western Railway"),
    ],
    "VIC": [
        ("Horsham", "HRH", "Southern"),
        ("Brighton", "BTN", "Southern"),
        ("Gatwick Airport", "GTW", "Southern"),
        ("East Croydon", "ECR", "Southern"),
        ("Bognor Regis", "BOG", "Southern"),
    ],
    "LBG": [
        ("Horsham", "HRH", "Southern"),
        ("Brighton", "BTN", "Southern"),
        ("Gatwick Airport", "GTW", "Southern"),
        ("Sevenoaks", "SEV", "Southeastern"),
    ],
    "GTW": [
        ("London Victoria", "VIC", "Southern"),
        ("London Bridge", "LBG", "Southern"),
        ("Brighton", "BTN", "Southern"),
        ("Horsham", "HRH", "Southern"),
    ],
    "BTN": [
        ("London Victoria", "VIC", "Southern"),
        ("London Bridge", "LBG", "Southern"),
        ("Gatwick Airport", "GTW", "Southern"),
        ("Portsmouth Harbour", "PMH", "Southern"),
    ],
    "CRW": [
        ("London Victoria", "VIC", "Southern"),
        ("Brighton", "BTN", "Southern"),
        ("Horsham", "HRH", "Southern"),
    ],
    "TBD": [
        ("London Victoria", "VIC", "Southern"),
        ("Brighton", "BTN", "Southern"),
        ("Bedford", "BDM", "Thameslink"),
    ],
    "WAT": [
        ("Guildford", "GLD", "South Western Railway"),
        ("Portsmouth Harbour", "PMH", "South Western Railway"),
        ("Woking", "WOK", "South Western Railway"),
    ],
}
GENERIC_ROUTES = [
    ("London Victoria", "VIC", "Southern"),
    ("London Bridge", "LBG", "Southern"),
    ("Brighton", "BTN", "Southern"),
    ("Gatwick Airport", "GTW", "Southern"),
]


def darwin_configured() -> bool:
    return bool(os.environ.get("DARWIN_API_KEY", "").strip())


def _darwin_get(path: str, params: dict | None = None) -> dict:
    """GET one Darwin LDBWS endpoint. Raises RuntimeError on failure."""
    key = os.environ.get("DARWIN_API_KEY", "").strip()
    if not key:
        raise RuntimeError("DARWIN_API_KEY not set — Darwin live data unavailable")
    url = DARWIN_BASE + path
    if params:
        url += "?" + urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
    req = urllib.request.Request(url, headers={
        "x-apikey": key,
        "Accept": "application/json",
        "User-Agent": DARWIN_USER_AGENT,
    })
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            return json.loads(resp.read().decode())
    except urllib.error.HTTPError as exc:
        body = exc.read().decode(errors="replace")[:300]
        raise RuntimeError(f"Darwin HTTP {exc.code}: {body}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Darwin request failed: {exc}") from exc


def _loc_name(locations) -> str:
    if not locations:
        return ""
    first = locations[0]
    return first.get("locationName", "") if isinstance(first, dict) else str(first)


def _loc_crs(locations) -> str:
    if not locations:
        return ""
    first = locations[0]
    return first.get("crs", "") if isinstance(first, dict) else ""


def _delay_minutes(scheduled: str, expected: str) -> int | None:
    """Minutes late from Darwin std/etd strings ("HH:MM", "On time",
    "Delayed", "Cancelled"). None when not computable."""
    if not scheduled or not expected:
        return None
    if expected.lower() in ("on time", "delayed", "cancelled", "no report"):
        return 0 if expected.lower() == "on time" else None
    try:
        sh, sm = (int(p) for p in scheduled.split(":"))
        eh, em = (int(p) for p in expected.split(":"))
    except ValueError:
        return None
    delta = (eh * 60 + em) - (sh * 60 + sm)
    if delta < -720:  # crossed midnight
        delta += 1440
    return delta


def _service_from_darwin(svc: dict, kind: str = "departure") -> dict:
    """Normalise one Darwin ArrDep trainServices entry to the app's
    shape. The mixed board carries both arrival (sta/eta) and
    departure (std/etd) times; ``kind`` picks which side this row
    represents. Through services have both and appear on both
    boards. ArrDep ids are ``serviceID`` (capital D, e.g.
    "11597854HORSHAM_"); ``rsid`` (e.g. "TL440000") is the
    operator's service id where present and is used as ``uid``.
    There is no separate delayReason on this product; the
    cancellation reason is ``cancelReason``."""
    if kind == "arrival":
        scheduled = svc.get("sta") or ""
        expected = svc.get("eta") or ""
        other = svc.get("origin") or []
        other_name, other_crs = _loc_name(other), _loc_crs(other)
    else:
        scheduled = svc.get("std") or ""
        expected = svc.get("etd") or ""
        other = svc.get("destination") or []
        other_name, other_crs = _loc_name(other), _loc_crs(other)
    cancelled = bool(svc.get("isCancelled"))
    delay = None if cancelled else _delay_minutes(scheduled, expected)
    # Status wording from the delay, consistently with europe.py:
    # an early train is "1 min early", never "-1 min late".
    if cancelled:
        status = "Cancelled"
    elif delay is None:
        status = expected or "Scheduled"
    elif delay < 0:
        status = f"{-delay} min early"
    elif delay == 0:
        status = "On time"
    else:
        status = f"{delay} min late"
    service_id = svc.get("serviceID") or svc.get("serviceId") or ""
    return {
        "service_id": service_id,
        "uid": svc.get("rsid") or service_id,
        "rsid": svc.get("rsid") or "",
        "operator": svc.get("operator") or "",
        "scheduled": scheduled,
        "expected": expected,
        "platform": svc.get("platform") or "",
        "status": status,
        "delay_minutes": delay,
        "cancelled": cancelled,
        "cancel_reason": svc.get("cancelReason") or "",
        "delay_reason": svc.get("delayReason") or "",
        **({"destination": other_name, "destination_crs": other_crs}
           if kind == "departure" else
           {"origin": other_name, "origin_crs": other_crs}),
    }


# Raw ArrDep services seen on a board recently, keyed by
# serviceID: {"raw", "board_crs", "board_name", "at" (monotonic)}.
# live_service_details is served from here whenever the user
# just viewed the board (the usual flow), because this product
# has no GetServiceDetails endpoint. Entries expire after 120s.
_ARRDEP_SERVICES: dict = {}
_ARRDEP_SERVICE_TTL = 120.0


# Last-known calling points per service, keyed by serviceID:
# {"raw", "board_crs", "board_name", "at" (monotonic),
#  "as_of" (wall-clock ISO)}. A Darwin board only lists a
# departure for a few minutes after it leaves, so a train that
# has been running for a while is no longer on its origin
# board — and live_service_details used to raise for it, which
# made every background refresh of its route fail, freezing
# "Updated" at the last successful build (12 Dec 2026:
# 11600218 Victoria -> Littlehampton stuck at 15:41:45, then
# /api/route 502ing outright once the stale cache entry was
# evicted). The calling points of a running train do not
# change — only its live delay/expected times do — so when
# the board no longer lists the service, details are rebuilt
# from the last board row that did, flagged details_stale so
# the page says so honestly instead of pretending the times
# are live. Entries live 4h (longer than any UK journey here)
# and the dict is capped; a service never seen still raises.
_LAST_KNOWN_DETAILS: dict = {}
_LAST_KNOWN_DETAILS_TTL = 4 * 3600.0
_LAST_KNOWN_DETAILS_CAP = 500


def _stash_last_known(raw: dict, board_crs: str, board_name: str) -> None:
    service_id = raw.get("serviceID") or raw.get("serviceId") or ""
    if not service_id:
        return
    if len(_LAST_KNOWN_DETAILS) >= _LAST_KNOWN_DETAILS_CAP:
        _LAST_KNOWN_DETAILS.pop(next(iter(_LAST_KNOWN_DETAILS)), None)
    _LAST_KNOWN_DETAILS[service_id] = {
        "raw": raw,
        "board_crs": board_crs,
        "board_name": board_name,
        "at": time.monotonic(),
        "as_of": datetime.now(ZoneInfo("Europe/London")).isoformat(
            timespec="seconds"),
    }


def _last_known_details(service_id: str) -> dict | None:
    entry = _LAST_KNOWN_DETAILS.get(service_id)
    if entry is None:
        return None
    if time.monotonic() - entry["at"] > _LAST_KNOWN_DETAILS_TTL:
        del _LAST_KNOWN_DETAILS[service_id]
        return None
    return entry


# Darwin serviceID trailing segment is the board station's TIPLOC
# (7 chars, underscore-padded), NOT its name: "11597348VICTRIC_"
# is London Victoria, "11595476THBDGS__" is Three Bridges,
# "11597578ECROYDN_" is East Croydon. Collected from live
# GetArrDepBoardWithDetails boards on 12 Dec 2026 for every
# station in FALLBACK_STATIONS / demo routes that had services
# (Dorking, Faygate and Redhill had none at the time, so they
# rely on the name fallback below). A station can have several
# TIPLOCs (Clapham Junction CLPHMJC/CLPHMJM, London Bridge
# LNDNBDC/LNDNBDE, St Pancras STPANCI/STPXBOX).
_SERVICE_ID_TIPLOCS = {
    "BEDFDM": "BDM", "BHAMNWS": "BHM", "BLFR": "BFR",
    "BLNGHM": "BIL", "BOGNORR": "BOG", "BRGHTN": "BTN",
    "CANONST": "CST", "CHCHSTR": "CCH", "CHRSTSH": "CHH",
    "CHRX": "CHX", "CLPHMJC": "CLJ", "CLPHMJM": "CLJ",
    "CRAWLEY": "CRW", "EBOURNE": "EBN", "ECROYDN": "ECR",
    "EDINBUR": "EDB", "EUSTON": "EUS", "GLGC": "GLC",
    "GLGCLL": "GLC", "GTWK": "GTW", "GUILDFD": "GLD",
    "HORSHAM": "HRH", "HOVE": "HOV", "HYWRDSH": "HHE",
    "IFIELD": "IFI", "KNGX": "KGX", "LEWES": "LWS",
    "LIVSTLL": "LST", "LNDNBDC": "LBG", "LNDNBDE": "LBG",
    "LTLHMPT": "LIT", "LUTOAPY": "LTN", "MNCRPIC": "MAN",
    "PADTLL": "PAD", "PADTON": "PAD", "PHBR": "PMH",
    "PULBRO": "PUL", "SOTON": "SOU", "STANAIR": "SSD",
    "STPANCI": "STP", "STPXBOX": "STP", "SUTTON": "SUO",
    "SVNOAKS": "SEV", "EPSM": "EPS",
    "THBDGS": "TBD", "VICTRIC": "VIC", "VICTRIE": "VIC",
    "WATRLMN": "WAT", "WOKING": "WOK", "WORTHNG": "WRH",
}


def _norm_station_key(name: str) -> str:
    """Station name as it appears in a serviceID trailing segment:
    uppercased, no spaces or punctuation ("London Victoria" ->
    "LONDONVICTORIA", "Horsham" -> "HORSHAM")."""
    return re.sub(r"[^A-Z0-9]", "", (name or "").upper())


def _station_crs_from_service_id(service_id: str) -> str | None:
    """Board station CRS parsed from a serviceID trailing segment,
    e.g. "11597854HORSHAM_" -> "HRH". The segment is the board
    station's TIPLOC (see _SERVICE_ID_TIPLOCS); the name lookup
    below is only a fallback for stations with no recorded
    TIPLOC. None when unknown."""
    token = str(service_id or "").strip()
    match = re.match(r"^\d+([A-Z]+)_*$", token)
    if not match:
        return None
    key = match.group(1)
    if key in _SERVICE_ID_TIPLOCS:
        return _SERVICE_ID_TIPLOCS[key]
    if not hasattr(_station_crs_from_service_id, "_lookup"):
        lookup: dict[str, str] = {}
        names = {crs: name for name, crs in FALLBACK_STATIONS}
        for _routes in list(DEMO_ROUTES.values()) + [GENERIC_ROUTES]:
            for _name, _crs, _op in _routes:
                names.setdefault(_crs, _name)
        for _crs, _name in names.items():
            lookup.setdefault(_norm_station_key(_name), _crs)
            # "VICTORIA" without the "LONDON" prefix: a TIPLOC
            # is a truncation of the short name, not the full
            # one ("VICTRIC" is a prefix of VICTORIA, not of
            # LONDONVICTORIA).
            short = _norm_station_key(_name)
            if short.startswith("LONDON"):
                lookup.setdefault(short[len("LONDON"):], _crs)
        _station_crs_from_service_id._lookup = lookup  # type: ignore[attr-defined]
    lookup = _station_crs_from_service_id._lookup  # type: ignore[attr-defined]
    if key in lookup:
        return lookup[key]
    # Prefix of a known name (TIPLOC truncates at 7 chars).
    for name_key, crs in lookup.items():
        if name_key.startswith(key) or key.startswith(name_key):
            return crs
    return None


def _arrdep_cache_service(raw: dict, board_crs: str, board_name: str) -> None:
    service_id = raw.get("serviceID") or raw.get("serviceId") or ""
    if not service_id:
        return
    _ARRDEP_SERVICES[service_id] = {
        "raw": raw, "board_crs": board_crs,
        "board_name": board_name, "at": time.monotonic(),
    }


def _arrdep_cached_service(service_id: str) -> dict | None:
    entry = _ARRDEP_SERVICES.get(service_id)
    if entry is None:
        return None
    if time.monotonic() - entry["at"] > _ARRDEP_SERVICE_TTL:
        del _ARRDEP_SERVICES[service_id]
        return None
    return entry


def _fetch_arrdep_board(station: str, params: dict) -> dict:
    """One GetArrDepBoardWithDetails call; caches every raw
    service so live_service_details can be served from it."""
    raw = _darwin_get(f"/GetArrDepBoardWithDetails/{station}", params)
    board_crs = raw.get("crs", station)
    board_name = raw.get("locationName", "")
    for svc in raw.get("trainServices") or []:
        if isinstance(svc, dict):
            _arrdep_cache_service(svc, board_crs, board_name)
    return raw


def live_board(station: str, to: str | None = None, rows: int = 10,
               kind: str = "departure",
               recent_cap: int | None = None) -> dict:
    """Live Darwin board from the single mixed ArrDep endpoint.
    GetArrDepBoardWithDetails returns arrivals AND departures
    together; kind="departure" keeps services with a std,
    kind="arrival" keeps services with a sta. Through services
    have both and appear on both boards. ``recent_cap`` is
    accepted for a uniform signature and ignored: the ArrDep
    board is live-only and already includes recently departed
    services. ``to`` passes filterCrs/filterType through
    ("to" for departures, "from" for arrivals)."""
    station = station.upper()
    filter_type = "to" if kind == "departure" else "from"
    params: dict = {"numRows": rows}
    if to:
        params["filterCrs"] = to.upper()
        params["filterType"] = filter_type
    raw = _darwin_cache.get_or_fetch(
        ("arrdep-board", station, rows, (to or "").upper(), filter_type),
        DARWIN_CACHE_TTL_SECONDS,
        lambda: _fetch_arrdep_board(station, params))
    time_key = "std" if kind == "departure" else "sta"
    services = [s for s in (raw.get("trainServices") or [])
                if isinstance(s, dict) and s.get(time_key)]
    return {
        "source": "darwin",
        "station": raw.get("crs", station),
        "station_name": raw.get("locationName", ""),
        "generated_at": raw.get("generatedAt", ""),
        "kind": kind,
        "filter_to": to.upper() if to else None,
        "services": [_service_from_darwin(s, kind) for s in services],
    }


def _hhmm_ts(hhmm: str, now: datetime) -> int | None:
    """Unix seconds for a Darwin "HH:MM" time, assuming today, with
    midnight rollover (shift by a day if more than 12h from now)."""
    if not hhmm or ":" not in str(hhmm):
        return None
    try:
        hour, minute = (int(p) for p in str(hhmm).split(":")[:2])
    except ValueError:
        return None
    candidate = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if candidate > now + timedelta(hours=12):
        candidate -= timedelta(days=1)
    elif candidate < now - timedelta(hours=12):
        candidate += timedelta(days=1)
    return int(candidate.timestamp())


def _arrdep_calling_point(cp: dict, now: datetime) -> dict:
    """One ArrDep calling point (previous or subsequent) to the
    app's shape. Previous points carry "at" (actual) where
    available, subsequent points "et" (expected); both may be a
    clock time or a word ("On time", "Cancelled"). "actual" is
    the "at" clock time when present, else a past "et" clock
    time; arrived/departed follow it, honestly False otherwise."""
    scheduled = cp.get("st") or ""
    et = cp.get("et") or ""
    at = cp.get("at") or ""
    expected = et or at
    actual = ""
    if at and ":" in str(at):
        actual = str(at)
    elif et and ":" in str(et):
        et_ts = _hhmm_ts(str(et), now)
        if et_ts is not None and et_ts <= int(now.timestamp()):
            actual = str(et)
    sched_ts = _hhmm_ts(scheduled, now)
    exp_ts = _hhmm_ts(expected, now)
    if exp_ts is None:
        exp_ts = sched_ts
    return {
        "name": cp.get("locationName", ""),
        "crs": cp.get("crs", ""),
        "scheduled": scheduled,
        "expected": expected,
        "actual": actual,
        "platform": cp.get("platform") or "",
        "cancelled": bool(cp.get("isCancelled")),
        "scheduled_ts": sched_ts,
        "expected_ts": exp_ts,
        "delay_minutes": _delay_minutes(scheduled, expected),
        "arrived": bool(actual),
        "departed": bool(actual),
    }


def _select_portion_group(groups, match_name, match_crs, end):
    """One calling-point group (one portion of a joining or
    dividing train). Darwin returns one group per portion:
    a Bognor portion and a Portsmouth portion joining at
    Horsham, or one train dividing there into Portsmouth and
    Bognor portions. Flattening every group drew the train
    down ALL its portions at once — a fan of straight chords
    radiating from the join/divide station (live 12 Dec 2026:
    Bognor -> London Victoria drew Bognor->Horsham, then
    jumped back to Portsmouth and drew Portsmouth->Horsham,
    then Horsham->Victoria). Pick the group for the portion
    the board row shows: previous groups match on their first
    stop (the portion's origin), subsequent groups on their
    last stop (the portion's destination). Fall back to the
    first group when nothing matches."""
    groups = [g for g in (groups or []) if isinstance(g, dict)]
    if not groups:
        return None
    if len(groups) == 1:
        return groups[0]

    def _norm(v):
        return re.sub(r"[^A-Z0-9]", "", str(v or "").upper())

    want_name = _norm(match_name)
    for g in groups:
        cps = g.get("callingPoint") or []
        if not cps:
            continue
        point = cps[0] if end == "first" else cps[-1]
        if (want_name and _norm(point.get("locationName")) == want_name) \
                or (match_crs and point.get("crs") == match_crs):
            return g
    return groups[0]


def _details_from_raw(raw: dict, board_crs: str, board_name: str) -> dict:
    """Calling points for one raw ArrDep service row, in travel
    order: previousCallingPoints + the board station itself +
    subsequentCallingPoints, one portion only."""
    now = datetime.now(ZoneInfo("Europe/London"))
    # One portion only (see _select_portion_group): the board
    # row's origin portion before the board station, its
    # destination portion after it.
    origin_name, origin_crs = _loc_name(raw.get("origin")), _loc_crs(raw.get("origin"))
    dest_name, dest_crs = _loc_name(raw.get("destination")), _loc_crs(raw.get("destination"))
    calling = []
    prev_group = _select_portion_group(
        raw.get("previousCallingPoints"), origin_name, origin_crs, "first")
    if prev_group is not None:
        for cp in prev_group.get("callingPoint") or []:
            if isinstance(cp, dict):
                calling.append(_arrdep_calling_point(cp, now))
    # The board station itself: departure side when present,
    # else the arrival side.
    scheduled = raw.get("std") or raw.get("sta") or ""
    expected = raw.get("etd") or raw.get("eta") or ""
    sched_ts = _hhmm_ts(scheduled, now)
    exp_ts = _hhmm_ts(expected, now)
    if exp_ts is None:
        exp_ts = sched_ts
    board_actual = ""
    if expected and ":" in str(expected) and exp_ts is not None \
            and exp_ts <= int(now.timestamp()):
        board_actual = str(expected)
    calling.append({
        "name": board_name,
        "crs": board_crs,
        "scheduled": scheduled,
        "expected": expected,
        "actual": board_actual,
        "platform": raw.get("platform") or "",
        "cancelled": bool(raw.get("isCancelled")),
        "scheduled_ts": sched_ts,
        "expected_ts": exp_ts,
        "delay_minutes": _delay_minutes(scheduled, expected),
        "arrived": bool(board_actual),
        "departed": bool(board_actual),
    })
    next_group = _select_portion_group(
        raw.get("subsequentCallingPoints"), dest_name, dest_crs, "last")
    if next_group is not None:
        for cp in next_group.get("callingPoint") or []:
            if isinstance(cp, dict):
                calling.append(_arrdep_calling_point(cp, now))
    # A portion group can already end (or start) at the board
    # station: drop consecutive duplicates so the route never
    # doubles back on itself.
    deduped = []
    for cp in calling:
        if deduped and cp.get("crs") and cp.get("crs") == deduped[-1].get("crs"):
            continue
        deduped.append(cp)
    calling = deduped
    return {
        "source": "darwin",
        "service_id": raw.get("serviceID") or raw.get("serviceId")
        or "",
        "operator": raw.get("operator", ""),
        "scheduled": scheduled,
        "expected": expected,
        "platform": raw.get("platform") or "",
        "cancelled": bool(raw.get("isCancelled")),
        "origin": _loc_name(raw.get("origin")),
        "destination": _loc_name(raw.get("destination")),
        "calling_points": calling,
    }


def _rid_of(service_id: str) -> str:
    """Darwin RID (first 8 digits) of a full serviceID, or "" —
    the RID is the stable identity users see (James, 12 Dec 2026:
    searching "11587640" must find the Bedford -> Brighton train,
    even though its serviceID is "11587640THBDGS__")."""
    m = re.match(r"^(\d{8})[A-Z]", str(service_id or ""))
    return m.group(1) if m else ""


def _find_service_by_rid(rid: str, board_crs: str | None = None):
    """Find a full serviceID for a bare Darwin RID, from services
    seen on a board recently (120s cache, then the 4h last-known
    stash). With ``board_crs`` the hinted board is fetched first,
    so a train on the board the user is looking at resolves even
    on a cold server. Returns (full_service_id, raw, board_crs,
    board_name) or None — Darwin has no service-by-RID endpoint,
    so a RID never seen on any board cannot be resolved."""
    rid = str(rid or "").strip()
    if not re.fullmatch(r"\d{8}", rid):
        return None
    for store, ttl in ((_ARRDEP_SERVICES, _ARRDEP_SERVICE_TTL),
                       (_LAST_KNOWN_DETAILS, _LAST_KNOWN_DETAILS_TTL)):
        for full_id, entry in list(store.items()):
            if time.monotonic() - entry["at"] > ttl:
                continue
            if str(full_id).startswith(rid):
                return (full_id, entry["raw"], entry["board_crs"],
                        entry["board_name"])
    if board_crs:
        try:
            _darwin_cache.get_or_fetch(
                ("arrdep-board", board_crs.upper(), 20, "", ""),
                DARWIN_CACHE_TTL_SECONDS,
                lambda: _fetch_arrdep_board(
                    board_crs.upper(), {"numRows": 20}))
        except Exception:  # noqa: BLE001 — board fetch failing
            return None       # must not break the search
        entry = None
        for full_id, entry in list(_ARRDEP_SERVICES.items()):
            if str(full_id).startswith(rid):
                return (full_id, entry["raw"], entry["board_crs"],
                        entry["board_name"])
    return None


def search_train(number: str, station: str | None = None) -> list[dict]:
    """Direct UK train lookup by Darwin RID: "11587640" resolves
    to the train on a board seen recently (or on the hinted
    station board) — no station search, no filtering on the
    station. Non-RID input (headcodes, short numbers) returns
    []: Darwin has no train-number endpoint to resolve them
    with. Demo mode has no RIDs, so it also returns []."""
    bare = str(number or "").strip().split()[-1] if number else ""
    if not re.fullmatch(r"\d{8}", bare or ""):
        return []
    if not darwin_configured():
        return []
    found = _find_service_by_rid(bare, board_crs=station)
    if found is None:
        return []
    full_id, raw, _board_crs, _board_name = found
    row = _service_from_darwin(raw, "departure")
    # Board rows carry no origin: enrich from the details (same
    # cached row, no extra fetch) so the result reads
    # "Bedford -> Brighton", not just "-> Brighton".
    origin = ""
    try:
        origin = live_service_details(full_id).get("origin") or ""
    except Exception:  # noqa: BLE001 — keep the bare row
        pass
    return [{
        "service_id": full_id, "uid": bare, "country": "uk",
        "operator": row.get("operator") or "",
        "origin": origin,
        "destination": row.get("destination") or "",
        "scheduled": row.get("scheduled") or "",
        "delay_minutes": row.get("delay_minutes"),
        "cancelled": bool(row.get("cancelled")),
    }]


def live_service_details(service_id: str) -> dict:
    """Live Darwin service details, derived from the ArrDep board
    — this product has NO GetServiceDetails endpoint (HTTP 500).
    The service is taken from the board cache populated by a
    board the user just viewed; otherwise the board station is
    parsed from the serviceID trailing segment and that board is
    fetched. Calling points are previousCallingPoints + the
    board station itself + subsequentCallingPoints, in travel
    order. Raises RuntimeError when the service is not found —
    except when it was seen on a board recently (see
    _LAST_KNOWN_DETAILS): a running train drops off its origin
    board minutes after departure, and its calling points do
    not change, so the last board row is reused, flagged
    details_stale, instead of failing the route rebuild. A bare
    RID ("11587640") is resolved to its full serviceID first,
    from services seen on a board recently; an RID never seen
    raises a plain message instead of the old "cannot tell
    which station board" error."""
    if re.fullmatch(r"\d{8}", str(service_id or "").strip()):
        found = _find_service_by_rid(service_id.strip())
        if found is not None:
            service_id = found[0]
        else:
            raise RuntimeError(
                "Darwin details unavailable: train "
                f"{service_id!r} has not been seen on a station "
                "board recently — open it from a station board "
                "first")
    entry = _arrdep_cached_service(service_id)
    if entry is None:
        station_crs = _station_crs_from_service_id(service_id)
        if station_crs is None:
            # Unknown board station (Sutton was missing from the
            # TIPLOC table, 12 Dec 2026: /api/route for
            # 11597504SUTTON__ failed once the 120s board cache
            # expired, although the train had been seen minutes
            # before). The board cannot be refetched without a
            # CRS, so fall back to the last-known details instead
            # of failing outright — the stash below is the same
            # fallback used when a known board no longer lists
            # the service.
            known = _last_known_details(service_id)
            if known is not None:
                details = _details_from_raw(
                    known["raw"], known["board_crs"],
                    known["board_name"])
                details["details_stale"] = True
                details["details_as_of"] = known["as_of"]
                return details
            raise RuntimeError(
                "Darwin details unavailable: cannot tell which "
                f"station board {service_id!r} belongs to")
        raw = _darwin_cache.get_or_fetch(
            ("arrdep-board", station_crs, 20, "", ""),
            DARWIN_CACHE_TTL_SECONDS,
            lambda: _fetch_arrdep_board(
                station_crs, {"numRows": 20}))
        entry = _arrdep_cached_service(service_id)
    if entry is None:
        known = _last_known_details(service_id)
        if known is not None:
            details = _details_from_raw(
                known["raw"], known["board_crs"], known["board_name"])
            details["details_stale"] = True
            details["details_as_of"] = known["as_of"]
            return details
        raise RuntimeError(
            "Darwin details unavailable: service "
            f"{service_id!r} is not on the {station_crs} board")
    _stash_last_known(entry["raw"], entry["board_crs"], entry["board_name"])
    return _details_from_raw(entry["raw"], entry["board_crs"],
                             entry["board_name"])


# ---------------------------------------------------------------- demo

DEMO_NOTE = (
    "Demo data — generated locally, NOT live train information. "
    "Set DARWIN_API_KEY (free Rail Data Marketplace consumer key) "
    "to see live National Rail departures."
)


def _demo_seed(station: str, when: datetime) -> int:
    h = hashlib.sha256(f"{station}|{when.strftime('%Y-%m-%d %H')}".encode()).hexdigest()
    return int(h[:8], 16)


def _demo_route_index(service_id: str, n: int) -> int:
    """Route (destination/operator) for a demo service id — a pure
    function of the id, so the same train keeps the same identity
    live or replayed. (The old hour-based seed changed the route
    whenever the clock crossed an hour boundary.)"""
    h = hashlib.sha256(service_id.encode()).hexdigest()
    return int(h[:8], 16) % n


def _demo_number(service_id: str) -> str:
    """Deterministic plausible train number for a demo service id,
    so demo trains have a number to show (and to search by)."""
    h = hashlib.sha256(service_id.encode()).hexdigest()
    return str(1000 + int(h[:8], 16) % 9000)


def demo_board(station: str, to: str | None = None, rows: int = 10,
               kind: str = "departure", now: datetime | None = None,
               recent_cap: int | None = None) -> dict:
    """Deterministic plausible demo board for any CRS.

    Services every ~30 minutes from the next half hour, a mix of
    on-time, a few minutes late, and one cancelled per board.
    Deterministic per station + hour, so repeated loads agree.
    ``recent_cap`` (train-number search) prepends the half-hour
    slots that have just gone, within the last two hours.
    """
    station = station.upper()
    now = now or datetime.now()
    routes = DEMO_ROUTES.get(station, GENERIC_ROUTES)
    if to:
        routes = [r for r in routes if r[1] == to.upper()] or routes
    seed = _demo_seed(station, now)
    # Next half-hour slot.
    start = (now.replace(second=0, microsecond=0)
             + timedelta(minutes=30 - (now.minute % 30)))
    # Slot indices: upcoming 0..rows-1, plus recent slots at
    # negative indices when asked (number search). The service
    # id carries the slot time, so identity stays deterministic.
    first_i = 0
    if recent_cap:
        while (first_i > -recent_cap
               and start + timedelta(minutes=30 * (first_i - 1))
               >= now - timedelta(hours=2)):
            first_i -= 1
    services = []
    for i in range(first_i, rows):
        dep = start + timedelta(minutes=30 * i)
        svc_id = f"DEMO-{station}-{dep.strftime('%H%M')}-{i}"
        name, crs, operator = routes[_demo_route_index(svc_id, len(routes))]
        sched = dep.strftime("%H:%M")
        # Deterministic delay pattern: mostly on time, some late,
        # one cancelled per board.
        roll = (seed + i * 7) % 10
        if i == 6:
            expected, status, delay, cancelled = "Cancelled", "Cancelled", None, True
        elif roll in (3, 8):
            delay = 4 + (roll % 5)
            exp = dep + timedelta(minutes=delay)
            expected, status, cancelled = exp.strftime("%H:%M"), f"{delay} min late", False
        elif roll == 5:
            delay = 12
            exp = dep + timedelta(minutes=delay)
            expected, status, cancelled = exp.strftime("%H:%M"), "12 min late", False
        else:
            # expected is a clock time; on-time-ness is the status.
            expected, status, delay, cancelled = sched, "On time", 0, False
        svc = {
            "service_id": svc_id,
            "uid": _demo_number(svc_id),
            "operator": operator,
            "scheduled": sched,
            "expected": expected,
            "platform": str(1 + ((seed + i) % 4)),
            "status": status,
            "delay_minutes": delay,
            "cancelled": cancelled,
            "cancel_reason": "Demo cancellation" if cancelled else "",
            "delay_reason": "Demo delay — signalling" if delay and delay >= 10 else "",
        }
        if kind == "departure":
            svc["destination"] = name
            svc["destination_crs"] = crs
        else:
            svc["origin"] = name
            svc["origin_crs"] = crs
        services.append(svc)
    return {
        "source": "demo",
        "note": DEMO_NOTE,
        "station": station,
        "station_name": dict((c, n) for n, c in FALLBACK_STATIONS).get(station, station),
        "generated_at": now.isoformat(timespec="seconds"),
        "kind": kind,
        "filter_to": to.upper() if to else None,
        "services": services,
    }


def demo_service_details(service_id: str, when: datetime | None = None) -> dict:
    """Demo calling points for a demo service id (or any id).

    For a real demo board id (``DEMO-{station}-{HHMM}-{i}``) the
    destination and start time are taken from the id — the route is
    a pure function of the id (see ``_demo_route_index``), so it
    matches the board row the user clicked, live or replayed.
    ``when`` anchors the date (replay): the HHMM in the id is placed
    on ``when``'s date instead of today, so a replayed demo train
    runs at the replay time.

    Journey-planner legs use DEMO-J1 ids encoding the whole leg
    (see _demo_journey_service_id); those decode to exactly the
    train the journey result promised.
    """
    journey_payload = _decode_demo_journey_service_id(service_id)
    if journey_payload is not None:
        return _demo_journey_details(
            service_id, journey_payload, when=when)
    parts = service_id.split("-")
    station = parts[1] if len(parts) > 2 and parts[0] == "DEMO" else "HRH"
    routes = DEMO_ROUTES.get(station, GENERIC_ROUTES)
    base = when or datetime.now()
    now = base
    start = now.replace(minute=0, second=0, microsecond=0)
    if len(parts) > 3 and parts[0] == "DEMO":
        try:
            hhmm = parts[2]
            start = now.replace(hour=int(hhmm[:2]), minute=int(hhmm[2:]),
                                second=0, microsecond=0)
        except (ValueError, IndexError):
            pass
    dest_name, dest_crs, operator = routes[_demo_route_index(service_id, len(routes))]
    points = []
    stops = [("Horsham", "HRH"), ("Crawley", "CRW"), ("Three Bridges", "TBD"),
             ("Gatwick Airport", "GTW"), ("East Croydon", "ECR"),
             (dest_name, dest_crs)]
    for j, (name, crs) in enumerate(stops):
        t = start + timedelta(minutes=12 * j)
        points.append({
            "name": name, "crs": crs,
            "scheduled": t.strftime("%H:%M"),
            "expected": t.strftime("%H:%M"),
            "actual": "", "platform": str(1 + j % 3), "cancelled": False,
            "scheduled_ts": int(t.timestamp()),
            "expected_ts": int(t.timestamp()),
            "delay_minutes": 0,
            "arrived": False,
            "departed": False,
        })
    return {
        "source": "demo",
        "note": DEMO_NOTE,
        "service_id": service_id,
        "operator": operator,
        "scheduled": start.strftime("%H:%M"),
        "expected": start.strftime("%H:%M"),
        "platform": "2",
        "cancelled": False,
        "origin": stops[0][0],
        "destination": dest_name,
        "calling_points": points,
    }


# ------------------------------------------------------- station search

def search_stations(query: str) -> list[dict]:
    """Station search via Huxley2 CRS endpoint, with built-in fallback.

    Returns [{"stationName": ..., "crsCode": ...}].
    """
    q = query.strip()
    if not q:
        return []
    try:
        url = HUXLEY_CRS_URL.format(name=urllib.parse.quote(q))

        def _fetch():
            req = urllib.request.Request(url, headers={"Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                return json.loads(resp.read().decode())

        data = _darwin_cache.get_or_fetch(
            ("search", q.lower()), 300.0, _fetch)
        if isinstance(data, list):
            return [{"stationName": d.get("stationName", ""), "crsCode": d.get("crsCode", "")}
                    for d in data if isinstance(d, dict) and d.get("crsCode")]
    except Exception:  # noqa: BLE001 — fall through to the built-in list
        pass
    needle = q.lower()
    return [{"stationName": n, "crsCode": c} for n, c in FALLBACK_STATIONS
            if needle in n.lower() or needle == c.lower()]


def get_board(station: str, to: str | None = None, rows: int = 10,
              kind: str = "departure", when: datetime | None = None,
              recent_cap: int | None = None) -> dict:
    """Board from Darwin when configured, demo otherwise. ``when``
    anchors the demo board (replay); live Darwin has no historical
    boards, so a replay request for live data is refused by the
    caller instead of silently returning a current board."""
    if darwin_configured():
        return live_board(station, to=to, rows=rows, kind=kind,
                          recent_cap=recent_cap)
    return demo_board(station, to=to, rows=rows, kind=kind, now=when,
                      recent_cap=recent_cap)


def get_service_details(service_id: str, when: datetime | None = None) -> dict:
    if darwin_configured() and not service_id.startswith("DEMO-"):
        return live_service_details(service_id)
    return demo_service_details(service_id, when=when)


# ------------------------------------------------------- journey planner

_STATION_NAMES = {crs: name for name, crs in FALLBACK_STATIONS}
for _routes in list(DEMO_ROUTES.values()) + [GENERIC_ROUTES]:
    for _name, _crs, _operator in _routes:
        _STATION_NAMES.setdefault(_crs, _name)
_STATION_NAMES.setdefault("SEV", "Sevenoaks")
_STATION_NAMES.setdefault("BDM", "Bedford")
_STATION_NAMES.setdefault("RDH", "Redhill")
_STATION_NAMES.setdefault("WOK", "Woking")

# Plausible demo journey times (minutes) for pairs the demo knows,
# keyed by the sorted CRS pair so both directions agree. Anything
# else gets a hash-seeded 25-75 minutes.
_DEMO_PAIR_DURATIONS = {
    ("LBG", "TBD"): 40, ("GTW", "LBG"): 30, ("ECR", "LBG"): 15,
    ("ECR", "TBD"): 25, ("GTW", "TBD"): 12, ("GTW", "VIC"): 30,
    ("BTN", "VIC"): 60, ("BTN", "LBG"): 65, ("HRH", "VIC"): 55,
    ("HRH", "LBG"): 60, ("BTN", "TBD"): 35, ("BTN", "GTW"): 30,
    ("ECR", "VIC"): 15, ("ECR", "GTW"): 15, ("HRH", "TBD"): 25,
    ("CRW", "TBD"): 8, ("CRW", "HRH"): 12, ("GTW", "HRH"): 35,
    ("BFR", "LBG"): 5, ("CLJ", "VIC"): 8, ("CLJ", "WAT"): 8,
}
_DEMO_PAIR_OPERATORS = {
    ("LBG", "TBD"): "Thameslink", ("GTW", "LBG"): "Thameslink",
    ("BDM", "TBD"): "Thameslink",
}
_DEMO_INTERCHANGES = ["ECR", "GTW", "CLJ", "VIC", "LBG", "BFR"]
_DEMO_PLAN_NOTE = "DEMO — " + DEMO_NOTE + " Direct and one-change options."


def _pair_key(a: str, b: str) -> tuple:
    return tuple(sorted((a, b)))


def _hash_int(text: str) -> int:
    return int(hashlib.sha256(text.encode()).hexdigest()[:8], 16)


def _demo_operator(from_crs: str, to_crs: str, slot_key: str) -> str:
    pair_operator = _DEMO_PAIR_OPERATORS.get(_pair_key(from_crs, to_crs))
    if pair_operator:
        return pair_operator
    for _name, crs, operator in DEMO_ROUTES.get(from_crs, []):
        if crs == to_crs:
            return operator
    for _name, crs, operator in DEMO_ROUTES.get(to_crs, []):
        if crs == from_crs:
            return operator
    operators = sorted({op for _n, _c, op
                        in DEMO_ROUTES.get(from_crs, GENERIC_ROUTES)})
    return operators[_hash_int(slot_key) % len(operators)]


def _demo_duration(from_crs: str, to_crs: str, slot_key: str) -> int:
    base = _DEMO_PAIR_DURATIONS.get(_pair_key(from_crs, to_crs))
    if base is None:
        base = 25 + _hash_int(f"{from_crs}|{to_crs}") % 51
    jitter = _hash_int(slot_key + "|dur") % 5 - 2
    return max(10, base + jitter)


def _demo_delay(slot_key: str) -> int:
    """Deterministic delay pattern, mirroring demo_board: mostly on
    time, some a few minutes late, occasionally 12."""
    roll = _hash_int(slot_key + "|delay") % 10
    if roll == 5:
        return 12
    if roll in (3, 8):
        return 4 + (_hash_int(slot_key + "|delay") >> 4) % 5
    return 0


# Demo journey legs carry their whole identity in the service
# id (DEMO-J1-<base64url JSON>). The old format
# (DEMO-{station}-{HHMM}-{i}) only encoded the boarding station
# and time, so demo_service_details re-derived a hash-chosen
# route with fixed Horsham stops: tapping "4403 Thameslink
# 11:00 London Bridge -> Three Bridges" opened "Horsham ->
# Sevenoaks (Southeastern)". Encoding the leg makes Train view
# open the same train the journey result promised — operator,
# origin/destination, uid, platforms, delay/cancellation and
# departure/arrival times all round-trip exactly.
_DEMO_JOURNEY_PREFIX = "DEMO-J1-"

# Plausible intermediate stops for demo journey legs, as ordered
# corridors; a leg whose endpoints share a corridor gets the
# slice between them (either direction), anything else runs
# endpoint-to-endpoint.
_DEMO_CORRIDORS = [
    ["BDM", "STP", "BFR", "LBG", "ECR", "RDH", "GTW", "TBD",
     "HHE", "BTN"],
    ["VIC", "CLJ", "ECR", "GTW", "TBD", "HHE", "BTN"],
    ["VIC", "CLJ", "ECR", "GTW", "TBD", "CRW", "HRH"],
    ["WAT", "CLJ", "ECR", "GTW", "BTN"],
]


def _demo_journey_service_id(*, from_crs, to_crs, from_name,
                             to_name, dep, arr, operator, uid,
                             delay_minutes, cancelled,
                             dep_platform, arr_platform) -> str:
    payload = [1, from_crs, to_crs, from_name, to_name,
               int(dep.timestamp()), int(arr.timestamp()),
               operator, uid, delay_minutes, bool(cancelled),
               dep_platform, arr_platform]
    raw = json.dumps(payload, separators=(",", ":"),
                     ensure_ascii=False).encode()
    return _DEMO_JOURNEY_PREFIX + base64.urlsafe_b64encode(
        raw).decode().rstrip("=")


def _decode_demo_journey_service_id(service_id: str):
    """Decoded DEMO-J1 payload dict, or None when not one /
    not parseable (caller falls back to board-style demo)."""
    if not str(service_id).startswith(_DEMO_JOURNEY_PREFIX):
        return None
    token = str(service_id)[len(_DEMO_JOURNEY_PREFIX):]
    try:
        raw = base64.urlsafe_b64decode(
            token + "=" * (-len(token) % 4))
        payload = json.loads(raw.decode())
    except (binascii.Error, ValueError, UnicodeDecodeError):
        return None
    if not isinstance(payload, list) or len(payload) != 13 \
            or payload[0] != 1:
        return None
    keys = ("version", "from_crs", "to_crs", "from_name",
            "to_name", "dep_ts", "arr_ts", "operator", "uid",
            "delay_minutes", "cancelled", "dep_platform",
            "arr_platform")
    out = dict(zip(keys, payload))
    if not out["from_crs"] or not out["to_crs"] \
            or not isinstance(out["dep_ts"], int) \
            or not isinstance(out["arr_ts"], int) \
            or out["arr_ts"] <= out["dep_ts"]:
        return None
    return out


def _demo_journey_details(service_id: str, payload: dict,
                          when: datetime | None = None) -> dict:
    """Calling points for an encoded demo journey leg: exact
    endpoints/times/operator from the id, plausible corridor
    intermediates interpolated between them. ``when`` (replay
    anchor on another date) shifts the whole leg by whole days,
    preserving clock times and duration, mirroring how board
    demo ids place their HHMM on the replay date."""
    dep = datetime.fromtimestamp(payload["dep_ts"], _LONDON_TZ)
    arr = datetime.fromtimestamp(payload["arr_ts"], _LONDON_TZ)
    if when is not None:
        anchor = when.astimezone(_LONDON_TZ) \
            if when.tzinfo else when.replace(tzinfo=_LONDON_TZ)
        shift = timedelta(days=(anchor.date() - dep.date()).days)
        dep += shift
        arr += shift
    from_crs = str(payload["from_crs"]).upper()
    to_crs = str(payload["to_crs"]).upper()
    from_name = payload["from_name"] \
        or _STATION_NAMES.get(from_crs, from_crs)
    to_name = payload["to_name"] \
        or _STATION_NAMES.get(to_crs, to_crs)
    delay = payload["delay_minutes"]
    cancelled = bool(payload["cancelled"])
    if cancelled:
        delay = None

    stops = [(from_name, from_crs), (to_name, to_crs)]
    best = None
    for corridor in _DEMO_CORRIDORS:
        if from_crs in corridor and to_crs in corridor:
            i, j = corridor.index(from_crs), corridor.index(to_crs)
            slice_ = corridor[min(i, j):max(i, j) + 1]
            if i > j:
                slice_ = list(reversed(slice_))
            if best is None or len(slice_) < len(best):
                best = slice_
    duration_min = (arr - dep).total_seconds() / 60
    if best and duration_min >= (len(best) - 1) * 3:
        stops = [(from_name if crs == from_crs else
                  to_name if crs == to_crs else
                  _STATION_NAMES.get(crs, crs), crs)
                 for crs in best]

    points = []
    last_minute = -1
    for index, (name, crs) in enumerate(stops):
        if index == 0:
            t = dep
        elif index == len(stops) - 1:
            t = arr
        else:
            offset = round(duration_min * index
                           / (len(stops) - 1))
            offset = max(last_minute + 1,
                         min(offset, int(duration_min) - 1))
            t = dep + timedelta(minutes=offset)
        last_minute = round((t - dep).total_seconds() / 60)
        if index == 0:
            platform = str(payload["dep_platform"] or "")
        elif index == len(stops) - 1:
            platform = str(payload["arr_platform"] or "")
        else:
            platform = str(
                1 + _hash_int(service_id + "|" + crs) % 4)
        expected = t + timedelta(minutes=delay or 0)
        points.append({
            "name": name, "crs": crs,
            "scheduled": t.strftime("%H:%M"),
            "expected": ("Cancelled" if cancelled
                         else expected.strftime("%H:%M")),
            "actual": "", "platform": platform,
            "cancelled": cancelled,
            "scheduled_ts": int(t.timestamp()),
            "expected_ts": int(expected.timestamp()),
            "delay_minutes": delay,
            "arrived": False, "departed": False,
        })
    return {
        "source": "demo",
        "note": DEMO_NOTE,
        "service_id": service_id,
        "uid": str(payload["uid"] or ""),
        "operator": str(payload["operator"] or ""),
        "scheduled": dep.strftime("%H:%M"),
        "expected": ("Cancelled" if cancelled else
                     (dep + timedelta(minutes=delay or 0)
                      ).strftime("%H:%M")),
        "platform": str(payload["dep_platform"] or ""),
        "cancelled": cancelled,
        "origin": from_name,
        "destination": to_name,
        "calling_points": points,
    }


def _demo_leg(from_crs, to_crs, dep, arr, seed_key, operator,
              delay_minutes, cancelled, from_name=None, to_name=None):
    from_label = from_name or _STATION_NAMES.get(from_crs, from_crs)
    to_label = to_name or _STATION_NAMES.get(to_crs, to_crs)
    uid = _demo_number(seed_key)
    dep_platform = str(1 + _hash_int(seed_key + "|dep") % 6)
    arr_platform = str(1 + _hash_int(seed_key + "|arr") % 6)
    service_id = _demo_journey_service_id(
        from_crs=from_crs, to_crs=to_crs,
        from_name=from_label, to_name=to_label,
        dep=dep, arr=arr, operator=operator, uid=uid,
        delay_minutes=delay_minutes, cancelled=cancelled,
        dep_platform=dep_platform, arr_platform=arr_platform)
    return _jm_leg(
        uid=uid, operator=operator,
        from_station=_jm_station(from_label, from_crs, "uk"),
        to_station=_jm_station(to_label, to_crs, "uk"),
        dep=dep, arr=arr,
        dep_platform=dep_platform,
        arr_platform=arr_platform,
        platform_note=None, delay_minutes=delay_minutes,
        cancelled=cancelled, service_id=service_id,
        service_country="uk")


def _demo_plan(from_crs, to_crs, anchor, from_name, to_name) -> list[dict]:
    """Deterministic demo journeys: departures every ~30 minutes
    from ``anchor`` (rounded up to the half hour), six direct and
    two one-change, hash-seeded durations/platforms/operators so
    repeated calls for the same anchor agree exactly. One direct
    train is cancelled, labelled as such. Leg service ids are
    DEMO-J1 ids encoding the whole leg, so tapping a leg opens
    exactly that train in Train view. A departure up to the
    just-departing grace before ``anchor`` is included."""
    base = anchor.replace(second=0, microsecond=0)
    remainder = base.minute % 30
    if remainder or anchor.second or anchor.microsecond:
        start = base + timedelta(minutes=30 - remainder)
    else:
        start = base
    if start - timedelta(minutes=30) >= anchor - timedelta(
            seconds=DEPARTURE_GRACE_SECONDS):
        start -= timedelta(minutes=30)
    journeys = []
    for i in range(8):
        dep = start + timedelta(minutes=30 * i)
        slot_key = f"{from_crs}|{to_crs}|{dep.isoformat()}"
        cancelled = i == 6
        delay = None if cancelled else _demo_delay(slot_key)
        if i in (2, 5):
            # One-change option. London Bridge <-> Three Bridges
            # changes at East Croydon, then Gatwick, for variety;
            # generic pairs pick a hash-seeded interchange.
            if _pair_key(from_crs, to_crs) == ("LBG", "TBD"):
                via = "ECR" if i == 2 else "GTW"
            else:
                candidates = [c for c in _DEMO_INTERCHANGES
                              if c not in (from_crs, to_crs)]
                via = candidates[_hash_int(slot_key + "|via")
                                 % len(candidates)]
            direct = _demo_duration(from_crs, to_crs, slot_key)
            leg1_min = _DEMO_PAIR_DURATIONS.get(
                _pair_key(from_crs, via),
                max(10, round(direct * 0.55)))
            leg2_min = _DEMO_PAIR_DURATIONS.get(
                _pair_key(via, to_crs),
                max(10, round(direct * 0.5)))
            wait = 6 + _hash_int(slot_key + "|wait") % 7
            arr1 = dep + timedelta(minutes=leg1_min)
            dep2 = arr1 + timedelta(minutes=wait)
            arr2 = dep2 + timedelta(minutes=leg2_min)
            legs = [
                _demo_leg(from_crs, via, dep, arr1,
                          slot_key + "|leg1",
                          _demo_operator(from_crs, via, slot_key),
                          delay, False, from_name=from_name),
                _demo_leg(via, to_crs, dep2, arr2,
                          slot_key + "|leg2",
                          _demo_operator(via, to_crs, slot_key + "|leg2"),
                          0, False, to_name=to_name),
            ]
        else:
            arr = dep + timedelta(
                minutes=_demo_duration(from_crs, to_crs, slot_key))
            legs = [_demo_leg(
                from_crs, to_crs, dep, arr,
                slot_key + "|direct",
                _demo_operator(from_crs, to_crs, slot_key),
                delay, cancelled,
                from_name=from_name, to_name=to_name)]
        journeys.append(_jm_journey(
            legs=legs, source="demo", note=_DEMO_PLAN_NOTE, demo=True))
    return sort_journeys(filter_departures(
        journeys, int(anchor.timestamp())))[:8]


def _live_plan(from_crs, to_crs, anchor, from_name, to_name) -> list[dict]:
    """Direct live journeys from the Darwin departure board filtered
    to the destination (filterCrs), with the arrival time/platform
    at the destination taken from each service's calling points.
    Detail lookups are bounded to 8 (and cached by
    live_service_details); a service whose details fail or do not
    call at the destination is omitted rather than given invented
    times. Darwin boards are live-only, so departures are today's
    and anything before ``when`` is dropped — planning for tomorrow
    honestly returns []."""
    board = live_board(from_crs, to=to_crs, rows=20)
    now = datetime.now(_LONDON_TZ)
    anchor_ts = int(anchor.timestamp())
    from_station = _jm_station(
        from_name or board.get("station_name")
        or _STATION_NAMES.get(from_crs, from_crs), from_crs, "uk")
    to_station = _jm_station(
        to_name or _STATION_NAMES.get(to_crs, to_crs), to_crs, "uk")
    journeys = []
    attempts = 0
    for svc in board.get("services") or []:
        if len(journeys) >= 8 or attempts >= 8:
            break
        service_id = svc.get("service_id") or ""
        dep_ts = _hhmm_ts(svc.get("scheduled") or "", now)
        if not service_id or dep_ts is None or dep_ts < anchor_ts - DEPARTURE_GRACE_SECONDS:
            continue
        attempts += 1
        try:
            details = live_service_details(service_id)
        except Exception:  # noqa: BLE001 — omit, never invent times
            continue
        point = next(
            (cp for cp in details.get("calling_points") or []
             if (cp.get("crs") or "").upper() == to_crs
             and cp.get("scheduled_ts")
             and cp["scheduled_ts"] > dep_ts), None)
        if point is None:
            continue
        cancelled = bool(svc.get("cancelled")
                         or details.get("cancelled")
                         or point.get("cancelled"))
        platform = svc.get("platform") or details.get("platform") or None
        journeys.append(_jm_journey(
            legs=[_jm_leg(
                uid=svc.get("uid") or service_id,
                operator=svc.get("operator") or details.get("operator")
                or "",
                from_station=from_station, to_station=to_station,
                dep=datetime.fromtimestamp(dep_ts, _LONDON_TZ),
                arr=datetime.fromtimestamp(point["scheduled_ts"],
                                           _LONDON_TZ),
                dep_platform=platform,
                arr_platform=point.get("platform") or None,
                platform_note=(None if platform
                               else "platform announced later"),
                delay_minutes=(None if cancelled
                               else svc.get("delay_minutes")),
                cancelled=cancelled, service_id=service_id,
                service_country="uk")],
            source="darwin",
            note="Direct trains · live National Rail Darwin"))
    return sort_journeys(filter_departures(
        journeys, anchor_ts))[:8]


def plan_journey(from_crs, to_crs, when=None, from_name=None,
                 to_name=None) -> list[dict]:
    """Journey planner for UK CRS pairs. Live Darwin direct trains
    when a key is configured; otherwise deterministic DEMO
    journeys (direct + one-change, every journey demo=True with a
    DEMO note) so the planner works end to end without a key.
    ``when`` defaults to now (Europe/London; naive means London).
    """
    from_crs = str(from_crs or "").strip().upper()
    to_crs = str(to_crs or "").strip().upper()
    if not from_crs or not to_crs or from_crs == to_crs:
        return []
    if when is None:
        anchor = datetime.now(_LONDON_TZ)
    elif when.tzinfo is None:
        anchor = when.replace(tzinfo=_LONDON_TZ)
    else:
        anchor = when.astimezone(_LONDON_TZ)
    if darwin_configured():
        return _live_plan(from_crs, to_crs, anchor, from_name, to_name)
    return _demo_plan(from_crs, to_crs, anchor, from_name, to_name)
