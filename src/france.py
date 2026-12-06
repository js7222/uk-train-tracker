"""France provider: SNCF official open data (GTFS static + SIRI Lite ET).

Standalone module (stdlib + src.cache only); it deliberately does not
import src.europe, so the normalised dict shapes are constructed here
to match that file's common model exactly:

  service {service_id, uid, operator, scheduled "HH:MM",
           scheduled_date, scheduled_ts,
           expected "HH:MM" | "Cancelled", platform, status,
           delay_minutes int|None, cancelled, cancel_reason,
           delay_reason, destination/destination_crs or
           origin/origin_crs}
  board   {source, country, station "FR:<UIC>", station_id,
           station_name, generated_at, kind, filter_to, services, note}
  details {source, country, service_id, uid, operator, scheduled,
           expected, platform, cancelled, origin, destination,
           calling_points, note}
  calling point {name, crs (UIC), scheduled, expected, actual,
                 platform, cancelled, scheduled_ts, expected_ts,
                 delay_minutes, arrived, departed, lat, lon,
                 border, country}

``expected`` is always a clock time (or "Cancelled"); lateness is
carried by status/delay_minutes. All times Europe/Paris. There is
never a live_position: SNCF publishes no GPS here, so any position
the parent derives is estimated from the timetable + delay.

Sources (verified live 6 Dec 2026, keyless, ODbL via
transport.data.gouv.fr; samples were in /tmp/fr):
  static GTFS https://eu.ftp.opendatasoft.com/sncf/plandata/
              Export_OpenData_SNCF_GTFS_NewTripId.zip
              (~6MB zip, ETag, refreshed daily; stop_times 88MB /
              544k rows, 62k trips, calendar_dates only with
              exception_type=1, 8,566 stops of which 3,429 are
              StopAreas with coordinates, 728 routes, no
              platform_code)
  SIRI Lite   https://proxy.transport.data.gouv.fr/resource/
              sncf-siri-lite-estimated-timetable
              (~11MB XML, no gzip; aimed+expected per call,
              platforms on ~2/3 of calls, cancelled journeys/calls,
              train number / category / operator / UIC refs)

Feed quirks that shape this code (all verified against the samples):
  * Station identity is the 8-digit UIC (87686006 Paris Gare de
    Lyon). StopPoints are "StopPoint:OCE<PRODUCT>-<UIC>" with parent
    "StopArea:OCE<UIC>"; boards/details key on the area UIC.
  * Train number is trip_headsign, unique per service date, so
    service_id is FR:{number}:{yyyymmdd}. The product is embedded in
    trip_id ("..._F:OUI:..." TGV INOUI, TER, OGO OUIGO, IC, ICN,
    ICE, LYR Lyria, TRN OUIGO Train Classique, NAV Navette,
    TT TramTrain). CTE ("Car TER") and CRE ("Car à réservation")
    are coaches and are filtered out by product — route_type alone
    does not separate them (about half of CTE rows claim type 2).
    Remaining route_type 3 (bus/coach) rows are filtered too.
  * Foreign areas ride along (142: CH 85, DE 80, BE 88, LU 82,
    IT 83, ES 71) — Paris–Milano, Paris–Barcelone, Bruxelles,
    Zürich/Genève, ICE to Germany. Search keeps 87* (France) only;
    foreign stops stay in journeys, with per-point country from
    the UIC prefix. Names are SNCF's ("Paris Gare de Lyon
    Hall 1 - 2" — the Hall suffix is cleaned for display —
    "Barcelone-Sants", "MILANO PORTA GARIBALDI").
  * Times are Europe/Paris wall time on the service date and may
    exceed 24:00 (max seen 34:10, Intercités de nuit), so scheduled
    epoch = service-date midnight + seconds. pickup_type /
    drop_off_type 1 means set-down-only / pick-up-only: departure
    boards exclude pickup_type 1, arrival boards drop_off_type 1.
  * Transilien/RER is largely absent from the static feed (it is
    present in SIRI, where it simply never joins). Eurostar,
    Trenitalia Frecciarossa, Renfe AVE and Flix are not covered.
  * SIRI Lite ET only carries trains running now or starting in
    roughly the next 60 minutes (plus today's recorded calls), so
    delay/platform are None/"" outside that window — unknown, never
    invented as 0. Platforms are announced late. Coaches/buses in
    SIRI (VehicleMode coach/bus) are filtered. Join is by train
    number + service date (FramedVehicleJourneyRef DataFrameRef),
    validated by an aimed-time match against the static call, so a
    reused number or a date offset can never stamp another train's
    delay onto this one. Actual times were absent in the sample;
    when present they drive delay/arrived/departed.

Lifecycle (mirrors src/spain.py): nothing loads at import. First use
starts a background load; search never blocks (seed stations until
data lands), board/details wait bounded (~20s) rather than fail.
Only a windowed slice is kept resident — yesterday/today/tomorrow
around an anchor date, never the feed's ~6 months. The 6MB zip
bytes are cached, so an anchor outside the loaded windows (replay,
future date, a dated service_id) re-windows by re-parsing the
cached zip around that date; up to 3 windows are kept (LRU).
Validators are re-checked daily; a changed zip is parsed before it
replaces the last good one, and any failure keeps the last good
feed. SIRI is fetched on demand, TTL 90s, coalesced, never polled,
and only when the anchor could plausibly be in it (today / near
now) — a tomorrow board does not download 11MB to learn nothing.
"""
from __future__ import annotations

import csv
import io
import re
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.request
import zipfile
import xml.etree.ElementTree as ET
from array import array
from bisect import bisect_left
from collections import OrderedDict
from datetime import date, datetime, time as dtime, timedelta
from zoneinfo import ZoneInfo

from src.cache import TTLCache
from src.journey_model import DEPARTURE_GRACE_SECONDS
from src.journey_model import filter_departures
from src.journey_model import journey as _jm_journey
from src.journey_model import leg as _jm_leg
from src.journey_model import sort_journeys
from src.journey_model import station as _jm_station

UA = "uk-train-tracker/0.1"
TZ = ZoneInfo("Europe/Paris")

STATIC_URL = ("https://eu.ftp.opendatasoft.com/sncf/plandata/"
              "Export_OpenData_SNCF_GTFS_NewTripId.zip")
SIRI_URL = ("https://proxy.transport.data.gouv.fr/resource/"
            "sncf-siri-lite-estimated-timetable")
RT_TTL_SECONDS = 90.0
BLOCK_CAP_SECONDS = 20.0       # first-call wait, then raise (as Spain)
RECHECK_SECONDS = 24 * 3600    # daily ETag re-check
RETRY_SECONDS = 180            # after a failed load/refresh
MAX_WINDOWS = 3                # resident anchor windows (LRU)
RECENT_WINDOW_SECONDS = 2 * 3600

FR_NOTE = (
    "SNCF official open data (GTFS + SIRI Lite estimated timetable) — "
    "Source: SNCF, transport.data.gouv.fr, ODbL. SNCF trains only "
    "(TGV INOUI, OUIGO, Intercités, TER, Lyria, ICE): no Eurostar, "
    "Trenitalia Frecciarossa, Renfe AVE, or most Transilien/RER. "
    "Realtime only covers trains running or starting in the next "
    "~60 minutes, so delay is unknown beyond that; platforms are "
    "announced late. No live position — positions are estimated."
)

