"""Switzerland provider: opentransportdata.swiss + search.ch.

Standalone by design: stdlib + src.cache only, no import of
src.europe (the parent wires this provider in; importing europe
here would risk a circular import). Dict shapes mirror the common
model documented in src/europe.py / src/austria.py:

  service {service_id, uid, operator, scheduled "HH:MM",
           scheduled_date, scheduled_ts,
           expected "HH:MM"|"Cancelled", platform, status,
           delay_minutes int|None, cancelled, cancel_reason,
           delay_reason, occupancy "low"|"medium"|"high"|None,
           destination+destination_crs (departure)
           or origin+origin_crs (arrival)}
  board   {source, country, station "CH:<id>", station_id,
           station_name, generated_at, kind, filter_to, services,
           note}
  details {source, country, service_id, uid, operator, scheduled,
           expected, platform, cancelled, origin, destination,
           calling_points, note}   (no live_position: none exists)
  calling point {name, crs (station id), scheduled, expected,
                 actual, platform, cancelled, scheduled_ts,
                 expected_ts, delay_minutes, arrived, departed,
                 lat, lon, border, country, occupancy}

``expected`` is always a clock time (or "Cancelled"); lateness is
carried by ``status``/``delay_minutes``. All times Europe/Zurich.
``border`` marks the first calling point after a country change
(country itself comes from the station-id prefix: 85 ch, 83 it,
80 de, 81 at, 87 fr).

Upstreams (verified live 6 Dec 2026, samples in /tmp/ch-research/),
both keyless:

  * transport.opendata.ch/v1 — /stationboard (departures),
    /trip?id=&date= and /trip?number=&date= (details). Past and
    future boards both work; showCancelled=1 is required or
    cancelled trains vanish. No fixed rate limit published, but
    boards/details are cached 60s and coalesced anyway.
  * search.ch/timetable/api — completion.en.json (station search)
    and stationboard.en.json (arrivals). Limit 10080 boards/day
    per IP, so arrivals are cached hard (60s, coalesced) too.

Why two upstreams: opendata.ch arrivals boards are broken for
origin purposes — the entry's stop carries the board time in
``departure`` with ``arrival`` null, ``to`` is the destination
(often the board station itself) and the origin is absent.
search.ch arrivals carry the origin as ``terminal``. Departures
stay on opendata.ch because only it carries the trip id that
makes service details resolvable.

Verified traps handled here:
  * opendata.ch coordinates are swapped vs convention:
    coordinate.x is LATITUDE, coordinate.y is LONGITUDE.
  * Board ``name`` is the zero-padded train number ("000714");
    ``number`` is the line for domestic trains (IC 1) but the
    padded number itself for EC/ICE ("000033"). uid is therefore
    category + (number if number != name else int(name)):
    "IC 1", "EC 33", "S 6". Train number is always int(name).
  * ``prognosis.arrival``/``departure`` are garbage at journey
    ends (a departure-board origin shows a prognosis arrival
    before its departure); only ``delay`` is used, never the
    prognosis times. ``prognosis.platform``, when present, is
    the changed platform and wins over ``platform``.
  * Board passList is truncated twice over: it starts at the
    board station and is length-capped (Chiasso->Biasca ends at
    Mendrisio), so destination_crs is only taken from its last
    stop when that stop's name equals ``to``. /trip passList is
    the full journey.
  * search.ch completion returns foreign stations and tram/bus/
    address entries; search keeps iconclass train/strain with an
    85-prefixed (Swiss) id. Border stations (Domodossola
    8301003, Como 8301307) are deliberately NOT searchable —
    stitching uses known ids, and boards/details accept any id.
  * search.ch delays are "+5" strings, "X" means cancelled, and
    the field is simply absent on past boards (past delays are
    mostly absent upstream; delay_minutes is then None and the
    status reads "Scheduled").
  * Swiss data starts at the border: Gotthard ECs appear from
    Como S. Giovanni, Simplon ECs from Domodossola. The Milano
    leg is absent unless the parent stitches the Italian leg.
    Foreign calling points carry no platform.
  * /trip?number= returns at most ~20 trips sharing the number
    (EC 46 sits among regional R 46s, buses, funiculars);
    categoryCode <= 5 is rail (0 ICE/TGV, 1 EC/IC, 2 IR/PE,
    3 RE/R, 5 S; 6 bus, 7 FUN/PB, 9 tram).

Service id scheme (parent decision):
  CH:{yyyymmdd}:{trainNumber}:{tripId}   departures / details
  CH:{yyyymmdd}:{trainNumber}:n{trainNumber}   arrivals
The n-form has no trip id (search.ch does not publish one), so
details resolve via /trip?number=&date= filtered by the station
and scheduled time learned when the arrivals board minted the
id (in-process registry), falling back to a unique rail
candidate or a ``when`` tie-break; a genuinely ambiguous
deep link raises rather than guessing the wrong train. The
date in an n-form id is the scheduled date at the board
station, which for an after-midnight arrival is the day after
the trip date, so resolution retries date-1. Details preserve
the requested service_id, mirroring Austria.

Caching: raw upstream payloads in a TTLCache with coalescing —
boards/details 60s, search 300s. One retry on timeout; other
upstream failures raise RuntimeError with a clear message.

Journey planner: plan() is opendata.ch /connections (from/to id
or name, date/time, limit, transportations[]=train) behind the
normalised src.journey_model shapes; unlike boards, connections
carry the Italian leg (Milano Centrale -> Zürich HB verified
live), though foreign platforms are still unpublished.
"""
from __future__ import annotations

import json
import re
import socket
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from src.cache import TTLCache
from src.persistent_cache import register_cache as _register_persistent
from src.journey_model import filter_departures
from src.journey_model import journey as _journey
from src.journey_model import leg as _leg
from src.journey_model import sort_journeys
from src.journey_model import station as _station

TIMEOUT = 20
UA = "uk-train-tracker/0.1"
OPENDATA_BASE = "https://transport.opendata.ch/v1"
SEARCH_BASE = "https://search.ch/timetable/api"

BOARD_CACHE_TTL_SECONDS = 90.0
DETAILS_CACHE_TTL_SECONDS = 60.0
SEARCH_CACHE_TTL_SECONDS = 600.0
PLAN_CACHE_TTL_SECONDS = 60.0
_cache = TTLCache(max_entries=400)
_register_persistent("switzerland", _cache)