# Seed stations for search before the timetable has loaded (UICs and
# names verified against the 6 Dec 2026 GTFS sample).
FR_SEED = [
    {"stationName": "Paris Gare de Lyon", "stationId": "87686006"},
    {"stationName": "Paris Gare du Nord", "stationId": "87271007"},
    {"stationName": "Paris Montparnasse", "stationId": "87391003"},
    {"stationName": "Paris Est", "stationId": "87113001"},
    {"stationName": "Paris Saint-Lazare", "stationId": "87384008"},
    {"stationName": "Paris Austerlitz", "stationId": "87547000"},
    {"stationName": "Lyon Part Dieu", "stationId": "87723197"},
    {"stationName": "Marseille Saint-Charles", "stationId": "87751008"},
    {"stationName": "Bordeaux Saint-Jean", "stationId": "87581009"},
    {"stationName": "Nantes", "stationId": "87481002"},
    {"stationName": "Lille Flandres", "stationId": "87286005"},
    {"stationName": "Lille Europe", "stationId": "87223263"},
    {"stationName": "Strasbourg", "stationId": "87212027"},
    {"stationName": "Nice-Ville", "stationId": "87756056"},
    {"stationName": "Toulouse Matabiau", "stationId": "87611004"},
    {"stationName": "Montpellier Saint-Roch", "stationId": "87773002"},
]

# trip_id product code -> (uid label, operator). CTE/CRE are coaches
# (see module docstring) and never reach this table.
_PRODUCTS = {
    "OUI": ("TGV", "SNCF"),               # TGV INOUI
    "OGO": ("OUIGO", "SNCF"),
    "TRN": ("OUIGO", "SNCF"),             # OUIGO Train Classique
    "IC": ("Intercités", "SNCF"),
    "ICN": ("Intercités de nuit", "SNCF"),
    "TER": ("TER", "SNCF"),
    "LYR": ("Lyria", "Lyria"),
    "ICE": ("ICE", "DB / SNCF"),
    "NAV": ("Navette", "SNCF"),
    "TT": ("Tram-train", "SNCF"),
}
_COACH_PRODUCTS = {"CTE", "CRE"}
# Agency overrides for cross-border workings in the feed.
_AGENCY_OPERATORS = {"1185": "CFF", "5429": "TMR"}

# UIC country prefix -> ISO-ish country code for calling points.
_UIC_COUNTRIES = {
    "87": "fr", "85": "ch", "80": "de", "88": "be", "82": "lu",
    "83": "it", "71": "es", "84": "nl", "81": "at", "70": "gb",
}

_PRODUCT_RE_B = re.compile(rb"_[FR]:([A-Z]+):")
_UIC_TAIL_RE = re.compile(r"(\d{8})$")
_HALL_RE = re.compile(r"\s+Hall\s+[\d\s\-&]+$", re.IGNORECASE)


def _clean_name(name: str) -> str:
    """Display name: drop the hall suffix SNCF glues on
    ("Paris Gare de Lyon Hall 1 - 2" -> "Paris Gare de Lyon")."""
    return _HALL_RE.sub("", (name or "").strip()).strip()


def _norm(text: str) -> str:
    """Accent-insensitive lowercase, punctuation as spaces."""
    decomposed = unicodedata.normalize("NFD", text or "")
    plain = "".join(c for c in decomposed if not unicodedata.combining(c))
    return re.sub(r"[^a-z0-9]+", " ", plain.lower()).strip()


def _search_rank(name_norm: str, query_norm: str) -> int | None:
    """0 exact, 1 prefix, 2 word-prefix, 3 all query words present."""
    if not query_norm:
        return None
    if name_norm == query_norm:
        return 0
    if name_norm.startswith(query_norm):
        return 1
    words = name_norm.split()
    if any(w.startswith(query_norm) for w in words):
        return 2
    if all(any(w.startswith(tok) for w in words)
           for tok in query_norm.split()):
        return 3
    return None


def _hhmm_from_ts(ts: int) -> str:
    return datetime.fromtimestamp(ts, TZ).strftime("%H:%M")


def _expected(scheduled_ts: int, delay_minutes, cancelled: bool) -> str:
    if cancelled:
        return "Cancelled"
    if delay_minutes is None:
        return _hhmm_from_ts(scheduled_ts)
    return _hhmm_from_ts(scheduled_ts + delay_minutes * 60)


def _status(delay_minutes, cancelled: bool) -> str:
    if cancelled:
        return "Cancelled"
    if delay_minutes is None:
        return "Scheduled"
    if delay_minutes < 0:
        return f"{-delay_minutes} min early"
    if delay_minutes == 0:
        return "On time"
    return f"{delay_minutes} min late"


def _parse_gtfs_time_bytes(value: bytes) -> int | None:
    """b'9:10:00' / b'25:10:00' -> seconds after service-date midnight."""
    value = value.strip()
    if not value:
        return None
    try:
        h, m, s = value.split(b":")
        return int(h) * 3600 + int(m) * 60 + int(s)
    except ValueError:
        return None


def _midnight_ts(day: date) -> int:
    return int(datetime.combine(day, dtime.min, TZ).timestamp())


def _parse_iso_ts(value: str | None) -> int | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=TZ)
    return int(dt.timestamp())


# ------------------------------------------------------------- feed model

# Packed stop: one 48-bit int per call (uic_idx 12 bits | arr_secs
# 17 | dep_secs 17 | flags 2), stored in array('q'). A window holds
# ~140k calls and ~330k board-index entries; as Python tuples that
# was >100MB resident per window, as packed arrays it is a few MB —
# which matters on the free instance with up to 3 windows resident.
def _pack_stop(uic_idx: int, arr: int, dep: int, flags: int) -> int:
    return (uic_idx << 36) | (arr << 19) | (dep << 2) | flags


def _stop_parts(packed: int):
    """(uic_idx, arr_secs, dep_secs, flags) from a packed stop."""
    return (packed >> 36, (packed >> 19) & 0x1FFFF,
            (packed >> 2) & 0x1FFFF, packed & 3)


class _Instance:
    """One train on one service date. ``stops`` is a packed
    array('q') shared between instances of the same trip_id on
    different dates; flags bit 1 = no pickup, bit 2 = no drop-off."""
    __slots__ = ("number", "day", "label", "operator", "stops", "base")

    def __init__(self, number, day, label, operator, stops):
        self.number = number
        self.day = day
        self.label = label
        self.operator = operator
        self.stops = stops
        self.base = _midnight_ts(day)

    @property
    def uid(self) -> str:
        return f"{self.label} {self.number}".strip()

    @property
    def service_id(self) -> str:
        return f"FR:{self.number}:{self.day.strftime('%Y%m%d')}"


class _Feed:
    """One parsed static feed, windowed to centre-1 .. centre+1."""

    __slots__ = ("centre", "window", "areas", "uics", "instances",
                 "instance_list", "dep_index", "arr_index", "traffic",
                 "loaded_at")

    def __init__(self, centre, window, areas, instances):
        self.centre = centre
        self.window = window        # (first_date, last_date)
        # uic -> (display_name, lat, lon, norm_name); all areas,
        # foreign included (search filters to 87*).
        self.areas = areas
        self.uics = list(areas)     # uic_idx -> uic (packed stops)
        self.instances = instances  # (number, day) -> _Instance
        self.instance_list = list(instances.values())
        self.loaded_at = time.monotonic()
        # Per-station board indexes: array('q') of packed
        # (ts << 17 | instance_idx), sorted. Departures exclude
        # no-pickup calls and the terminus; arrivals exclude
        # no-drop-off calls and the origin. Board selection
        # bisects, so a board never scans the timetable.
        dep_lists: dict[str, list] = {}
        arr_lists: dict[str, list] = {}
        self.traffic: dict[str, int] = {}
        for inst_idx, inst in enumerate(self.instance_list):
            last = len(inst.stops) - 1
            for idx, packed in enumerate(inst.stops):
                uic_idx, arr, dep, flags = _stop_parts(packed)
                uic = self.uics[uic_idx]
                if idx < last and not flags & 1:
                    dep_lists.setdefault(uic, []).append(
                        ((inst.base + dep) << 17) | inst_idx)
                    self.traffic[uic] = self.traffic.get(uic, 0) + 1
                if idx > 0 and not flags & 2:
                    arr_lists.setdefault(uic, []).append(
                        ((inst.base + arr) << 17) | inst_idx)
        self.dep_index = {uic: array("q", sorted(entries))
                          for uic, entries in dep_lists.items()}
        self.arr_index = {uic: array("q", sorted(entries))
                          for uic, entries in arr_lists.items()}

    def stop_uic(self, packed: int) -> str:
        return self.uics[packed >> 36]

    def decoded_stops(self, inst: _Instance):
        """[(uic, arr_secs, dep_secs, flags)] for one instance."""
        return [(self.uics[p >> 36], (p >> 19) & 0x1FFFF,
                 (p >> 2) & 0x1FFFF, p & 3) for p in inst.stops]


def _csv_rows(zf: zipfile.ZipFile, filename: str):
    if filename not in zf.namelist():
        return
    with zf.open(filename) as raw:
        text = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
        for row in csv.DictReader(text):
            yield {(k or "").strip():
                   (v.strip() if isinstance(v, str) else v)
                   for k, v in row.items() if k}


def _parse_feed(payload: bytes, centre: date) -> _Feed:
    window = [centre - timedelta(days=1), centre,
              centre + timedelta(days=1)]
    window_by_bytes = {d.strftime("%Y%m%d").encode(): d for d in window}
    zf = zipfile.ZipFile(io.BytesIO(payload))

    # Stops: areas carry identity/coords; stop points map to their
    # parent area UIC.
    areas: dict[str, tuple] = {}
    point_uic: dict[str, str] = {}
    for row in _csv_rows(zf, "stops.txt"):
        stop_id = row.get("stop_id") or ""
        if not stop_id:
            continue
        if (row.get("location_type") or "") == "1":
            m = _UIC_TAIL_RE.search(stop_id)
            if not m:
                continue
            uic = sys.intern(m.group(1))
            try:
                lat, lon = float(row["stop_lat"]), float(row["stop_lon"])
            except (KeyError, TypeError, ValueError):
                lat = lon = None
            name = _clean_name(row.get("stop_name") or uic)
            areas[uic] = (name, lat, lon, _norm(name))
        else:
            m = _UIC_TAIL_RE.search(row.get("parent_station") or "") \
                or _UIC_TAIL_RE.search(stop_id)
            if m:
                point_uic[stop_id] = sys.intern(m.group(1))
    # Packed stops reference areas by index; a stop point whose
    # parent area is missing still gets a placeholder area.
    for uic in point_uic.values():
        areas.setdefault(uic, (uic, None, None, ""))
    uic_index = {uic: i for i, uic in enumerate(areas)}
    point_idx = {stop_id: uic_index[uic]
                 for stop_id, uic in point_uic.items()}

    routes = {}
    for row in _csv_rows(zf, "routes.txt"):
        if row.get("route_id"):
            routes[row["route_id"].encode()] = (
                row.get("route_type") or "", row.get("agency_id") or "")

    # calendar_dates only (exception_type 1 adds; 2 handled anyway).
    # Raw scan: ~386k short lines, only window dates materialise.
    active: dict[bytes, set] = {}
    with zf.open("calendar_dates.txt") as raw:
        header = raw.readline().decode("utf-8-sig").strip().split(",")
        col = {h.strip(): i for i, h in enumerate(header)}
        i_sid, i_date = col["service_id"], col["date"]
        i_exc = col.get("exception_type")
        for line in raw:
            parts = line.rstrip(b"\r\n").split(b",")
            if len(parts) <= max(i_sid, i_date):
                continue
            day = window_by_bytes.get(parts[i_date].strip())
            if day is None:
                continue
            sid = parts[i_sid].strip()
            exc = (parts[i_exc].strip()
                   if i_exc is not None and len(parts) > i_exc else b"1")
            if exc == b"1":
                active.setdefault(sid, set()).add(day)
            elif exc == b"2" and sid in active:
                active[sid].discard(day)

    # Trips in window, coaches filtered. Raw scan (62k rows; ids and
    # the numeric headsign never contain commas — verified). A
    # trip_id can run on several window dates; its stop list is
    # parsed once and shared between instances.
    templates: dict[bytes, tuple] = {}  # trip_id -> (number,label,op,dates)
    with zf.open("trips.txt") as raw:
        header = raw.readline().decode("utf-8-sig").strip().split(",")
        col = {h.strip(): i for i, h in enumerate(header)}
        i_route, i_svc = col["route_id"], col["service_id"]
        i_trip, i_head = col["trip_id"], col["trip_headsign"]
        need = max(i_route, i_svc, i_trip, i_head)
        for line in raw:
            parts = line.rstrip(b"\r\n").split(b",")
            if len(parts) <= need:
                continue
            dates = active.get(parts[i_svc].strip())
            trip_id = parts[i_trip].strip()
            number = parts[i_head].decode().strip()
            if not dates or not trip_id or not number:
                continue
            m = _PRODUCT_RE_B.search(trip_id)
            product = m.group(1).decode() if m else ""
            if product in _COACH_PRODUCTS:
                continue
            route_type, agency = routes.get(parts[i_route].strip(),
                                            ("", ""))
            if route_type == "3":      # bus/coach
                continue
            label, operator = _PRODUCTS.get(product,
                                            (product or "Train", "SNCF"))
            operator = _AGENCY_OPERATORS.get(agency, operator)
            templates[trip_id] = (number, label, operator,
                                  tuple(sorted(dates)))

    # stop_times is the big one (88MB / 544k rows). Scan raw lines,
    # split only rows whose trip is kept: fields are ids, times and
    # integers, never quoted or comma-bearing in this feed (verified:
    # every line has exactly 8 commas). Kept calls are packed ints
    # (seq in the high bits, so a plain sort orders them).
    kept: dict[bytes, list] = {tid: [] for tid in templates}
    with zf.open("stop_times.txt") as raw:
        header = raw.readline().decode("utf-8-sig").strip().split(",")
        col = {h.strip(): i for i, h in enumerate(header)}
        i_trip = col["trip_id"]
        i_arr, i_dep = col["arrival_time"], col["departure_time"]
        i_stop, i_seq = col["stop_id"], col["stop_sequence"]
        i_pick = col.get("pickup_type")
        i_drop = col.get("drop_off_type")
        ncols = len(header)
        for line in raw:
            if i_trip == 0:
                tid = line.split(b",", 1)[0].strip()
                rows_ = kept.get(tid)
                if rows_ is None:
                    continue
                parts = line.rstrip(b"\r\n").split(b",")
            else:
                parts = line.rstrip(b"\r\n").split(b",")
                if len(parts) <= i_trip:
                    continue
                tid = parts[i_trip].strip()
                rows_ = kept.get(tid)
                if rows_ is None:
                    continue
            if len(parts) < ncols:
                continue
            arr = _parse_gtfs_time_bytes(parts[i_arr])
            dep = _parse_gtfs_time_bytes(parts[i_dep])
            if arr is None and dep is None:
                continue
            stop_id = parts[i_stop].decode().strip()
            uic_idx = point_idx.get(stop_id)
            if uic_idx is None:
                m = _UIC_TAIL_RE.search(stop_id)
                if not m or m.group(1) not in uic_index:
                    continue
                uic_idx = uic_index[m.group(1)]
            try:
                seq = int(parts[i_seq])
            except ValueError:
                seq = 0
            flags = 0
            if i_pick is not None and parts[i_pick].strip() == b"1":
                flags |= 1
            if i_drop is not None and parts[i_drop].strip() == b"1":
                flags |= 2
            rows_.append((seq << 48) | _pack_stop(
                uic_idx,
                arr if arr is not None else dep,
                dep if dep is not None else arr, flags))

    instances: dict[tuple, _Instance] = {}
    for tid, rows_ in kept.items():
        if len(rows_) < 2:
            continue
        rows_.sort()
        stops = array("q", [entry & ((1 << 48) - 1) for entry in rows_])
        number, label, operator, dates = templates[tid]
        for day in dates:
            # Number is unique per service date in this feed; if a
            # future feed breaks that, first wins rather than a
            # board silently merging two trains.
            instances.setdefault(
                (number, day),
                _Instance(number, day, label, operator, stops))
    if not instances:
        raise RuntimeError("parsed timetable has no trains in window")
    return _Feed(centre, (window[0], window[-1]), areas, instances)