CH_NOTE = (
    "Timetable data: opentransportdata.swiss (via "
    "transport.opendata.ch) and search.ch — keyless community "
    "endpoints; may change without notice. Swiss data starts at "
    "the border (Como/Domodossola), so Milano legs are absent "
    "unless stitched from the Italian provider; foreign "
    "platforms are not published, past delays are mostly "
    "absent, and there is no live position — position is "
    "estimated from the timetable."
)

# Major stations seeded so search ranks them first and answers
# even if search.ch is unreachable. Ids/coords verified live
# 6 Dec 2026 via opendata.ch /locations (x=lat, y=lon there).
# ``aliases`` are extra search names users type.
SEED_STATIONS = [
    {"stationName": "Zürich HB", "stationId": "8503000",
     "lat": 47.378176, "lon": 8.540212,
     "aliases": ["Zürich Hauptbahnhof", "Zurich HB"]},
    {"stationName": "Bern", "stationId": "8507000",
     "lat": 46.948831, "lon": 7.439129, "aliases": ["Berne"]},
    {"stationName": "Genève", "stationId": "8501008",
     "lat": 46.210212, "lon": 6.142455,
     "aliases": ["Geneva", "Genf", "Genève Cornavin",
                 "Geneva Cornavin"]},
    {"stationName": "Basel SBB", "stationId": "8500010",
     "lat": 47.547413, "lon": 7.589560,
     "aliases": ["Basel", "Bâle"]},
    {"stationName": "Luzern", "stationId": "8505000",
     "lat": 47.050176, "lon": 8.310180, "aliases": ["Lucerne"]},
    {"stationName": "Lugano", "stationId": "8505300",
     "lat": 46.005502, "lon": 8.946996, "aliases": []},
    {"stationName": "Chiasso", "stationId": "8505307",
     "lat": 45.832170, "lon": 9.031446, "aliases": []},
    {"stationName": "Lausanne", "stationId": "8501120",
     "lat": 46.516793, "lon": 6.629091, "aliases": []},
    {"stationName": "Winterthur", "stationId": "8506000",
     "lat": 47.500333, "lon": 8.723818, "aliases": []},
    {"stationName": "St. Gallen", "stationId": "8506302",
     "lat": 47.423177, "lon": 9.369896,
     "aliases": ["St Gallen", "Sankt Gallen", "Saint Gallen"]},
]
_SEED_BY_ID = {s["stationId"]: s for s in SEED_STATIONS}

# station id -> display name / (lat, lon), seeded and learned
# from every payload seen. Resolves board station names when a
# payload omits its own station block.
_known_names: dict[str, str] = {
    s["stationId"]: s["stationName"] for s in SEED_STATIONS}
_known_coords: dict[str, tuple] = {
    s["stationId"]: (s["lat"], s["lon"]) for s in SEED_STATIONS}

# n-form service_id -> {station_id, scheduled_ts, uid} learned
# when an arrivals board minted the id; details resolution
# filters /trip?number= candidates by it. Bounded FIFO.
_learned_services: dict[str, dict] = {}
_LEARNED_CAP = 500

_OPERATOR_PRETTY = {
    "BLS-bls": "BLS",
    "SOB-sob": "SOB",
    "MGB-bvz": "MGB",
    "TRN-cmn": "TRN",
}

_COUNTRY_BY_PREFIX = {
    "85": "ch", "83": "it", "80": "de", "81": "at", "87": "fr",
}

_RAIL_CATEGORIES = {
    "EC", "IC", "ICE", "TGV", "RJ", "NJ", "EN", "IR", "RE", "R",
    "S", "PE", "ICN", "EXT",
}


# ------------------------------------------------------------ helpers

def _fold(text: str) -> str:
    """Lowercase, diacritics stripped, ß->ss, punctuation spaced:
    "Zürich HB" -> "zurich hb", "St. Gallen" -> "st gallen"."""
    decomposed = unicodedata.normalize("NFD", text or "")
    plain = "".join(c for c in decomposed if not unicodedata.combining(c))
    plain = plain.replace("ß", "ss").replace("ẞ", "ss")
    return re.sub(r"[^a-z0-9]+", " ", plain.lower()).strip()


def _search_rank(name: str, needle: str) -> int | None:
    """0 exact, 1 prefix, 2 word-prefix, 3 all-tokens-substring,
    None when the name does not match the query at all."""
    n, q = _fold(name), _fold(needle)
    if not q:
        return None
    if n == q:
        return 0
    if n.startswith(q):
        return 1
    name_tokens, query_tokens = n.split(), q.split()
    if all(any(nt.startswith(qt) for nt in name_tokens)
           for qt in query_tokens):
        return 2
    if all(qt in n for qt in query_tokens):
        return 3
    return None


def _hhmm(dt: datetime) -> str:
    return dt.strftime("%H:%M")


def _expected(scheduled: datetime, delay_minutes: int | None,
              cancelled: bool) -> str:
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


def _occupancy(value) -> str | None:
    """capacity2nd 1/2/3 -> low/medium/high, else None."""
    if isinstance(value, bool):
        return None
    return {1: "low", 2: "medium", 3: "high"}.get(value)


def _operator(value) -> str:
    raw = str(value or "").strip()
    return _OPERATOR_PRETTY.get(raw, raw)


def _train_number(name) -> int | None:
    digits = re.sub(r"\D", "", str(name or ""))
    return int(digits) if digits else None


def _uid(category, number, name) -> str:
    """category + line, or category + train number when the
    upstream repeats the padded number as the line (EC/ICE):
    ("IC","1","000714") -> "IC 1"; ("EC","000033","000033")
    -> "EC 33"; ("S","6","018637") -> "S 6"."""
    cat = str(category or "").strip().upper()
    num = str(number or "").strip()
    padded = str(name or "").strip()
    if num and num != padded:
        line = num
    else:
        train = _train_number(name)
        line = str(train) if train is not None else num
    if cat and line:
        return f"{cat} {line}"
    return cat or line


def _country_for_id(station_id) -> str | None:
    return _COUNTRY_BY_PREFIX.get(str(station_id or "")[:2])


def _is_rail(entry: dict) -> bool:
    code = entry.get("categoryCode")
    if isinstance(code, int) and not isinstance(code, bool):
        return code <= 5
    return str(entry.get("category") or "").upper() in _RAIL_CATEGORIES


def _learn_station(station_id, name, lat=None, lon=None) -> None:
    sid = str(station_id or "").strip()
    if not sid:
        return
    if name:
        _known_names.setdefault(sid, str(name).strip())
    if isinstance(lat, (int, float)) and isinstance(lon, (int, float)):
        _known_coords.setdefault(sid, (float(lat), float(lon)))