# ------------------------------------------------------------------- RT

_SIRI_NS = "{http://www.siri.org.uk/siri}"
_RT_COACH_CATEGORIES = {"regionalCoach", "localBus",
                        "railReplacementCoach"}


def _siri_text(el, tag: str) -> str | None:
    child = el.find(_SIRI_NS + tag)
    return child.text.strip() if child is not None and child.text else None


def _parse_siri(payload: bytes) -> dict:
    """SIRI Lite ET -> {(number, service_date): journey}.

    journey: {cancelled, calls: {uic: [call, ...]}}; call carries
    aimed/expected/actual epoch ts (or None) per arrival/departure,
    platforms, cancelled, recorded (call already passed). Coaches
    and buses are dropped; Transilien trains parse fine but never
    join to a static instance.
    """
    journeys: dict[tuple, dict] = {}
    for _event, el in ET.iterparse(io.BytesIO(payload), events=("end",)):
        if el.tag != _SIRI_NS + "EstimatedVehicleJourney":
            continue
        try:
            mode = _siri_text(el, "VehicleMode")
            category = _siri_text(el, "ProductCategoryRef") or ""
            category = category.split("::")[1] \
                if "::" in category else category
            if mode in ("coach", "bus") \
                    or category in _RT_COACH_CATEGORIES:
                continue
            number_el = el.find(
                f"{_SIRI_NS}TrainNumbers/{_SIRI_NS}TrainNumberRef")
            number = (number_el.text.strip()
                      if number_el is not None and number_el.text else "")
            if not number:
                continue
            frame_el = el.find(
                f"{_SIRI_NS}FramedVehicleJourneyRef/"
                f"{_SIRI_NS}DataFrameRef")
            day = None
            if frame_el is not None and frame_el.text:
                try:
                    day = date.fromisoformat(frame_el.text.strip()[:10])
                except ValueError:
                    day = None
            if day is None:
                origin_ts = _parse_iso_ts(
                    _siri_text(el, "OriginAimedDepartureTime"))
                if origin_ts is None:
                    continue
                day = datetime.fromtimestamp(origin_ts, TZ).date()
            calls: dict[str, list] = {}
            for holder_tag, recorded in (("RecordedCalls", True),
                                         ("EstimatedCalls", False)):
                holder = el.find(_SIRI_NS + holder_tag)
                if holder is None:
                    continue
                for call_el in holder:
                    ref = _siri_text(call_el, "StopPointRef") or ""
                    m = _UIC_TAIL_RE.search(ref)
                    if not m:
                        continue
                    calls.setdefault(m.group(1), []).append({
                        "aimed_arr": _parse_iso_ts(
                            _siri_text(call_el, "AimedArrivalTime")),
                        "expected_arr": _parse_iso_ts(
                            _siri_text(call_el, "ExpectedArrivalTime")),
                        "actual_arr": _parse_iso_ts(
                            _siri_text(call_el, "ActualArrivalTime")),
                        "aimed_dep": _parse_iso_ts(
                            _siri_text(call_el, "AimedDepartureTime")),
                        "expected_dep": _parse_iso_ts(
                            _siri_text(call_el, "ExpectedDepartureTime")),
                        "actual_dep": _parse_iso_ts(
                            _siri_text(call_el, "ActualDepartureTime")),
                        "platform_arr": _siri_text(
                            call_el, "ArrivalPlatformName") or "",
                        "platform_dep": _siri_text(
                            call_el, "DeparturePlatformName") or "",
                        "cancelled": _siri_text(
                            call_el, "Cancellation") == "true",
                        "recorded": recorded,
                    })
            journeys[(number, day)] = {
                "cancelled": _siri_text(el, "Cancellation") == "true",
                "calls": calls,
            }
        finally:
            el.clear()
    return journeys


def _rt_call(journey: dict | None, uic: str, scheduled_ts: int,
             kind: str) -> dict | None:
    """The SIRI call for this station occurrence: the one whose
    aimed time is closest to the static scheduled time (a train
    can call at one UIC twice). None when no call is plausibly
    this occurrence."""
    if not journey:
        return None
    best, best_diff = None, None
    for call in journey["calls"].get(uic, []):
        aimed = call["aimed_dep" if kind == "departure" else "aimed_arr"]
        if aimed is None:
            aimed = call["aimed_arr" if kind == "departure"
                         else "aimed_dep"]
        if aimed is None:
            continue
        diff = abs(aimed - scheduled_ts)
        if best_diff is None or diff < best_diff:
            best, best_diff = call, diff
    if best is None or best_diff > 3 * 3600:
        return None
    return best