def _learn_opendata_station(station) -> None:
    if not isinstance(station, dict):
        return
    coord = station.get("coordinate") or {}
    # Trap: opendata.ch x is latitude, y is longitude.
    _learn_station(station.get("id"), station.get("name"),
                   coord.get("x"), coord.get("y"))


def _register_learned(service_id: str, station_id: str,
                      scheduled: datetime, uid: str) -> None:
    _learned_services.pop(service_id, None)
    _learned_services[service_id] = {
        "station_id": station_id,
        "scheduled_ts": int(scheduled.timestamp()),
        "uid": uid,
    }
    while len(_learned_services) > _LEARNED_CAP:
        _learned_services.pop(next(iter(_learned_services)))


def _parse_yyyymmdd(value):
    s = re.sub(r"\D", "", str(value or ""))
    if len(s) != 8:
        return None
    try:
        return datetime.strptime(s, "%Y%m%d").date()
    except ValueError:
        return None


def _platform(stop: dict) -> str:
    prognosis = stop.get("prognosis") or {}
    value = prognosis.get("platform") or stop.get("platform")
    return str(value) if value not in (None, "") else ""


def _delay_value(value) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _parse_search_delay(value) -> tuple[int | None, bool]:
    """search.ch "+5"/"-2"/"X"/absent -> (delay, cancelled)."""
    if value is None:
        return None, False
    text = str(value).strip()
    if text.upper() == "X":
        return None, True
    try:
        return int(text), False
    except ValueError:
        return None, False


# ------------------------------------------------------------ provider

class SwitzerlandProvider:
    country = "ch"
    label = "opentransportdata.swiss"
    source = "opendata-ch"
    tz = ZoneInfo("Europe/Zurich")
    note = CH_NOTE
    verified_live = True
    opendata_base = OPENDATA_BASE
    search_base = SEARCH_BASE

    # -- upstream -------------------------------------------------

    def _get_json(self, url: str):
        """One GET -> parsed JSON. Raises RuntimeError on HTTP
        failure / non-JSON; one retry on timeout. This is the
        stub point for tests."""
        last_exc: Exception | None = None
        for attempt in (0, 1):
            request = urllib.request.Request(
                url, headers={"User-Agent": UA,
                              "Accept": "application/json"})
            try:
                with urllib.request.urlopen(request,
                                            timeout=TIMEOUT) as resp:
                    return json.loads(resp.read().decode())
            except urllib.error.HTTPError as exc:
                detail = exc.read().decode(errors="replace")[:300]
                raise RuntimeError(
                    f"{self.label} HTTP {exc.code}: {detail}") from exc
            except (TimeoutError, socket.timeout) as exc:
                last_exc = exc
                if attempt == 0:
                    continue
                raise RuntimeError(
                    f"{self.label} request timed out") from exc
            except urllib.error.URLError as exc:
                if isinstance(exc.reason, (TimeoutError, socket.timeout)) \
                        and attempt == 0:
                    last_exc = exc
                    continue
                raise RuntimeError(
                    f"{self.label} request failed: {exc}") from exc
            except ValueError as exc:
                raise RuntimeError(
                    f"{self.label} returned non-JSON data") from exc
        raise RuntimeError(  # pragma: no cover - loop always returns/raises
            f"{self.label} request failed: {last_exc}")

    @staticmethod
    def _bucket(when: datetime) -> datetime:
        """Floor to the minute so repeat boards inside a minute
        share one upstream call (selection against the caller's
        exact anchor happens in get_board)."""
        return when.replace(second=0, microsecond=0)

    def _departures_raw(self, ext_id: str, when: datetime,
                        limit: int) -> dict:
        bucket = self._bucket(when.astimezone(self.tz))
        params = [("id", ext_id), ("limit", limit),
                  ("transportations[]", "train"),
                  ("showCancelled", "1"),
                  ("datetime", bucket.strftime("%Y-%m-%d %H:%M"))]
        url = (f"{self.opendata_base}/stationboard?"
               + urllib.parse.urlencode(params))
        return _cache.get_or_fetch(
            ("ch-board-dep", ext_id, bucket.strftime("%Y%m%d%H%M"),
             limit),
            BOARD_CACHE_TTL_SECONDS, lambda: self._get_json(url))

    def _arrivals_raw(self, ext_id: str, when: datetime,
                      limit: int) -> dict:
        bucket = self._bucket(when.astimezone(self.tz))
        params = [("stop", ext_id), ("limit", limit),
                  ("show_tracks", "1"), ("show_delays", "1"),
                  ("show_trackchanges", "1"),
                  ("show_subsequent_stops", "1"),
                  ("transportation_types", "train"),
                  ("mode", "arrival"),
                  ("date", bucket.strftime("%m/%d/%Y")),
                  ("time", bucket.strftime("%H:%M"))]
        url = (f"{self.search_base}/stationboard.en.json?"
               + urllib.parse.urlencode(params))
        return _cache.get_or_fetch(
            ("ch-board-arr", ext_id, bucket.strftime("%Y%m%d%H%M"),
             limit),
            BOARD_CACHE_TTL_SECONDS, lambda: self._get_json(url))

    def _completion_raw(self, q: str):
        params = [("term", q), ("show_ids", "1"),
                  ("show_coordinates", "1")]
        url = (f"{self.search_base}/completion.en.json?"
               + urllib.parse.urlencode(params))
        return _cache.get_or_fetch(
            ("ch-search", _fold(q)), SEARCH_CACHE_TTL_SECONDS,
            lambda: self._get_json(url))

    def _trip_by_id_raw(self, trip_id: str, date_iso: str) -> dict:
        params = [("id", trip_id), ("date", date_iso)]
        url = (f"{self.opendata_base}/trip?"
               + urllib.parse.urlencode(params))
        return _cache.get_or_fetch(
            ("ch-trip-id", trip_id, date_iso),
            DETAILS_CACHE_TTL_SECONDS, lambda: self._get_json(url))

    def _trips_by_number_raw(self, number: int, date_iso: str) -> dict:
        params = [("number", number), ("date", date_iso)]
        url = (f"{self.opendata_base}/trip?"
               + urllib.parse.urlencode(params))
        return _cache.get_or_fetch(
            ("ch-trip-number", number, date_iso),
            DETAILS_CACHE_TTL_SECONDS, lambda: self._get_json(url))

    # -- time parsing ---------------------------------------------

    def _parse_iso(self, value) -> datetime | None:
        """opendata.ch ISO ("2026-12-06T10:30:00+0100") -> aware
        Europe/Zurich datetime."""
        if not value:
            return None
        try:
            dt = datetime.fromisoformat(str(value).strip())
        except ValueError:
            return None
        if dt.tzinfo is None:
            return dt.replace(tzinfo=self.tz)
        return dt.astimezone(self.tz)

    def _parse_search_time(self, value) -> datetime | None:
        """search.ch naive local time ("2026-12-06 10:27:00")."""
        if not value:
            return None
        try:
            dt = datetime.strptime(str(value).strip(),
                                   "%Y-%m-%d %H:%M:%S")
        except ValueError:
            try:
                dt = datetime.strptime(str(value).strip(),
                                       "%Y-%m-%d %H:%M")
            except ValueError:
                return None
        return dt.replace(tzinfo=self.tz)

    def _anchor(self, when: datetime | None) -> datetime:
        if when is None:
            return datetime.now(self.tz)
        if when.tzinfo is None:
            return when.replace(tzinfo=self.tz)
        return when.astimezone(self.tz)

    @staticmethod
    def _normalise_station(station: str) -> str:
        ext_id = str(station or "").strip()
        if ext_id.upper().startswith("CH:"):
            ext_id = ext_id[3:]
        return ext_id

    # -- search ---------------------------------------------------

    def search_stations(self, q: str) -> list[dict]:
        query = (q or "").strip()
        if not query:
            return []
        candidates: dict[str, dict] = {}

        def alias_rank(alias: str) -> int | None:
            # Aliases match strictly: exact, token-boundary
            # prefix, or all query tokens exact. Loose prefix
            # matching would surface Genève (alias "Geneva
            # Cornavin") for "Gen..." fragments it should not.
            a, needle = _fold(alias), _fold(query)
            if a == needle:
                return 0
            if a.startswith(needle + " "):
                return 1
            if needle and all(t in a.split()
                              for t in needle.split()):
                return 2
            return None

        def add(ext_id, name, lat, lon, seed, aliases=()):
            ranks = [_search_rank(name, query)]
            ranks += [alias_rank(a) for a in aliases]
            ranks = [r for r in ranks if r is not None]
            if not ranks:
                return
            rank = min(ranks)
            # A seed matching exactly or by prefix outranks a
            # same-prefix minor station ("Bern" the seed vs
            # "Bern Bümpliz Nord" the halt).
            effective = 0 if seed and rank <= 1 else rank
            entry = {
                "stationName": str(name).strip(),
                "stationId": str(ext_id),
                "lat": lat, "lon": lon,
                "_sort": (effective, 0 if seed else 1, rank,
                          len(str(name))),
            }
            old = candidates.get(str(ext_id))
            if old is None or entry["_sort"] < old["_sort"]:
                candidates[str(ext_id)] = entry

        for seed in SEED_STATIONS:
            add(seed["stationId"], seed["stationName"], seed["lat"],
                seed["lon"], True, seed["aliases"])

        def seeded_only() -> list[dict]:
            ranked = sorted(candidates.values(),
                            key=lambda e: e["_sort"])
            return [{"stationName": e["stationName"],
                     "stationId": e["stationId"],
                     "lat": e["lat"], "lon": e["lon"]}
                    for e in ranked[:10]]

        try:
            payload = self._completion_raw(query)
        except Exception:
            # Upstream unreachable: seeds still answer the major
            # stations; with no seed match, surface the failure.
            if candidates:
                return seeded_only()
            raise
        for item in payload if isinstance(payload, list) else []:
            if not isinstance(item, dict):
                continue
            icon = str(item.get("iconclass") or "")
            ext_id = str(item.get("id") or "").strip()
            name = str(item.get("label") or "").strip()
            if icon in ("sl-icon-type-train", "sl-icon-type-strain") \
                    and ext_id and name:
                _learn_station(ext_id, name,
                               item.get("lat"), item.get("lon"))
            # Swiss rail stations only: completion also returns
            # foreign stations (Milano Centrale 8301700), tram/bus
            # stops and addresses. Border stitching uses known
            # ids, so search stays domestic (85-prefixed).
            if icon not in ("sl-icon-type-train",
                            "sl-icon-type-strain"):
                continue
            if not ext_id.startswith("85") or not name:
                continue
            lat = item.get("lat")
            lon = item.get("lon")
            add(ext_id, name,
                float(lat) if isinstance(lat, (int, float)) else None,
                float(lon) if isinstance(lon, (int, float)) else None,
                ext_id in _SEED_BY_ID)
        ranked = sorted(candidates.values(), key=lambda e: e["_sort"])
        # Dedupe identical display names, keeping the best id.
        seen: set[str] = set()
        out = []
        for entry in ranked:
            key = _fold(entry["stationName"])
            if key in seen:
                continue
            seen.add(key)
            out.append({"stationName": entry["stationName"],
                        "stationId": entry["stationId"],
                        "lat": entry["lat"], "lon": entry["lon"]})
            if len(out) >= 10:
                break
        return out

    # -- boards ---------------------------------------------------

    def _service_dict(self, service_id: str, uid: str, operator: str,
                      scheduled: datetime, delay: int | None,
                      cancelled: bool, platform: str,
                      occupancy) -> dict:
        return {
            "service_id": service_id,
            "uid": uid,
            "operator": operator,
            "scheduled": _hhmm(scheduled),
            "scheduled_date": scheduled.date().isoformat(),
            "scheduled_ts": int(scheduled.timestamp()),
            "expected": _expected(scheduled, delay, cancelled),
            "platform": platform,
            "status": _status(delay, cancelled),
            "delay_minutes": delay,
            "cancelled": cancelled,
            "cancel_reason": ("Cancelled by operator"
                              if cancelled else ""),
            "delay_reason": "",
            "occupancy": occupancy,
        }

    def _parse_departures(self, payload: dict,
                          station_id: str) -> tuple[str, list[tuple]]:
        """opendata.ch stationboard -> (station_name, entries),
        each entry (scheduled_dt, service_dict)."""
        if not isinstance(payload, dict) \
                or not isinstance(payload.get("station"), dict):
            raise RuntimeError(
                f"{self.label} does not know station {station_id}")
        station = payload["station"]
        _learn_opendata_station(station)
        station_name = (
            _SEED_BY_ID.get(station_id, {}).get("stationName")
            or str(station.get("name") or "").strip()
            or _known_names.get(station_id)
            or station_id)
        entries: list[tuple] = []
        for item in payload.get("stationboard") or []:
            if not isinstance(item, dict):
                continue
            stop = item.get("stop") or {}
            _learn_opendata_station(stop.get("station"))
            scheduled = (self._parse_iso(stop.get("departure"))
                         or self._parse_iso(stop.get("arrival")))
            train = _train_number(item.get("name"))
            if scheduled is None or train is None:
                continue
            delay = _delay_value(stop.get("delay"))
            cancelled = bool(item.get("cancelled"))
            uid = _uid(item.get("category"), item.get("number"),
                       item.get("name"))
            trip = item.get("trip") or {}
            trip_id = str(trip.get("id") or "").strip()
            trip_day = _parse_yyyymmdd(trip.get("date")) \
                or scheduled.date()
            if trip_id:
                service_id = (f"CH:{trip_day:%Y%m%d}:{train}:"
                              f"{trip_id}")
            else:
                service_id = (f"CH:{scheduled:%Y%m%d}:{train}:"
                              f"n{train}")
                _register_learned(service_id, station_id, scheduled,
                                  uid)
            destination = str(item.get("to") or "").strip()
            destination_crs = ""
            pass_list = item.get("passList") or []
            for point in pass_list:
                if isinstance(point, dict):
                    _learn_opendata_station(point.get("station"))
            if pass_list and isinstance(pass_list[-1], dict):
                last = pass_list[-1].get("station") or {}
                # passList is length-capped, so its last stop is
                # the destination only when the name agrees.
                if str(last.get("name") or "").strip() == destination:
                    destination_crs = str(last.get("id") or "")
            prognosis = stop.get("prognosis") or {}
            occupancy = _occupancy(item.get("capacity2nd"))
            if occupancy is None:
                occupancy = _occupancy(prognosis.get("capacity2nd"))
            svc = self._service_dict(
                service_id, uid, _operator(item.get("operator")),
                scheduled, delay, cancelled, _platform(stop),
                occupancy)
            svc["destination"] = destination
            svc["destination_crs"] = destination_crs
            entries.append((scheduled, svc))
        entries.sort(key=lambda e: e[0])
        return station_name, entries

    def _parse_arrivals(self, payload: dict,
                        station_id: str) -> tuple[str, list[tuple]]:
        """search.ch stationboard (mode=arrival) ->
        (station_name, entries). ``terminal`` is the ORIGIN."""
        if not isinstance(payload, dict) \
                or not isinstance(payload.get("stop"), dict):
            raise RuntimeError(
                f"{self.label} does not know station {station_id}")
        stop_block = payload["stop"]
        _learn_station(stop_block.get("id"), stop_block.get("name"),
                       stop_block.get("lat"), stop_block.get("lon"))
        station_name = (
            _SEED_BY_ID.get(station_id, {}).get("stationName")
            or str(stop_block.get("name") or "").strip()
            or _known_names.get(station_id)
            or station_id)
        entries: list[tuple] = []
        for item in payload.get("connections") or []:
            if not isinstance(item, dict):
                continue
            scheduled = self._parse_search_time(item.get("time"))
            train = _train_number(item.get("*Z"))
            if scheduled is None or train is None:
                continue
            delay, cancelled = _parse_search_delay(
                item.get("arr_delay"))
            if item.get("arr_delay") is None \
                    and item.get("dep_delay") is not None:
                delay, dep_cancelled = _parse_search_delay(
                    item.get("dep_delay"))
                cancelled = cancelled or dep_cancelled
            elif str(item.get("dep_delay") or "").strip().upper() \
                    == "X":
                cancelled = True
            uid = _uid(item.get("*G"), item.get("*L"),
                       item.get("*Z"))
            service_id = f"CH:{scheduled:%Y%m%d}:{train}:n{train}"
            _register_learned(service_id, station_id, scheduled, uid)
            terminal = item.get("terminal") or {}
            _learn_station(terminal.get("id"), terminal.get("name"),
                           terminal.get("lat"), terminal.get("lon"))
            track = item.get("track")
            svc = self._service_dict(
                service_id, uid, _operator(item.get("operator")),
                scheduled, delay, cancelled,
                str(track) if track not in (None, "") else "",
                None)
            svc["origin"] = str(terminal.get("name") or "").strip()
            svc["origin_crs"] = str(terminal.get("id") or "")
            entries.append((scheduled, svc))
        entries.sort(key=lambda e: e[0])
        return station_name, entries

    def _board_entries(self, ext_id: str, kind: str, when: datetime,
                       limit: int) -> tuple[str, list[tuple]]:
        limit = max(1, min(100, int(limit)))
        if kind == "arrival":
            return self._parse_arrivals(
                self._arrivals_raw(ext_id, when, limit), ext_id)
        return self._parse_departures(
            self._departures_raw(ext_id, when, limit), ext_id)

    def _board_dict(self, station_id: str, station_name: str,
                    kind: str, services: list,
                    filter_to: str | None) -> dict:
        return {
            "source": self.source,
            "country": self.country,
            "station": f"CH:{station_id}",
            "station_id": station_id,
            "station_name": station_name,
            "generated_at": datetime.now(self.tz).isoformat(
                timespec="seconds"),
            "kind": kind,
            "filter_to": filter_to,
            "services": services,
            "note": self.note,
        }

    def board_at(self, ext_id: str, when: datetime | None = None,
                 kind: str = "departure", rows: int = 20) -> dict:
        """Board of upcoming services from ``when`` (no recent
        side). Raw-ish helper for parent stitching/anchoring."""
        ext_id = self._normalise_station(ext_id)
        anchor = self._anchor(when)
        rows = max(1, min(50, int(rows)))
        station_name, entries = self._board_entries(
            ext_id, kind, anchor, rows + 10)
        services = [svc for sched, svc in entries
                    if sched >= anchor][:rows]
        return self._board_dict(ext_id, station_name, kind,
                                services, None)

    def get_board(self, station: str, kind: str = "departure",
                  rows: int = 10, to: str | None = None,
                  when: datetime | None = None,
                  recent_cap: int | None = None) -> dict:
        """Board as of ``when`` (default now, past and future both
        supported): up to ``rows`` upcoming plus up to
        ``recent_cap`` just-departed/arrived (default 5, Italy
        semantics), sorted by scheduled time.

        One query slightly before the anchor usually covers both
        sides. At a busy station (Zürich HB: a train a minute)
        that window can end before ``rows`` upcoming are covered,
        and at a quiet station the recent side can start before
        the query — so a top-up query at the anchor (upcoming
        short) or two hours back (recent short) is merged in
        only when the first query demonstrably fell short. All
        queries are cached/coalesced for 60s; ``to`` filters on
        destination/origin name (substring, diacritic-folded) or
        exact station id, and widens the fetch so matching
        services are not crowded out."""
        ext_id = self._normalise_station(station)
        anchor = self._anchor(when)
        rows = max(1, min(50, int(rows)))
        cap = 5 if recent_cap is None else max(0, min(60,
                                                      int(recent_cap)))
        offset = 0 if cap == 0 else min(60, 10 + cap * 3)
        limit = rows + cap + 10
        if to:
            limit *= 3
        station_name, entries = self._board_entries(
            ext_id, kind, anchor - timedelta(minutes=offset), limit)

        def merge(extra: list[tuple]) -> None:
            seen = {(svc["service_id"], svc["scheduled_ts"])
                    for _s, svc in entries}
            for entry in extra:
                key = (entry[1]["service_id"],
                       entry[1]["scheduled_ts"])
                if key not in seen:
                    entries.append(entry)
                    seen.add(key)
            entries.sort(key=lambda e: e[0])

        def counts() -> tuple[int, int]:
            window_start = anchor - timedelta(hours=2)
            recent = sum(1 for sched, _svc in entries
                         if window_start <= sched < anchor)
            upcoming = sum(1 for sched, _svc in entries
                           if sched >= anchor)
            return recent, upcoming

        _recent, upcoming = counts()
        if upcoming < rows and offset:
            _name, extra = self._board_entries(
                ext_id, kind, anchor,
                (rows + 10) * (3 if to else 1))
            merge(extra)
        recent, _upcoming = counts()
        if cap and recent < cap and offset < 120:
            # Quiet station: recent trains may sit before the
            # first query's start. One look-back query, merged.
            _name, extra = self._board_entries(
                ext_id, kind, anchor - timedelta(hours=2), 100)
            merge(extra)

        window_start = anchor - timedelta(hours=2)
        needle = _fold(to) if to else ""
        recent_services: list[dict] = []
        upcoming_services: list[dict] = []
        for sched, svc in entries:
            if sched < window_start:
                continue
            if to:
                other_crs = (svc.get("destination_crs")
                             or svc.get("origin_crs") or "")
                other_name = (svc.get("destination")
                              or svc.get("origin") or "")
                if other_crs != to and needle not in _fold(other_name):
                    continue
            if sched < anchor:
                recent_services.append(svc)
            elif len(upcoming_services) < rows:
                upcoming_services.append(svc)
        services = (recent_services[-cap:] if cap else []) \
            + upcoming_services
        return self._board_dict(ext_id, station_name, kind,
                                services, to)

    # -- service details ------------------------------------------

    def _parse_trip(self, trip: dict,
                    service_id: str | None = None) -> dict:
        """One /trip entry (full passList) -> details dict."""
        cancelled_trip = bool(trip.get("cancelled"))
        now = datetime.now(self.tz)
        points = []
        previous_country = None
        for stop in trip.get("passList") or []:
            if not isinstance(stop, dict):
                continue
            station = stop.get("station") or {}
            _learn_opendata_station(station)
            station_id = str(station.get("id") or "")
            # Pseudo-stops (0000176 "Bahn-2000-Strecke" style
            # ids, null times) are not calling points.
            if station_id.startswith("0000"):
                continue
            arrival = self._parse_iso(stop.get("arrival"))
            departure = self._parse_iso(stop.get("departure"))
            scheduled = departure or arrival
            if scheduled is None:
                continue
            delay = _delay_value(stop.get("delay"))
            expected_dt = scheduled + timedelta(minutes=delay or 0)
            coord = station.get("coordinate") or {}
            lat, lon = coord.get("x"), coord.get("y")  # x=lat trap
            country = _country_for_id(station_id)
            prognosis = stop.get("prognosis") or {}
            points.append({
                "name": str(station.get("name") or "").strip(),
                "crs": station_id,
                "scheduled": _hhmm(scheduled),
                "expected": _expected(scheduled, delay,
                                      cancelled_trip),
                "actual": "",
                "platform": _platform(stop),
                "cancelled": cancelled_trip,
                "scheduled_ts": int(scheduled.timestamp()),
                "expected_ts": int(expected_dt.timestamp()),
                "delay_minutes": delay,
                "arrived": bool(
                    arrival and arrival
                    + timedelta(minutes=delay or 0) <= now),
                "departed": bool(
                    departure and departure
                    + timedelta(minutes=delay or 0) <= now),
                "lat": float(lat) if isinstance(lat, (int, float))
                       else None,
                "lon": float(lon) if isinstance(lon, (int, float))
                       else None,
                "border": bool(previous_country and country
                               and country != previous_country),
                "country": country,
                "occupancy": _occupancy(prognosis.get("capacity2nd")),
            })
            if country:
                previous_country = country
        if not points:
            raise RuntimeError(
                f"{self.label} returned no calling points for "
                "this train")
        if service_id is None:
            train = _train_number(trip.get("name"))
            trip_block = trip.get("trip") or {}
            trip_day = _parse_yyyymmdd(trip_block.get("date")) \
                or datetime.fromtimestamp(
                    points[0]["scheduled_ts"], self.tz).date()
            trip_id = str(trip_block.get("id") or "").strip()
            suffix = trip_id if trip_id else f"n{train}"
            service_id = f"CH:{trip_day:%Y%m%d}:{train}:{suffix}"
        first, last = points[0], points[-1]
        return {
            "source": self.source,
            "country": self.country,
            "service_id": service_id,
            "uid": _uid(trip.get("category"), trip.get("number"),
                        trip.get("name")),
            "operator": _operator(trip.get("operator")),
            "scheduled": first["scheduled"],
            "expected": first["expected"],
            "platform": first["platform"],
            "cancelled": cancelled_trip,
            "origin": first["name"],
            "destination": last["name"],
            "calling_points": points,
            "note": self.note,
        }

    def _stop_times(self, trip: dict,
                    station_id: str | None = None) -> list[datetime]:
        """Scheduled times at one stop (or every stop)."""
        times = []
        for stop in trip.get("passList") or []:
            if not isinstance(stop, dict):
                continue
            if station_id is not None and str(
                    (stop.get("station") or {}).get("id") or "") \
                    != station_id:
                continue
            for key in ("departure", "arrival"):
                dt = self._parse_iso(stop.get(key))
                if dt is not None:
                    times.append(dt)
        return times

    def _resolve_by_number(self, number: int, day,
                           station_id: str | None = None,
                           approx: datetime | None = None,
                           uid_hint: str | None = None) -> dict | None:
        """Find one trip among /trip?number= candidates.

        Filters to rail categories and the exact train number,
        then: a uid hint narrows if it matches anything; a known
        station must be a calling point (closest stop time to
        ``approx`` wins, >3h away is no match); without a
        station, ``approx`` must sit within 3h of some stop and
        win by a clear margin; with neither, only a unique rail
        candidate resolves. Tries ``day`` then ``day - 1``
        (after-midnight arrivals carry the next day's date).
        Returns None rather than guessing between trains."""
        for candidate_day in (day, day - timedelta(days=1)):
            payload = self._trips_by_number_raw(
                number, candidate_day.isoformat())
            trips = [t for t in (payload.get("trips") or [])
                     if isinstance(t, dict) and _is_rail(t)
                     and _train_number(t.get("name")) == number]
            if uid_hint:
                hinted = [t for t in trips
                          if _uid(t.get("category"),
                                  t.get("number"),
                                  t.get("name")) == uid_hint]
                if hinted:
                    trips = hinted
            if not trips:
                continue
            if station_id is not None:
                scored = []
                for trip in trips:
                    times = self._stop_times(trip, station_id)
                    if not times:
                        continue
                    if approx is not None:
                        score = min(abs((t - approx).total_seconds())
                                    for t in times)
                    else:
                        score = min(t.timestamp() for t in times)
                    scored.append((score, trip))
                if not scored:
                    continue
                scored.sort(key=lambda s: s[0])
                if approx is not None and scored[0][0] > 3 * 3600:
                    continue
                return scored[0][1]
            if approx is not None:
                scored = []
                for trip in trips:
                    times = self._stop_times(trip)
                    if times:
                        scored.append((
                            min(abs((t - approx).total_seconds())
                                for t in times), trip))
                if not scored:
                    continue
                scored.sort(key=lambda s: s[0])
                if scored[0][0] > 3 * 3600:
                    continue
                if len(scored) > 1 \
                        and scored[1][0] - scored[0][0] < 1800:
                    continue  # too close to call; try day-1/None
                return scored[0][1]
            if len(trips) == 1:
                return trips[0]
            return None  # ambiguous deep link: do not guess
        return None

    def get_service_details(self, service_id: str,
                            when: datetime | None = None) -> dict:
        """Resolve CH:{yyyymmdd}:{number}:{tripId|n{number}}.

        Trip-id form goes straight to /trip?id= (empty result
        retries by number). n-form (minted by arrivals boards)
        resolves by number, filtered by the station/time/uid
        learned when the board minted it; ``when`` (the parent's
        replay clock) is only a tie-break for unlearned ids.
        Cached 60s at the raw-payload level; trip-id details
        are additionally cached whole, mirroring Austria."""
        sid = str(service_id or "").strip()
        parts = sid.split(":", 3)
        if len(parts) != 4 or parts[0].upper() != "CH" \
                or not parts[2].isdigit() \
                or _parse_yyyymmdd(parts[1]) is None:
            raise RuntimeError(
                f"Unrecognised Swiss service id: {service_id}")
        if re.fullmatch(r"n\d+", parts[3]):
            return self._resolve_service_details(sid, when)
        return _cache.get_or_fetch(
            ("ch-details", sid), DETAILS_CACHE_TTL_SECONDS,
            lambda: self._resolve_service_details(sid, when))

    def _resolve_service_details(self, service_id: str,
                                 when: datetime | None) -> dict:
        _ch, date_str, number_str, suffix = service_id.split(":", 3)
        day = _parse_yyyymmdd(date_str)
        number = int(number_str)
        learned = _learned_services.get(service_id) or {}
        approx = None
        if learned.get("scheduled_ts"):
            approx = datetime.fromtimestamp(
                learned["scheduled_ts"], self.tz)
        elif when is not None:
            approx = self._anchor(when)
        if not re.fullmatch(r"n\d+", suffix):
            payload = self._trip_by_id_raw(suffix, day.isoformat())
            trips = [t for t in (payload.get("trips") or [])
                     if isinstance(t, dict)]
            exact = [t for t in trips
                     if str((t.get("trip") or {}).get("id") or "")
                     == suffix]
            chosen = exact[0] if exact else (
                trips[0] if trips else None)
            if chosen is not None:
                return self._parse_trip(chosen, service_id)
            # Empty /trip?id= (stale id): retry by number below.
        trip = self._resolve_by_number(
            number, day,
            station_id=learned.get("station_id"),
            approx=approx,
            uid_hint=learned.get("uid"))
        if trip is None:
            raise RuntimeError(
                f"{self.label} could not resolve train {number} "
                f"on {date_str} from service id {service_id}")
        return self._parse_trip(trip, service_id)

    # -- journey planner ------------------------------------------

    def _connections_raw(self, from_query: str, to_query: str,
                         anchor: datetime) -> dict:
        """Raw opendata.ch /connections payload, cached/
        coalesced 60s on a minute-bucketed anchor. Verified
        live 6 Dec 2026 (Zürich HB 8503000 -> Bern 8507000 by
        id; Milano Centrale by name -> Zürich HB cross-border).
        from/to accept a station id or a name."""
        bucket = self._bucket(anchor.astimezone(self.tz))
        params = [("from", from_query), ("to", to_query),
                  ("date", bucket.strftime("%Y-%m-%d")),
                  ("time", bucket.strftime("%H:%M")),
                  ("limit", 12),  # surplus: past departures filtered before cap
                  ("transportations[]", "train")]
        url = (f"{self.opendata_base}/connections?"
               + urllib.parse.urlencode(params))
        return _cache.get_or_fetch(
            ("ch-plan", from_query, to_query,
             bucket.strftime("%Y%m%d%H%M")),
            PLAN_CACHE_TTL_SECONDS, lambda: self._get_json(url))

    def plan(self, from_id: str, to_id: str,
             when: datetime | None = None,
             from_name: str | None = None,
             to_name: str | None = None) -> list[dict]:
        """Journey planner: opendata.ch /connections ->
        normalised journeys (src.journey_model), direct first
        then by arrival, capped at 8. ``when`` may be naive
        (read as Europe/Zurich) or aware. Empty list when no
        connection is found; RuntimeError on upstream failure.

        Endpoint ids may be foreign (Milano Centrale 8301700):
        Swiss data starts at the border for boards, but
        /connections carries the Italian leg. If a numeric id
        resolves to a different station than asked (or to no
        connection at all) and a name was supplied, the search
        is retried once by name — a translated foreign id is
        not always opendata.ch's id for that station.

        Parsing notes (live payload): connections[].sections[]
        with journey {name (padded train number), category,
        number (line, or the padded number for EC/IC — _uid
        handles both), operator, capacity2nd, trip {id, date}}
        plus departure/arrival stop blocks {station {id, name},
        departure/arrival ISO, delay, platform, prognosis
        {platform, capacity2nd}}. Walk sections have journey
        null and are skipped (changes = legs - 1). Leg times
        are scheduled; delay_minutes is the departure delay
        (arrival as fallback), None when unpublished. Foreign
        stops publish no platform: dep_platform is then None
        with platform_note "platform shown at station"."""
        from_query = self._normalise_station(str(from_id or "")) \
            or (from_name or "").strip()
        to_query = self._normalise_station(str(to_id or "")) \
            or (to_name or "").strip()
        if not from_query or not to_query:
            raise RuntimeError(
                f"{self.label} journey search needs both stations")
        anchor = self._anchor(when)
        payload = self._connections_raw(from_query, to_query,
                                        anchor)
        if not isinstance(payload, dict) \
                or not isinstance(payload.get("connections"), list):
            raise RuntimeError(
                f"{self.label} returned no connections data for "
                f"{from_query} -> {to_query}")

        def endpoint_mismatch(block, query: str) -> bool:
            # A numeric id that resolved to a different station
            # id upstream: the id was not this station's.
            if not query.isdigit() or not isinstance(block, dict):
                return False
            resolved = str(block.get("id") or "")
            return bool(resolved) and resolved != query

        name_from = (from_name or "").strip()
        name_to = (to_name or "").strip()
        if (name_from or name_to) and (
                not payload["connections"]
                or endpoint_mismatch(payload.get("from"), from_query)
                or endpoint_mismatch(payload.get("to"), to_query)):
            retry_from = name_from or from_query
            retry_to = name_to or to_query
            if (retry_from, retry_to) != (from_query, to_query):
                retry = self._connections_raw(retry_from, retry_to,
                                              anchor)
                if isinstance(retry, dict) and isinstance(
                        retry.get("connections"), list) \
                        and retry["connections"]:
                    payload = retry

        journeys: list[dict] = []
        seen: set[tuple] = set()
        for con in payload["connections"]:
            if not isinstance(con, dict):
                continue
            legs: list[dict] = []
            broken = False
            for sec in con.get("sections") or []:
                if not isinstance(sec, dict):
                    continue
                jny = sec.get("journey")
                if not isinstance(jny, dict):
                    continue  # walk section: not a rail leg
                dep_stop = sec.get("departure") or {}
                arr_stop = sec.get("arrival") or {}
                dep_dt = self._parse_iso(dep_stop.get("departure"))
                arr_dt = self._parse_iso(arr_stop.get("arrival"))
                if dep_dt is None or arr_dt is None:
                    broken = True
                    break

                def station_of(stop: dict) -> dict:
                    station = stop.get("station") or {}
                    _learn_opendata_station(station)
                    station_id = str(station.get("id") or "")
                    return _station(
                        str(station.get("name") or "").strip()
                        or _known_names.get(station_id)
                        or station_id,
                        station_id,
                        _country_for_id(station_id) or "")

                delay = _delay_value(dep_stop.get("delay"))
                if delay is None:
                    delay = _delay_value(arr_stop.get("delay"))
                cancelled = bool(
                    jny.get("cancelled") or sec.get("cancelled")
                    or dep_stop.get("cancelled")
                    or arr_stop.get("cancelled"))
                train = _train_number(jny.get("name"))
                trip = jny.get("trip") or {}
                trip_id = str(trip.get("id") or "").strip()
                service_id = None
                if trip_id and train is not None:
                    trip_day = _parse_yyyymmdd(trip.get("date")) \
                        or dep_dt.date()
                    service_id = (f"CH:{trip_day:%Y%m%d}:{train}:"
                                  f"{trip_id}")
                occupancy = _occupancy(jny.get("capacity2nd"))
                if occupancy is None:
                    occupancy = _occupancy(
                        (dep_stop.get("prognosis") or {})
                        .get("capacity2nd"))
                dep_platform = _platform(dep_stop) or None
                legs.append(_leg(
                    uid=_uid(jny.get("category"),
                             jny.get("number"), jny.get("name")),
                    operator=_operator(jny.get("operator")),
                    from_station=station_of(dep_stop),
                    to_station=station_of(arr_stop),
                    dep=dep_dt, arr=arr_dt,
                    dep_platform=dep_platform,
                    arr_platform=_platform(arr_stop) or None,
                    platform_note=(None if dep_platform else
                                   "platform shown at station"),
                    delay_minutes=delay,
                    cancelled=cancelled,
                    service_id=service_id,
                    service_country="ch",
                    occupancy=occupancy))
            if broken or not legs:
                continue
            key = tuple((leg["uid"], leg["dep_ts"], leg["arr_ts"])
                        for leg in legs)
            if key in seen:
                continue
            seen.add(key)
            journeys.append(_journey(legs=legs, source=self.source,
                                     note=self.note))
        return sort_journeys(filter_departures(
            journeys, int(anchor.timestamp())))[:8]

    def find_journey(self, number, date_yyyymmdd, station_id,
                     approx_hhmm=None) -> dict | None:
        """Find a train by number at a station on a date, for
        cross-border stitching (e.g. EC 46 at Domodossola
        8301003, EC 14 at Chiasso 8505307). ``approx_hhmm``
        ("HH:MM"/"HHMM") is the scheduled time at that station
        and breaks ties; the date may be the trip date or the
        board date at this station (after-midnight legs differ,
        so date-1 is retried). Returns details shape with a
        trip-id service_id, or None when no rail train with that
        number calls at the station in the /trip?number=
        candidates (capped at ~20 upstream)."""
        wanted = _train_number(number)
        day = _parse_yyyymmdd(date_yyyymmdd)
        if wanted is None or day is None:
            return None
        ext_id = self._normalise_station(str(station_id))
        approx = None
        if approx_hhmm is not None:
            digits = re.sub(r"\D", "", str(approx_hhmm))
            if len(digits) > 4:
                return None
            digits = digits.zfill(4)
            hh, mm = int(digits[:2]), int(digits[2:])
            if hh > 23 or mm > 59:
                return None
            approx = datetime(day.year, day.month, day.day, hh, mm,
                              tzinfo=self.tz)
        trip = self._resolve_by_number(
            wanted, day, station_id=ext_id, approx=approx)
        if trip is None:
            return None
        return self._parse_trip(trip)