def _rt_delay_platform(call: dict | None, kind: str):
    """(delay_minutes|None, platform, cancelled) from one call."""
    if call is None:
        return None, "", False
    primary = "dep" if kind == "departure" else "arr"
    secondary = "arr" if kind == "departure" else "dep"
    delay = None
    for suffix in (primary, secondary):
        aimed = call[f"aimed_{suffix}"]
        realised = call[f"actual_{suffix}"] or call[f"expected_{suffix}"]
        if aimed is not None and realised is not None:
            delay = round((realised - aimed) / 60)
            break
    platform = (call[f"platform_{primary}"]
                or call[f"platform_{secondary}"])
    if call["cancelled"]:
        delay = None
    return delay, platform, call["cancelled"]


# -------------------------------------------------------------- provider

def _http_get(url: str, validators: dict | None = None,
              timeout: float = 60.0):
    """GET returning (status, headers, body). 304 -> body None."""
    headers = {"User-Agent": UA}
    if validators:
        if validators.get("etag"):
            headers["If-None-Match"] = validators["etag"]
        if validators.get("last_modified"):
            headers["If-Modified-Since"] = validators["last_modified"]
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.headers, resp.read()
    except urllib.error.HTTPError as exc:
        if exc.code == 304:
            return 304, exc.headers, None
        raise


class FranceProvider:
    country = "fr"
    label = "SNCF"
    source = "sncf-gtfs"
    tz = TZ
    note = FR_NOTE
    verified_live = True

    def __init__(self, fetch_static=None, fetch_rt=None, now_fn=None):
        # Injectable fetchers for tests: fetch_static(url, validators)
        # -> (status, headers, body); fetch_rt(url) -> XML bytes.
        self._fetch_static = fetch_static or _http_get
        self._fetch_rt = fetch_rt or self._default_fetch_rt
        self._now_fn = now_fn or (lambda: datetime.now(TZ))
        self._cond = threading.Condition()
        self._feeds: OrderedDict[date, _Feed] = OrderedDict()
        self._areas: dict | None = None   # latest parsed areas
        self._zip: bytes | None = None    # cached static zip bytes
        self._validators: dict | None = None
        self._queue: list[date] = []      # centres awaiting load
        self._pending: set[date] = set()  # queued or loading
        self._loader_running = False
        self._last_check = 0.0            # monotonic, last fetch/304
        self._next_retry = 0.0
        self._errors: dict[str, str] = {}
        self._rt_cache = TTLCache(max_entries=4)

    # -- lifecycle ---------------------------------------------------

    @staticmethod
    def _default_fetch_rt(url: str) -> bytes:
        _, _, body = _http_get(url, timeout=30.0)
        return body

    def _now(self) -> datetime:
        now = self._now_fn()
        if now.tzinfo is None:
            return now.replace(tzinfo=TZ)
        return now.astimezone(TZ)

    def _today(self) -> date:
        return self._now().date()

    def _refresh_due_locked(self) -> bool:
        return (self._zip is not None
                and time.monotonic() - self._last_check >= RECHECK_SECONDS)

    def _ensure_loading(self, centre: date) -> None:
        """Queue a background load/re-window/refresh if due.
        Never blocks."""
        with self._cond:
            if centre in self._feeds and not self._refresh_due_locked():
                self._feeds.move_to_end(centre)
                return
            if centre in self._pending:
                return
            if (time.monotonic() < self._next_retry
                    and self._zip is None and centre not in self._feeds):
                return  # recent network failure; don't hammer
            self._queue.append(centre)
            self._pending.add(centre)
            if not self._loader_running:
                self._loader_running = True
                threading.Thread(target=self._loader_loop, daemon=True,
                                 name="france-gtfs-load").start()

    def _loader_loop(self) -> None:
        # One loader thread serialises parses: concurrent anchor
        # windows queue instead of spiking memory in parallel.
        while True:
            with self._cond:
                if not self._queue:
                    self._loader_running = False
                    self._cond.notify_all()
                    return
                centre = self._queue.pop(0)
            try:
                self._load_centre(centre)
            except Exception as exc:  # noqa: BLE001 — recorded, not fatal
                with self._cond:
                    self._errors[str(centre)] = \
                        f"{type(exc).__name__}: {exc}"
                    self._next_retry = time.monotonic() + RETRY_SECONDS
            finally:
                with self._cond:
                    self._pending.discard(centre)
                    self._cond.notify_all()

    def _load_centre(self, centre: date) -> None:
        with self._cond:
            zip_bytes, validators = self._zip, self._validators
            refresh_due = self._refresh_due_locked()
            have_feed = centre in self._feeds
        if zip_bytes is not None and have_feed and not refresh_due:
            return
        if zip_bytes is None or refresh_due:
            try:
                status, headers, body = self._fetch_static(
                    STATIC_URL, validators if zip_bytes else None)
            except Exception as exc:  # noqa: BLE001 — keep last good
                with self._cond:
                    self._errors[str(centre)] = \
                        f"{type(exc).__name__}: {exc}"
                    self._next_retry = time.monotonic() + RETRY_SECONDS
                if zip_bytes is None or have_feed:
                    return  # last good feed (if any) keeps serving
                body = None  # fall through: parse the cached zip
            else:
                if status == 304 and zip_bytes is not None:
                    with self._cond:
                        self._last_check = time.monotonic()
                        self._errors.pop(str(centre), None)
                    if have_feed:
                        return  # unchanged; no need to re-parse
                    body = None
                elif body:
                    # Parse the new zip BEFORE it replaces the last
                    # good one: a corrupt refresh must not evict a
                    # working timetable.
                    feed = _parse_feed(body, centre)
                    with self._cond:
                        self._zip = body
                        self._validators = {
                            "etag": headers.get("ETag") if headers
                                    else None,
                            "last_modified": (
                                headers.get("Last-Modified")
                                if headers else None),
                        }
                        self._last_check = time.monotonic()
                        self._feeds.clear()  # old windows are stale
                        self._store_feed_locked(feed)
                        self._errors.pop(str(centre), None)
                    return
                else:
                    with self._cond:
                        self._errors[str(centre)] = \
                            f"empty response (HTTP {status})"
                        self._next_retry = \
                            time.monotonic() + RETRY_SECONDS
                    if zip_bytes is None or have_feed:
                        return
                    body = None
        # Parse (or re-window) from the cached zip: no network.
        feed = _parse_feed(zip_bytes, centre)
        with self._cond:
            self._store_feed_locked(feed)
            self._errors.pop(str(centre), None)

    def _store_feed_locked(self, feed: _Feed) -> None:
        self._feeds[feed.centre] = feed
        self._feeds.move_to_end(feed.centre)
        self._areas = feed.areas
        while len(self._feeds) > MAX_WINDOWS:
            self._feeds.popitem(last=False)

    def _wait_for(self, centre: date) -> _Feed:
        """Feed for ``centre``, waiting bounded for the background
        load/re-window rather than failing (as Spain's _wait_for_ld)."""
        self._ensure_loading(centre)
        deadline = time.monotonic() + BLOCK_CAP_SECONDS
        with self._cond:
            while centre not in self._feeds:
                if centre not in self._pending:
                    error = self._errors.get(str(centre))
                    if error:
                        raise RuntimeError(
                            f"France timetable failed to load: {error}")
                    raise RuntimeError(
                        "France timetable loading… (SNCF GTFS download "
                        "in progress; try again in a few seconds)")
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RuntimeError(
                        "France timetable loading… (SNCF GTFS download "
                        "in progress; try again in a few seconds)")
                self._cond.wait(min(remaining, 1.0))
            self._feeds.move_to_end(centre)
            return self._feeds[centre]

    def load_status(self) -> dict:
        """Diagnostics for the parent/tests; not part of the board API."""
        with self._cond:
            return {
                "loaded": [str(c) for c in self._feeds],
                "loading": bool(self._pending),
                "errors": dict(self._errors),
                "window": {str(c): [str(f.window[0]), str(f.window[1])]
                           for c, f in self._feeds.items()},
                "trains": {str(c): len(f.instances)
                           for c, f in self._feeds.items()},
                "stops": len(self._areas) if self._areas else 0,
                "zip_cached": self._zip is not None,
            }

    def _rt(self) -> dict:
        """SIRI journeys by (number, service date), fetched at most
        every 90s, coalesced. Any failure degrades to timetable-only
        (cached, so a dead RT host is not hammered) and never breaks
        a board."""
        def fetch():
            try:
                return _parse_siri(self._fetch_rt(SIRI_URL))
            except Exception:  # noqa: BLE001 — degrade to timetable
                return {}
        try:
            return self._rt_cache.get_or_fetch("fr-rt", RT_TTL_SECONDS,
                                               fetch)
        except Exception:  # noqa: BLE001
            return {}

    def _rt_journey(self, feed: _Feed, rt: dict,
                    inst: _Instance) -> dict | None:
        """The SIRI journey for this instance, or None. Exact
        number+date first, then ±1 day (an overnight train's frame
        date may be its arrival date); every candidate must pass an
        aimed-time match against a static call, so another train
        reusing the number can never lend its delay."""
        for day in (inst.day, inst.day - timedelta(days=1),
                    inst.day + timedelta(days=1)):
            journey = rt.get((inst.number, day))
            if not journey:
                continue
            for uic, arr, dep, _flags in feed.decoded_stops(inst):
                call = _rt_call(journey, uic, inst.base + dep,
                                "departure")
                if call is None:
                    continue
                aimed = call["aimed_dep"] or call["aimed_arr"]
                static = inst.base + (dep if call["aimed_dep"] else arr)
                if aimed is not None and abs(aimed - static) <= 180:
                    return journey
        return None

    # -- search ------------------------------------------------------

    def search_stations(self, q: str) -> list[dict]:
        self._ensure_loading(self._today())  # never blocks
        query = _norm(q)
        if not query:
            return []
        with self._cond:
            areas = self._areas
            feed = self._feeds.get(self._today()) or (
                next(reversed(self._feeds.values()))
                if self._feeds else None)
        if not areas:
            pool = [(s["stationName"], s["stationId"], 0,
                     _norm(s["stationName"])) for s in FR_SEED]
        else:
            traffic = feed.traffic if feed else {}
            # French areas only: foreign stations (Bruxelles Midi,
            # Barcelone-Sants, Milano…) stay in journeys but must
            # not surface in France search.
            pool = [(name, uic, traffic.get(uic, 0), norm)
                    for uic, (name, _lat, _lon, norm) in areas.items()
                    if uic.startswith("87")]
        scored = []
        for name, uic, departures, norm in pool:
            rank = _search_rank(norm, query)
            if rank is not None:
                # Within a rank, busiest first: "Marseille" should
                # surface Saint-Charles, not Marseille-en-Beauvaisis;
                # "Lyon" Part Dieu, not Paris Gare de Lyon (rank 2).
                scored.append((rank, -departures, len(name), name,
                               {"stationName": name, "stationId": uic}))
        scored.sort(key=lambda x: (x[0], x[1], x[2], x[3]))
        return [s for _, _, _, _, s in scored[:15]]

    # -- board -------------------------------------------------------

    @staticmethod
    def _normalise_uic(station: str) -> str:
        value = str(station or "").strip()
        if value.upper().startswith("FR:"):
            value = value[3:]
        return value

    def _anchor(self, when: datetime | None) -> datetime:
        if when is None:
            return self._now()
        if when.tzinfo is None:
            return when.replace(tzinfo=TZ)
        return when.astimezone(TZ)

    def _board_note(self) -> str:
        with self._cond:
            loading = bool(self._pending)
        return self.note + (" France timetable is still loading."
                            if loading else "")

    def get_board(self, station: str, kind: str = "departure",
                  rows: int = 10, to: str | None = None,
                  when: datetime | None = None,
                  recent_cap: int | None = None) -> dict:
        """Board centred on ``when`` (default now, Europe/Paris):
        up to ``rows`` upcoming plus up to ``recent_cap`` (default
        5) recent within the 2h before the anchor, sorted — the
        Italy/Austria/Spain semantics. Past and future anchors
        re-window the timetable around the anchor date. SIRI
        delay/platform/cancellation is overlaid only when the
        anchor is today or near now (SIRI holds running / soon-
        starting trains plus today's recorded calls, so same-day
        replay is approximate); otherwise delay_minutes is None.
        """
        uic = self._normalise_uic(station)
        anchor = self._anchor(when)
        feed = self._wait_for(anchor.date())
        now = self._now()
        rt = self._rt() if (anchor.date() == now.date()
                            or abs(anchor - now) <= timedelta(hours=3)) \
            else {}
        cap = 5 if recent_cap is None else max(0, int(recent_cap))
        rows = max(0, min(50, int(rows)))
        anchor_ts = int(anchor.timestamp())
        entries = (feed.arr_index if kind == "arrival"
                   else feed.dep_index).get(uic, array("q"))
        pos = bisect_left(entries, anchor_ts << 17)

        def collect(indexes, limit, recent=False):
            out = []
            for i in indexes:
                if len(out) >= limit:
                    break
                entry = entries[i]
                ts = entry >> 17
                if recent and ts < anchor_ts - RECENT_WINDOW_SECONDS:
                    break
                inst = feed.instance_list[entry & 0x1FFFF]
                svc = self._board_service(feed, uic, kind, to, rt,
                                          inst, ts)
                if svc is not None:
                    out.append(svc)
            return out

        recent = collect(range(pos - 1, -1, -1), cap, recent=True)
        recent.reverse()
        upcoming = collect(range(pos, len(entries)), rows)
        station_name = feed.areas.get(uic, (uic,))[0]
        return {
            "source": self.source, "country": self.country,
            "station": f"FR:{uic}", "station_id": uic,
            "station_name": station_name,
            "generated_at": now.isoformat(timespec="seconds"),
            "kind": kind, "filter_to": to,
            "services": recent + upcoming,
            "note": self._board_note(),
        }

    def _board_service(self, feed, uic, kind, to, rt, inst,
                       scheduled_ts):
        other_uic = feed.stop_uic(inst.stops[-1]) if kind != "arrival" \
            else feed.stop_uic(inst.stops[0])
        other_name = feed.areas.get(other_uic, (other_uic,))[0]
        if to:
            wanted = self._normalise_uic(to)
            if wanted.isdigit():
                if other_uic != wanted:
                    return None
            elif _norm(wanted) not in _norm(other_name):
                return None
        journey = self._rt_journey(feed, rt, inst) if rt else None
        call = _rt_call(journey, uic, scheduled_ts, kind)
        delay, platform, call_cancelled = _rt_delay_platform(call, kind)
        cancelled = bool(journey and journey["cancelled"]) \
            or call_cancelled
        if cancelled:
            delay = None
        svc = {
            "service_id": inst.service_id,
            "uid": inst.uid,
            "operator": inst.operator,
            "scheduled": _hhmm_from_ts(scheduled_ts),
            "scheduled_date": datetime.fromtimestamp(
                scheduled_ts, TZ).date().isoformat(),
            "scheduled_ts": int(scheduled_ts),
            "expected": _expected(scheduled_ts, delay, cancelled),
            "platform": platform,
            "status": _status(delay, cancelled),
            "delay_minutes": delay,
            "cancelled": cancelled,
            "cancel_reason": "Cancelled by operator" if cancelled else "",
            "delay_reason": "",
        }
        if kind == "arrival":
            svc["origin"] = other_name
            svc["origin_crs"] = other_uic
        else:
            svc["destination"] = other_name
            svc["destination_crs"] = other_uic
        return svc

    def board_at(self, station: str, when: datetime | None = None,
                 kind: str = "departure", rows: int = 20) -> dict:
        """Board of upcoming services from ``when`` (no recent
        side). Raw-ish helper for parent stitching/anchoring."""
        return self.get_board(station, kind=kind, rows=rows, when=when,
                              recent_cap=0)

    # -- details -----------------------------------------------------

    def search_train(self, number: str) -> list[dict]:
        """Direct number lookup in the loaded GTFS instances —
        no station board. Cold feed: kick the load and return
        empty rather than block the search box."""
        bare = str(number or "").split()[-1].lstrip("0") or "0"
        today = self._today()
        self._ensure_loading(today)
        with self._cond:
            feed = self._feeds.get(today)
        if feed is None:
            return []
        out = []
        for day in (today, today - timedelta(days=1),
                    today + timedelta(days=1)):
            inst = feed.instances.get((bare, day)) or \
                feed.instances.get((bare.zfill(4), day))
            if inst is None:
                continue
            decoded = feed.decoded_stops(inst)
            if not decoded:
                continue
            origin = feed.areas.get(decoded[0][0], (decoded[0][0],))[0]
            dest = feed.areas.get(decoded[-1][0], (decoded[-1][0],))[0]
            dep_ts = inst.base + decoded[0][2]
            out.append({
                "service_id": inst.service_id, "uid": inst.uid,
                "country": "fr", "operator": inst.operator,
                "origin": origin, "destination": dest,
                "scheduled": datetime.fromtimestamp(
                    dep_ts, TZ).strftime("%H:%M"),
                "delay_minutes": None, "cancelled": False,
            })
        return out

    def get_service_details(self, service_id: str,
                            when: datetime | None = None) -> dict:
        """FR:{number}:{yyyymmdd} -> full calling points. ``when``
        is accepted for a uniform provider signature; the id is
        already dated, and SIRI is overlaid only when the train
        could be in it (started within the last ~18h or starting
        within ~90min — SIRI's running/+60min window plus today's
        recorded calls)."""
        parts = str(service_id or "").strip().split(":")
        if parts and parts[0].upper() == "FR":
            parts = parts[1:]
        if len(parts) != 2 or not parts[0]:
            raise RuntimeError(
                f"Unrecognised French service id: {service_id}")
        number, date_str = parts
        try:
            day = datetime.strptime(date_str, "%Y%m%d").date()
        except ValueError:
            raise RuntimeError(
                f"Unrecognised French service id: {service_id}") from None
        feed = self._wait_for(day)
        inst = feed.instances.get((number, day))
        if inst is None:
            raise RuntimeError(
                f"French train {number} on {day.isoformat()} is not "
                "in the SNCF timetable (it may not run that day, be "
                "a coach, or be Eurostar/Trenitalia/Renfe, which "
                "this feed does not cover)")
        return self._details(feed, inst)

    def _details(self, feed: _Feed, inst: _Instance) -> dict:
        now = self._now()
        now_ts = int(now.timestamp())
        decoded = feed.decoded_stops(inst)
        start_ts = inst.base + decoded[0][2]
        end_ts = inst.base + decoded[-1][1]
        rt = self._rt() if (start_ts <= now_ts + 90 * 60
                            and end_ts >= now_ts - 18 * 3600) else {}
        journey = self._rt_journey(feed, rt, inst) if rt else None
        journey_cancelled = bool(journey and journey["cancelled"])
        points = []
        previous_country = None
        for idx, (uic, arr, dep, _flags) in enumerate(decoded):
            is_last = idx == len(decoded) - 1
            kind = "arrival" if is_last else "departure"
            scheduled_ts = inst.base + (arr if is_last else dep)
            call = _rt_call(journey, uic, scheduled_ts, kind)
            delay, platform, call_cancelled = _rt_delay_platform(
                call, kind)
            cancelled = journey_cancelled or call_cancelled
            if cancelled:
                delay = None
            name, lat, lon, _norm_name = feed.areas.get(
                uic, (uic, None, None, ""))
            country = _UIC_COUNTRIES.get(uic[:2])
            expected_ts = scheduled_ts + (delay or 0) * 60
            # arrived/departed only from SIRI evidence (recorded
            # call, actual time, or expected time passed for a
            # train SIRI is tracking) — never from the bare
            # timetable, which cannot know about a cancellation.
            arrived = departed = False
            if journey is not None and call is not None \
                    and not cancelled:
                arr_delay, _, _ = _rt_delay_platform(call, "arrival")
                dep_delay, _, _ = _rt_delay_platform(call, "departure")
                arrived = bool(
                    call["actual_arr"] is not None
                    or (idx > 0 and call["recorded"]
                        and inst.base + arr
                        + (arr_delay or 0) * 60 <= now_ts))
                departed = bool(
                    call["actual_dep"] is not None
                    or (not is_last and call["recorded"]
                        and inst.base + dep
                        + (dep_delay or 0) * 60 <= now_ts))
            points.append({
                "name": name, "crs": uic,
                "scheduled": _hhmm_from_ts(scheduled_ts),
                "expected": _expected(scheduled_ts, delay, cancelled),
                "actual": "",
                "platform": platform,
                "cancelled": cancelled,
                "scheduled_ts": scheduled_ts,
                "expected_ts": expected_ts,
                "delay_minutes": delay,
                "arrived": arrived,
                "departed": departed,
                "lat": lat, "lon": lon,
                "border": bool(previous_country and country
                               and country != previous_country),
                "country": country,
            })
            if country:
                previous_country = country
        first, last = points[0], points[-1]
        return {
            "source": self.source, "country": self.country,
            "service_id": inst.service_id,
            "uid": inst.uid,
            "operator": inst.operator,
            "scheduled": first["scheduled"],
            "expected": first["expected"],
            "platform": first["platform"],
            "cancelled": journey_cancelled
                         or all(p["cancelled"] for p in points),
            "origin": first["name"], "destination": last["name"],
            "calling_points": points, "note": self._board_note(),
        }

    def find_journey(self, number, date_yyyymmdd, station_uic,
                     approx_hhmm=None) -> dict | None:
        """Find a train by number at a station on a date, for
        cross-border stitching (e.g. TGV 9242 at Milano Porta
        Garibaldi, TGV 9708 at Barcelone-Sants). The date may be
        the service date or the date the train calls at this
        station (after-midnight legs differ). ``approx_hhmm``
        ("HH:MM"/"HHMM", scheduled time at this station) narrows
        to within 3h. Returns details shape, or None."""
        wanted = str(number or "").strip()
        try:
            day = datetime.strptime(
                re.sub(r"\D", "", str(date_yyyymmdd or "")),
                "%Y%m%d").date()
        except ValueError:
            return None
        if not wanted:
            return None
        uic = self._normalise_uic(str(station_uic or ""))
        feed = self._wait_for(day)
        centre_ts = None
        if approx_hhmm is not None:
            digits = re.sub(r"\D", "", str(approx_hhmm)).zfill(4)
            if len(digits) != 4 or int(digits[:2]) > 23 \
                    or int(digits[2:]) > 59:
                return None
            centre_ts = _midnight_ts(day) + int(digits[:2]) * 3600 \
                + int(digits[2:]) * 60
        candidates = []
        for offset in (0, -1, 1):
            inst = feed.instances.get(
                (wanted, day + timedelta(days=offset)))
            if inst is None:
                continue
            for stop_uic, arr, dep, _flags in feed.decoded_stops(inst):
                if stop_uic != uic:
                    continue
                call_ts = inst.base + dep
                # Date guard: service date, or the date it calls
                # at this station.
                call_day = datetime.fromtimestamp(call_ts, TZ).date()
                if day not in (inst.day, call_day):
                    continue
                if centre_ts is not None \
                        and abs(call_ts - centre_ts) > 3 * 3600:
                    continue
                candidates.append((abs(offset), inst))
                break
        if not candidates:
            return None
        candidates.sort(key=lambda c: c[0])
        return self._details(feed, candidates[0][1])

    # -- journey planner ---------------------------------------------

    def plan(self, from_id, to_id, when=None, from_name=None,
             to_name=None) -> list[dict]:
        """Direct trains from ``from_id`` to ``to_id`` (UICs, foreign
        endpoints included — the SNCF static feed carries the
        Milano/Barcelone/Bruxelles/Zürich legs) departing at/after
        ``when`` (default now, Europe/Paris; naive means Paris).

        Computed from the GTFS departure index: bisect to the anchor,
        then walk candidates — at least the next ~3h and at least
        the first ~40 departures, extending (bounded: 24h / 800
        candidates) until 8 direct trains are found, so a sparse
        long-distance route still plans. A candidate counts when
        its stops call at ``to_id`` after the boarding stop with
        drop-off allowed (boarding itself is already pickup-filtered
        by the index). SIRI delay/platform/cancellation is overlaid
        only when the anchor is today or near now, exactly as on
        boards; a missing platform stays None with the note
        "platform announced later" — never invented. Timetable
        loading failures propagate as RuntimeError from _wait_for.
        """
        from_uic = self._normalise_uic(from_id)
        to_uic = self._normalise_uic(to_id)
        if not from_uic or not to_uic or from_uic == to_uic:
            return []
        anchor = self._anchor(when)
        feed = self._wait_for(anchor.date())
        now = self._now()
        rt = self._rt() if (anchor.date() == now.date()
                            or abs(anchor - now) <= timedelta(hours=3)) \
            else {}
        anchor_ts = int(anchor.timestamp())
        entries = feed.dep_index.get(from_uic, array("q"))
        pos = bisect_left(
            entries, (anchor_ts - DEPARTURE_GRACE_SECONDS) << 17)
        from_station = _jm_station(
            from_name or feed.areas.get(from_uic, (from_uic,))[0],
            from_uic, _UIC_COUNTRIES.get(from_uic[:2], "fr"))
        to_station = _jm_station(
            to_name or feed.areas.get(to_uic, (to_uic,))[0],
            to_uic, _UIC_COUNTRIES.get(to_uic[:2], "fr"))
        journeys: list[dict] = []
        seen: set = set()
        scanned = 0
        for i in range(pos, len(entries)):
            entry = entries[i]
            dep_ts = entry >> 17
            if dep_ts > anchor_ts + 24 * 3600 or scanned >= 800:
                break
            if (scanned >= 40 and dep_ts > anchor_ts + 3 * 3600
                    and len(journeys) >= 8):
                break
            scanned += 1
            inst = feed.instance_list[entry & 0x1FFFF]
            if (inst.service_id, dep_ts) in seen:
                continue
            # The boarding occurrence is the stop whose departure is
            # this index entry (a train may call at one UIC twice);
            # the destination must follow it with drop-off allowed.
            arr_ts = None
            decoded = feed.decoded_stops(inst)
            for idx, (uic, _arr, dep, flags) in enumerate(decoded):
                if uic != from_uic or inst.base + dep != dep_ts \
                        or flags & 1:
                    continue
                for uic2, arr2, _dep2, flags2 in decoded[idx + 1:]:
                    if uic2 == to_uic and not flags2 & 2:
                        arr_ts = inst.base + arr2
                        break
                break
            if arr_ts is None or arr_ts <= dep_ts:
                continue
            seen.add((inst.service_id, dep_ts))
            rt_journey = self._rt_journey(feed, rt, inst) if rt else None
            dep_call = _rt_call(rt_journey, from_uic, dep_ts, "departure")
            delay, dep_platform, dep_cancelled = _rt_delay_platform(
                dep_call, "departure")
            arr_call = _rt_call(rt_journey, to_uic, arr_ts, "arrival")
            arr_delay, arr_platform, arr_cancelled = _rt_delay_platform(
                arr_call, "arrival")
            if delay is None:
                delay = arr_delay
            cancelled = bool(rt_journey and rt_journey["cancelled"]) \
                or dep_cancelled or arr_cancelled
            if cancelled:
                delay = None
            journeys.append(_jm_journey(
                legs=[_jm_leg(
                    uid=inst.uid, operator=inst.operator,
                    from_station=from_station, to_station=to_station,
                    dep=datetime.fromtimestamp(dep_ts, TZ),
                    arr=datetime.fromtimestamp(arr_ts, TZ),
                    dep_platform=dep_platform or None,
                    arr_platform=arr_platform or None,
                    platform_note=(None if dep_platform
                                   else "platform announced later"),
                    delay_minutes=delay, cancelled=cancelled,
                    service_id=inst.service_id, service_country="fr")],
                source=self.source, note="Direct trains · SNCF only"))
            if len(journeys) >= 24:
                break
        return sort_journeys(
            filter_departures(journeys, anchor_ts))[:8]
