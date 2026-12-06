"""Spain provider: Renfe official open data (GTFS static + GTFS-RT JSON).

Standalone module (stdlib + src.cache only); it deliberately does not
import src.europe, so the normalised dict shapes are constructed here
to match that file's common model exactly:

  service {service_id, uid, operator, scheduled "HH:MM",
           expected "HH:MM" | "Cancelled", platform, status,
           delay_minutes int|None, cancelled, cancel_reason,
           delay_reason, destination/destination_crs or
           origin/origin_crs}
  board   {source, country, station "ES:<stop_id>", station_id,
           station_name, generated_at, kind, filter_to, services, note}
  details {source, country, service_id, operator, scheduled, expected,
           platform, cancelled, origin, destination, calling_points,
           note} plus live_position {lat, lon} when a fresh vehicle
           position exists. ``expected`` is always a clock time (or
           "Cancelled"); lateness is carried by status/delay_minutes.

Source (verified live 6 Dec 2026, keyless, CC BY 4.0):
  static LD  https://ssl.renfe.com/gtransit/Fichero_AV_LD/google_transit.zip
             (AVE/AVLO/AVANT/Intercity/Regional; ~758KB, 1,006 stops,
             7,336 trips; trip_short_name is the train number)
  static CER https://ssl.renfe.com/ftransit/Fichero_CER_FOMENTO/fomento_transit.zip
             (Cercanías/Rodalies; ~15.7MB, 1,152 stops, 133,943 trips,
             1.82M stop_times; no trip_short_name — the number is
             extracted from trip_id, e.g. 5139D25624R1 -> 25624)
  RT JSON    https://gtfsrt.renfe.com/{trip_updates_LD,trip_updates,
             vehicle_positions_LD,vehicle_positions}.json
             (Cache-Control 30s; RT tripIds match static trip_ids)

Feed quirks that shape this code (all verified against the samples):
  * Headers/values are space-padded in places — everything is stripped.
  * Stop_id is the ADIF code as a string (60000 Madrid-Puerta de
    Atocha, 18000 Madrid-Atocha Cercanías, 71801 Barcelona-Sants).
  * Times are H:MM:SS Europe/Madrid wall time on the service date and
    may be >= 24:00 (after-midnight trains belong to the previous
    service day). Scheduled epoch = service-date midnight + seconds.
  * LD calendar is all-weekday ranges minus calendar_dates type-2
    exceptions; a trip_id's embedded date is NOT its service date and
    one trip_id can run on several days of the loaded window, so trips
    are instantiated per service date. CER has one service_id per
    núcleo per day over a ~30-day horizon.
  * LD portion workings: one train number, several trip_ids differing
    by a portion digit (033031/033032...), splitting to different
    destinations. Boards dedupe them (see get_board).
  * Rodalies regionals appear in BOTH feeds (LD "Regional 15005" ==
    CER "R15 15005"); boards dedupe those too.
  * RT: trip-level delay seconds; scheduleRelationship
    SCHEDULED/CANCELED/ADDED (ADDED "SPECIAL_" trips have no static
    trip and are ignored). No RT before origin departure, so delay is
    None (unknown), never 0, for trains not yet started. LD
    stopTimeUpdate times are unusable (stale) — only SKIPPED stops are
    taken from them; CER stopTimeUpdate delay/time are usable per stop.
  * CER platform is hidden in the vehicle label "C5-23713-PLATF.(5)",
    joined by tripId. LD platforms are not published at all.
  * Vehicle positions are real GPS. The LD RT header timestamp is 1h
    behind (Madrid wall time encoded as UTC) — headers are ignored;
    freshness is judged from fetch time / per-vehicle timestamp.
  * Foreign stops ride along in LD (Lyon 87303, Marseille, Porto
    94346, Cerbère 79316...). They are filtered from station search
    but kept as journey origins/destinations. Note 79xxx is mostly
    Spanish Catalonia (Girona 79300) and 94xxx is mostly Spanish
    (Daimiel 94002), so the filter is 87xxx/96xxx plus the named
    Portuguese/Cerbère codes plus a Spain bounding box, verified
    against Renfe's estaciones.csv PAIS field.
  * Ouigo and Iryo are NOT in Renfe data and are not covered.

Lifecycle: nothing loads at import. First use starts a background
thread that loads LD first (board-usable in a few seconds), then CER
(the 275MB stop_times scan dominates). Only yesterday/today/tomorrow
service days are kept (replay, after-midnight and anchoring), which
bounds memory. A first board/details call may block up to ~20s for LD
rather than fail; search never blocks and falls back to seed stations
until data lands. Validators (ETag/Last-Modified) are re-checked
daily in the background, and a stale service window forces a reload;
the last good feed is kept on any failure.
"""
from __future__ import annotations

import csv
import io
import json
import re
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.request
import zipfile
from bisect import bisect_left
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
TZ = ZoneInfo("Europe/Madrid")

LD_STATIC_URL = "https://ssl.renfe.com/gtransit/Fichero_AV_LD/google_transit.zip"
CER_STATIC_URL = ("https://ssl.renfe.com/ftransit/Fichero_CER_FOMENTO/"
                  "fomento_transit.zip")
RT_URLS = {
    "ld_updates": "https://gtfsrt.renfe.com/trip_updates_LD.json",
    "cer_updates": "https://gtfsrt.renfe.com/trip_updates.json",
    "ld_vehicles": "https://gtfsrt.renfe.com/vehicle_positions_LD.json",
    "cer_vehicles": "https://gtfsrt.renfe.com/vehicle_positions.json",
}
RT_TTL_SECONDS = 45.0          # upstream Cache-Control is 30s
BLOCK_CAP_SECONDS = 20.0       # first-call wait for LD, then raise
RECHECK_SECONDS = 24 * 3600    # daily ETag/Last-Modified re-check
RETRY_SECONDS = 180            # after a failed load/refresh
RT_ANCHOR_WINDOW = timedelta(hours=3)  # RT only near now (see get_board)

ES_NOTE = (
    "Renfe official open data (GTFS + GTFS-RT, CC BY 4.0) — "
    "Origen de los datos: Renfe Operadora. Renfe trains only: "
    "Ouigo and Iryo are not covered. Long-distance platforms are "
    "not published by Renfe."
)

# Seed stations for search before the timetable has loaded (codes
# verified against the 6 Dec 2026 GTFS samples).
ES_SEED = [
    {"stationName": "Madrid-Puerta de Atocha-Almudena Grandes",
     "stationId": "60000"},
    {"stationName": "Madrid-Atocha Cercanías", "stationId": "18000"},
    {"stationName": "Madrid-Chamartín-Clara Campoamor",
     "stationId": "17000"},
    {"stationName": "Barcelona-Sants", "stationId": "71801"},
    {"stationName": "València-Joaquín Sorolla", "stationId": "03216"},
    {"stationName": "València-Estació del Nord", "stationId": "65000"},
    {"stationName": "Sevilla-Santa Justa", "stationId": "51003"},
    {"stationName": "Málaga María Zambrano", "stationId": "54413"},
    {"stationName": "Zaragoza Delicias", "stationId": "04040"},
    {"stationName": "Bilbao-Intermod. Abando Indalecio Prieto",
     "stationId": "13200"},
    {"stationName": "A Coruña", "stationId": "31412"},
]

# Foreign stop_ids inside the Spain bounding box / Spanish-looking
# prefixes (see module docstring). 87xxx = France, 96xxx = Portugal.
_FOREIGN_IDS = {"79316", "94021", "94033", "94346"}  # Cerbère, Nine,
# Viana do Castelo, Porto Campanhã


def _is_spanish_stop(stop_id: str, lat, lon) -> bool:
    if stop_id in _FOREIGN_IDS or stop_id[:2] in ("87", "96"):
        return False
    if lat is None or lon is None:
        return True
    # Mainland + Balearics rectangle; Perpignan/Cerbère/Narbonne sit
    # inside it and are caught by the prefix/id rules above, while
    # Lyon/Marseille/etc. fall outside.
    return 35.8 <= lat <= 44.0 and -9.7 <= lon <= 3.5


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


def _parse_gtfs_time(value: str) -> int | None:
    """'9:10:00' / '25:10:00' -> seconds after service-date midnight."""
    value = (value or "").strip()
    if not value:
        return None
    try:
        h, m, s = value.split(":")
        return int(h) * 3600 + int(m) * 60 + int(s)
    except ValueError:
        return None


def _midnight_ts(day: date) -> int:
    return int(datetime.combine(day, dtime.min, TZ).timestamp())


# ------------------------------------------------------------- feed model

class _Trip:
    __slots__ = ("feed", "trip_id", "product", "number", "dates", "stops")

    def __init__(self, feed, trip_id, product, number, dates):
        self.feed = feed            # "ld" | "cer"
        self.trip_id = trip_id
        self.product = product      # AVE / Regional / R15 / C5 ...
        self.number = number        # train number as displayed
        self.dates = dates          # tuple[date] in loaded window
        self.stops = ()             # tuple[(stop_id, arr_secs, dep_secs)]


class _Feed:
    """One parsed static feed, windowed to yesterday/today/tomorrow."""

    __slots__ = ("name", "stops", "trips", "dep_index", "arr_index",
                 "window", "loaded_at", "validators")

    def __init__(self, name, stops, trips, window, validators):
        self.name = name
        self.stops = stops          # stop_id -> (name, lat, lon)
        self.trips = trips          # trip_id -> _Trip
        self.window = window        # (first_date, last_date)
        self.loaded_at = time.monotonic()
        self.validators = validators  # {"etag":..., "last_modified":...}
        # Per-station indexes of (ts, trip_id, service_date, stop_idx),
        # sorted by ts: departures by departure ts, arrivals by arrival
        # ts. Board selection bisects and walks outwards, so a board
        # never scans the whole timetable.
        self.dep_index: dict[str, list] = {}
        self.arr_index: dict[str, list] = {}
        for trip in trips.values():
            last = len(trip.stops) - 1
            for day in trip.dates:
                base = _midnight_ts(day)
                for idx, (stop_id, arr, dep) in enumerate(trip.stops):
                    if idx < last:
                        self.dep_index.setdefault(stop_id, []).append(
                            (base + dep, trip.trip_id, day, idx))
                    if idx > 0:
                        self.arr_index.setdefault(stop_id, []).append(
                            (base + arr, trip.trip_id, day, idx))
        for index in (self.dep_index, self.arr_index):
            for entries in index.values():
                entries.sort()


def _csv_rows(zf: zipfile.ZipFile, filename: str):
    """Yield stripped dict rows from a GTFS txt file (small files)."""
    if filename not in zf.namelist():
        return
    with zf.open(filename) as raw:
        text = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
        for row in csv.DictReader(text):
            yield {(k or "").strip():
                   (v.strip() if isinstance(v, str) else v)
                   for k, v in row.items() if k}


def _active_dates(zf: zipfile.ZipFile, window: list[date]) -> dict:
    """service_id -> tuple of window dates it runs on.

    calendar.txt ranges/weekdays, then calendar_dates.txt exceptions
    (type 1 adds, type 2 removes). Only window dates are materialised,
    so LD's 19.5k exception rows stay cheap.
    """
    window_str = {d.strftime("%Y%m%d"): d for d in window}
    active: dict[str, set] = {}
    dow_names = ("monday", "tuesday", "wednesday", "thursday",
                 "friday", "saturday", "sunday")
    for row in _csv_rows(zf, "calendar.txt"):
        sid = row.get("service_id") or ""
        if not sid:
            continue
        days = {d for d in window
                if row.get("start_date", "") <= d.strftime("%Y%m%d")
                <= row.get("end_date", "")
                and row.get(dow_names[d.weekday()]) == "1"}
        if days:
            active[sid] = days
    for row in _csv_rows(zf, "calendar_dates.txt"):
        day = window_str.get(row.get("date") or "")
        if day is None:
            continue
        sid = row.get("service_id") or ""
        if row.get("exception_type") == "1":
            active.setdefault(sid, set()).add(day)
        elif row.get("exception_type") == "2" and sid in active:
            active[sid].discard(day)
    return {sid: tuple(sorted(days)) for sid, days in active.items() if days}


_CER_NUMBER_RE = re.compile(r"D(\d+)")


def _parse_feed(name: str, payload: bytes, window: list[date],
                validators: dict) -> _Feed:
    zf = zipfile.ZipFile(io.BytesIO(payload))
    stops = {}
    for row in _csv_rows(zf, "stops.txt"):
        stop_id = row.get("stop_id") or ""
        if not stop_id:
            continue
        try:
            lat, lon = float(row["stop_lat"]), float(row["stop_lon"])
        except (KeyError, TypeError, ValueError):
            lat = lon = None
        stops[sys.intern(stop_id)] = (row.get("stop_name") or stop_id,
                                      lat, lon)
    routes = {}
    for row in _csv_rows(zf, "routes.txt"):
        if row.get("route_id"):
            routes[row["route_id"]] = row.get("route_short_name") or ""
    active = _active_dates(zf, window)
    trips: dict[str, _Trip] = {}
    for row in _csv_rows(zf, "trips.txt"):
        dates = active.get(row.get("service_id") or "")
        trip_id = row.get("trip_id") or ""
        if not dates or not trip_id:
            continue
        number = row.get("trip_short_name") or ""
        if not number:  # CER: 5139D25624R1 -> 25624
            m = _CER_NUMBER_RE.search(trip_id)
            number = m.group(1) if m else ""
        trips[sys.intern(trip_id)] = _Trip(
            name, sys.intern(trip_id),
            routes.get(row.get("route_id") or "", ""), number, dates)
    # stop_times is the big one (CER: 1.82M rows / 275MB raw). Scan raw
    # lines, split only rows whose trip is kept: fields are ids, times
    # and integers, never quoted or comma-bearing in either feed.
    kept: dict[str, list] = {tid: [] for tid in trips}
    kept_bytes = {tid.encode(): tid for tid in trips}
    with zf.open("stop_times.txt") as raw:
        header = raw.readline().decode("utf-8-sig").strip().split(",")
        col = {h.strip(): i for i, h in enumerate(header)}
        i_trip = col["trip_id"]
        i_arr, i_dep = col["arrival_time"], col["departure_time"]
        i_stop, i_seq = col["stop_id"], col["stop_sequence"]
        for line in raw:
            # Cheap reject: trip_id is the first field in both feeds;
            # fall back to a full split if a future feed reorders.
            if i_trip == 0:
                tid_b = line.split(b",", 1)[0].strip()
                tid = kept_bytes.get(tid_b)
                if tid is None:
                    continue
                parts = line.rstrip(b"\r\n").split(b",")
            else:
                parts = line.rstrip(b"\r\n").split(b",")
                if len(parts) <= max(col.values()):
                    continue
                tid = parts[i_trip].decode().strip()
                if tid not in kept:
                    continue
            if len(parts) <= max(i_arr, i_dep, i_stop, i_seq):
                continue
            arr = _parse_gtfs_time(parts[i_arr].decode())
            dep = _parse_gtfs_time(parts[i_dep].decode())
            if arr is None and dep is None:
                continue
            try:
                seq = int(parts[i_seq])
            except ValueError:
                seq = 0
            stop_id = sys.intern(parts[i_stop].decode().strip())
            kept[tid].append((seq, stop_id,
                              arr if arr is not None else dep,
                              dep if dep is not None else arr))
    for tid, rows_ in kept.items():
        rows_.sort()
        stops_tuple = tuple((sid, arr, dep) for _, sid, arr, dep in rows_)
        if len(stops_tuple) >= 2:
            trips[tid].stops = stops_tuple
        else:
            del trips[tid]
    return _Feed(name, stops, trips, (window[0], window[-1]), validators)


# ------------------------------------------------------------------- RT

def _parse_rt(payloads: dict) -> dict:
    """Merge the four RT JSON payloads into trip_id -> info dict.

    info: {delay_minutes, cancelled, skipped:set[stop_id],
           stu:{stop_id:(delay_minutes|None, epoch|None)} (CER only),
           platform, live:(lat, lon, vehicle_ts|None)}
    ADDED/SPECIAL trips have no static trip and are dropped here by
    simply never matching a board/details lookup.
    """
    info: dict[str, dict] = {}

    def entry(trip_id):
        return info.setdefault(trip_id, {
            "delay_minutes": None, "cancelled": False, "skipped": set(),
            "stu": {}, "platform": "", "live": None})

    for key in ("ld_updates", "cer_updates"):
        data = payloads.get(key) or {}
        for ent in data.get("entity") or []:
            tu = ent.get("tripUpdate") or {}
            trip = tu.get("trip") or {}
            trip_id = trip.get("tripId") or ""
            if not trip_id:
                continue
            e = entry(trip_id)
            if trip.get("scheduleRelationship") == "CANCELED":
                e["cancelled"] = True
            delay = tu.get("delay")
            if isinstance(delay, (int, float)):
                e["delay_minutes"] = round(delay / 60)
            for stu in tu.get("stopTimeUpdate") or []:
                stop_id = stu.get("stopId") or ""
                if not stop_id:
                    continue
                if stu.get("scheduleRelationship") == "SKIPPED":
                    e["skipped"].add(stop_id)
                elif key == "cer_updates":
                    # CER per-stop times/delays are usable; LD ones
                    # are stale and deliberately ignored (SKIPPED
                    # above is the only LD stu signal taken).
                    for field in ("departure", "arrival"):
                        part = stu.get(field) or {}
                        d, t = part.get("delay"), part.get("time")
                        if d is not None or t is not None:
                            e["stu"][stop_id] = (
                                round(d / 60) if isinstance(d, (int, float))
                                else None,
                                int(t) if str(t).isdigit() else None)
                            break
    for key in ("ld_vehicles", "cer_vehicles"):
        data = payloads.get(key) or {}
        for ent in data.get("entity") or []:
            veh = ent.get("vehicle") or {}
            trip_id = (veh.get("trip") or {}).get("tripId") or ""
            if not trip_id:
                continue
            e = entry(trip_id)
            label = (veh.get("vehicle") or {}).get("label") or ""
            m = re.search(r"PLATF\.\(([^)]+)\)", label)
            if m:
                e["platform"] = m.group(1).strip()
            pos = veh.get("position") or {}
            try:
                lat, lon = float(pos["latitude"]), float(pos["longitude"])
            except (KeyError, TypeError, ValueError):
                continue
            ts = veh.get("timestamp")
            e["live"] = (lat, lon, int(ts) if str(ts).isdigit() else None)
    return info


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


class SpainProvider:
    country = "es"
    label = "Renfe"
    source = "renfe-gtfs"
    tz = TZ
    note = ES_NOTE
    verified_live = True

    def __init__(self, fetch_static=None, fetch_json=None, now_fn=None):
        # Injectable fetchers for tests: fetch_static(url, validators)
        # -> (status, headers, body); fetch_json(url) -> parsed JSON.
        self._fetch_static = fetch_static or _http_get
        self._fetch_json = fetch_json or self._default_fetch_json
        self._now_fn = now_fn or (lambda: datetime.now(TZ))
        self._lock = threading.Lock()
        self._feeds: dict[str, _Feed] = {}
        self._loading = False
        self._ld_ready = threading.Event()
        self._cer_ready = threading.Event()
        self._last_check = 0.0     # monotonic of last load/re-check
        self._next_retry = 0.0
        self._errors: dict[str, str] = {}
        self._rt_cache = TTLCache(max_entries=4)

    # -- lifecycle ---------------------------------------------------

    @staticmethod
    def _default_fetch_json(url: str):
        _, _, body = _http_get(url, timeout=15.0)
        return json.loads(body.decode())

    def _window(self) -> list[date]:
        today = self._now_fn().astimezone(TZ).date()
        return [today - timedelta(days=1), today,
                today + timedelta(days=1)]

    def _now(self) -> datetime:
        now = self._now_fn()
        if now.tzinfo is None:
            return now.replace(tzinfo=TZ)
        return now.astimezone(TZ)

    def _anchor(self, when: datetime | None) -> datetime:
        if when is None:
            return self._now()
        if when.tzinfo is None:
            return when.replace(tzinfo=TZ)
        return when.astimezone(TZ)

    def _ensure_loading(self) -> None:
        """Start the background load/refresh if one is due. Never blocks."""
        now = time.monotonic()
        with self._lock:
            if self._loading or now < self._next_retry:
                return
            window = self._window()
            stale_window = any(
                f.window != (window[0], window[-1])
                for f in self._feeds.values())
            due = (len(self._feeds) < 2 or stale_window
                   or now - self._last_check >= RECHECK_SECONDS)
            if not due:
                return
            self._loading = True
        threading.Thread(target=self._load_all, daemon=True,
                         name="spain-gtfs-load").start()

    def _load_all(self) -> None:
        # LD first so boards are usable while CER's big scan runs.
        try:
            self._load_feed("ld", LD_STATIC_URL)
            self._load_feed("cer", CER_STATIC_URL)
        finally:
            with self._lock:
                self._loading = False
                self._last_check = time.monotonic()
                if self._errors:
                    self._next_retry = time.monotonic() + RETRY_SECONDS

    def _load_feed(self, name: str, url: str) -> None:
        window = self._window()
        with self._lock:
            current = self._feeds.get(name)
        validators = current.validators if current else None
        # Conditional re-check only when the loaded window is still
        # current; a rolled window needs fresh bytes to re-window.
        if current and current.window != (window[0], window[-1]):
            validators = None
        try:
            status, headers, body = self._fetch_static(url, validators)
            if status == 304 and current is not None:
                return  # unchanged; keep last good
            if not body:
                raise RuntimeError(f"empty response (HTTP {status})")
            new_validators = {
                "etag": headers.get("ETag") if headers else None,
                "last_modified": (headers.get("Last-Modified")
                                  if headers else None),
            }
            feed = _parse_feed(name, body, window, new_validators)
            if not feed.trips:
                raise RuntimeError("parsed timetable has no trips in window")
        except Exception as exc:  # noqa: BLE001 — keep last good feed
            with self._lock:
                self._errors[name] = f"{type(exc).__name__}: {exc}"
            return
        with self._lock:
            self._feeds[name] = feed
            self._errors.pop(name, None)
        (self._ld_ready if name == "ld" else self._cer_ready).set()

    def _wait_for_ld(self) -> None:
        self._ensure_loading()
        if "ld" in self._feeds:
            return
        if not self._ld_ready.wait(BLOCK_CAP_SECONDS):
            raise RuntimeError(
                "Spain timetable loading… (Renfe GTFS download in "
                "progress; try again in a few seconds)")
        if "ld" not in self._feeds:
            raise RuntimeError(
                "Spain timetable failed to load: "
                + self._errors.get("ld", "unknown error"))

    def load_status(self) -> dict:
        """Diagnostics for the parent/tests; not part of the board API."""
        with self._lock:
            return {
                "loaded": sorted(self._feeds),
                "loading": self._loading,
                "errors": dict(self._errors),
                "window": {n: [str(f.window[0]), str(f.window[1])]
                           for n, f in self._feeds.items()},
                "trips": {n: len(f.trips) for n, f in self._feeds.items()},
                "stops": {n: len(f.stops) for n, f in self._feeds.items()},
            }

    def _rt(self) -> dict:
        """RT info by trip_id, fetched at most every 45s, coalesced.

        Any feed failure degrades to timetable-only for that feed;
        even total failure returns {} (cached, so a dead RT host is
        not hammered) and never breaks a board.
        """
        def fetch():
            payloads = {}
            for key, url in RT_URLS.items():
                try:
                    payloads[key] = self._fetch_json(url)
                except Exception:  # noqa: BLE001 — degrade per feed
                    payloads[key] = None
            return _parse_rt(payloads)
        try:
            return self._rt_cache.get_or_fetch("es-rt", RT_TTL_SECONDS,
                                               fetch)
        except Exception:  # noqa: BLE001
            return {}

    # -- search ------------------------------------------------------

    def search_stations(self, q: str) -> list[dict]:
        self._ensure_loading()  # never blocks; seed until data lands
        query = _norm(q)
        if not query:
            return []
        with self._lock:
            feeds = list(self._feeds.values())
        if not feeds:
            pool = [(s["stationName"], s["stationId"], 0) for s in ES_SEED]
        else:
            merged: dict[str, str] = {}
            traffic: dict[str, int] = {}
            for feed in feeds:  # LD first: its names win on overlap
                for stop_id, (name, lat, lon) in feed.stops.items():
                    if stop_id not in merged and _is_spanish_stop(
                            stop_id, lat, lon):
                        merged[stop_id] = name
                for stop_id, entries in feed.dep_index.items():
                    traffic[stop_id] = traffic.get(stop_id, 0) + len(entries)
            # Seed stations stay findable while CER is still loading
            # (their real names win once both feeds are in).
            for s in ES_SEED:
                merged.setdefault(s["stationId"], s["stationName"])
            pool = [(name, sid, traffic.get(sid, 0))
                    for sid, name in merged.items()]
        scored = []
        for name, sid, departures in pool:
            rank = _search_rank(_norm(name), query)
            if rank is not None:
                # Within a rank, busiest station first: "malaga"
                # should surface María Zambrano, not the airport halt
                # (a pure length tiebreak did the opposite).
                scored.append((rank, -departures, len(name), name,
                               {"stationName": name, "stationId": sid}))
        scored.sort(key=lambda x: (x[0], x[1], x[2], x[3]))
        return [s for _, _, _, _, s in scored[:15]]

    # -- board -------------------------------------------------------

    def get_board(self, station: str, kind: str = "departure",
                  rows: int = 10, to: str | None = None,
                  when: datetime | None = None,
                  recent_cap: int | None = None) -> dict:
        """Board centred on ``when`` (default now, Europe/Madrid).

        Selection: up to ``rows`` upcoming from the anchor plus up to
        ``recent_cap`` (default 5) recent within the 2h before it
        (Italy/Austria semantics), sorted. Past and
        future anchors work from the timetable within the loaded
        yesterday..tomorrow window. RT delay/cancellation/platform is
        applied only when the anchor is within ~3h of now — RT
        describes trains running now, so stamping it onto a replay or
        tomorrow anchor would invent delays; outside that window
        delay_minutes is None ("Scheduled").
        """
        self._wait_for_ld()
        station = str(station).strip()
        anchor = when or self._now_fn()
        if anchor.tzinfo is None:
            anchor = anchor.replace(tzinfo=TZ)
        else:
            anchor = anchor.astimezone(TZ)
        with self._lock:
            feeds = [self._feeds[n] for n in ("ld", "cer")
                     if n in self._feeds]
        window = (min(f.window[0] for f in feeds),
                  max(f.window[1] for f in feeds))
        if not (window[0] <= anchor.date()
                <= window[1] + timedelta(days=1)):
            raise RuntimeError(
                f"Spain timetable is loaded for {window[0]} to "
                f"{window[1]}; {anchor.date()} is outside that window")
        rt = self._rt() if abs(anchor - self._now_fn()) <= RT_ANCHOR_WINDOW \
            else {}
        cap = 5 if recent_cap is None else max(0, recent_cap)
        anchor_ts = int(anchor.timestamp())
        # Walk each feed's station index outwards from the anchor,
        # merging by scheduled ts. Candidates sharing (number, ts) at
        # this station form one dedupe group (LD portions, LD-vs-CER
        # duplicates); groups are emitted whole so platform/product/
        # destinations can merge across the group.
        indexes = []
        for feed in feeds:
            entries = (feed.dep_index if kind != "arrival"
                       else feed.arr_index).get(station, [])
            pos = bisect_left(entries, (anchor_ts,))
            indexes.append([feed, entries, pos - 1, pos])  # back, fwd

        def next_group(direction: int):
            # direction -1: latest group before anchor; +1: earliest
            # group at/after anchor. Returns (ts, [(feed, entry)...])
            # or None. The `to` endpoint filter is applied by caller
            # per group (any portion reaching `to` keeps the group).
            best_ts = None
            for _, entries, back, fwd in indexes:
                i = back if direction < 0 else fwd
                if 0 <= i < len(entries):
                    ts = entries[i][0]
                    if best_ts is None or (ts > best_ts if direction < 0
                                           else ts < best_ts):
                        best_ts = ts
            if best_ts is None:
                return None
            group = []
            for slot in indexes:
                feed, entries = slot[0], slot[1]
                i = slot[2] if direction < 0 else slot[3]
                while 0 <= i < len(entries) and entries[i][0] == best_ts:
                    group.append((feed, entries[i]))
                    i += direction
                if direction < 0:
                    slot[2] = i
                else:
                    slot[3] = i
            return best_ts, group

        def collect(direction: int, limit: int) -> list[dict]:
            out = []
            seen_keys = set()
            while len(out) < limit:
                nxt = next_group(direction)
                if nxt is None:
                    break
                ts, entries = nxt
                if direction < 0 and ts < anchor_ts - 2 * 3600:
                    break  # recent window is 2h, as Italy/Austria
                # Split the same-ts entries into dedupe groups by
                # train number (portions/duplicates share a number;
                # unrelated trains at the same minute do not merge).
                by_number: dict[str, list] = {}
                for feed, entry in entries:
                    trip = feed.trips[entry[1]]
                    key = trip.number.lstrip("0") or trip.trip_id
                    by_number.setdefault(key, []).append((feed, entry))
                services = []
                for key, members in by_number.items():
                    if (key, ts) in seen_keys:
                        continue
                    seen_keys.add((key, ts))
                    svc = self._board_service(
                        members, station, kind, to, rt,
                        self._now_fn().astimezone(TZ).date())
                    if svc is not None:
                        services.append(svc)
                # Same-minute groups keep a stable order either way.
                services.sort(key=lambda s: s["uid"])
                out.extend(services if direction > 0
                           else reversed(services))
            # Both directions walk away from the anchor, so the
            # first `limit` are the closest to it.
            return out[:limit]

        recent = collect(-1, cap)
        upcoming = collect(1, max(0, rows))
        # collect(-1) walks backwards; reverse into time order. Its
        # internal same-minute order was pre-reversed to compensate.
        recent.reverse()
        services = recent + upcoming
        station_name = station
        for feed in feeds:
            if station in feed.stops:
                station_name = feed.stops[station][0]
                break
        note = self.note
        if "cer" not in self._feeds:
            note += " Cercanías timetable is still loading."
        return {
            "source": self.source, "country": self.country,
            "station": f"ES:{station}", "station_id": station,
            "station_name": station_name,
            "generated_at": datetime.now().isoformat(timespec="seconds"),
            "kind": kind, "filter_to": to, "services": services,
            "note": note,
        }

    def _board_service(self, members, station, kind, to, rt, today):
        """Merge one dedupe group into a single board service dict.

        Primary trip (service_id/details target): the CER trip when
        present (platform + full Rodalies stops), else the longest LD
        portion (most stops, then latest arrival). Displayed product
        prefers LD ("Regional") over the CER line when both feeds carry
        the train, per spec; platform prefers CER. Portion destinations
        that diverge are merged ("Barcelona-Sants / Calatayud") with
        destination_crs from the primary portion.
        """
        def portion_rank(member):
            feed, (_, trip_id, day, idx) = member
            trip = feed.trips[trip_id]
            final_arr = trip.stops[-1][1]
            return (len(trip.stops), final_arr)
        cer = [m for m in members if m[0].name == "cer"]
        ld = [m for m in members if m[0].name == "ld"]
        primary_feed, (_, primary_id, primary_day, primary_idx) = max(
            cer or members, key=portion_rank)
        primary = primary_feed.trips[primary_id]
        base = _midnight_ts(primary_day)
        _, arr_secs, dep_secs = primary.stops[primary_idx]
        scheduled_ts = base + (arr_secs if kind == "arrival" else dep_secs)
        # Other endpoint (destination for departures, origin for
        # arrivals), merged across diverging portions, longest first.
        ordered = sorted(members, key=portion_rank, reverse=True)
        other_names, other_crs = [], ""
        for feed, (_, trip_id, day, idx) in ordered:
            trip = feed.trips[trip_id]
            end_id = trip.stops[-1][0] if kind != "arrival" \
                else trip.stops[0][0]
            end_name = feed.stops.get(end_id, (end_id,))[0]
            if end_name not in other_names:
                other_names.append(end_name)
            if trip_id == primary_id:
                other_crs = end_id
        if to and not any(
                (feed.trips[tid].stops[-1][0] if kind != "arrival"
                 else feed.trips[tid].stops[0][0]) == to
                for feed, (_, tid, _, _) in members):
            return None
        # RT: primary first, then any group member (portions share a
        # delay; the CER twin carries the platform). An LD trip_id
        # repeats across days, so RT (which describes the run in
        # progress now) is only joined to today/yesterday instances,
        # never to tomorrow's run of the same trip_id.
        def rt_for(trip_id, day):
            return (rt.get(trip_id) or {}) if day <= today else {}
        delay_minutes, cancelled, platform = None, False, ""
        primary_rt = rt_for(primary_id, primary_day)
        if primary_rt.get("cancelled"):
            cancelled = True
        if station in (primary_rt.get("skipped") or set()):
            cancelled = True
        for feed, (_, trip_id, day, _) in ordered:
            e = rt_for(trip_id, day)
            if not platform and e.get("platform"):
                platform = e["platform"]
            if delay_minutes is None:
                stu = (e.get("stu") or {}).get(station)
                if stu and stu[0] is not None:
                    delay_minutes = stu[0]
                elif stu and stu[1] is not None:
                    derived = round((stu[1] - scheduled_ts) / 60)
                    if abs(derived) <= 360:
                        delay_minutes = derived
                elif e.get("delay_minutes") is not None:
                    delay_minutes = e["delay_minutes"]
        if cancelled:
            delay_minutes = None
        product = (max(ld, key=portion_rank)[0].trips[
            max(ld, key=portion_rank)[1][1]].product if ld
            else primary.product)
        uid = f"{product} {primary.number}".strip() or primary_id
        svc = {
            "service_id": f"ES:{primary_id}",
            "uid": uid,
            "operator": "Renfe",
            "scheduled": _hhmm_from_ts(scheduled_ts),
            "scheduled_date": datetime.fromtimestamp(
                scheduled_ts, self.tz).date().isoformat(),
            "scheduled_ts": int(scheduled_ts),
            "expected": _expected(scheduled_ts, delay_minutes, cancelled),
            "platform": platform,
            "status": _status(delay_minutes, cancelled),
            "delay_minutes": delay_minutes,
            "cancelled": cancelled,
            "cancel_reason": ("Cancelled by operator" if cancelled
                              and primary_rt.get("cancelled")
                              else "Not stopping at this station"
                              if cancelled else ""),
            "delay_reason": "",
        }
        if kind == "arrival":
            svc["origin"] = " / ".join(other_names)
            svc["origin_crs"] = other_crs
        else:
            svc["destination"] = " / ".join(other_names)
            svc["destination_crs"] = other_crs
        return svc

    def search_train(self, number: str) -> list[dict]:
        """Direct number lookup in loaded GTFS trips — no station
        board. Cold feed: kick the load, return empty."""
        bare = str(number or "").split()[-1].lstrip("0") or "0"
        self._ensure_loading()
        with self._lock:
            feeds = [self._feeds[n] for n in ("ld", "cer")
                     if n in self._feeds]
        out = []
        for feed in feeds:
            for trip in feed.trips.values():
                if str(trip.number).lstrip("0") != bare or not trip.stops:
                    continue
                origin = feed.stops.get(trip.stops[0][0],
                                        (trip.stops[0][0],))[0]
                dest = feed.stops.get(trip.stops[-1][0],
                                      (trip.stops[-1][0],))[0]
                dep = trip.stops[0][2]
                out.append({
                    "service_id": f"ES:{trip.trip_id}",
                    "uid": f"{trip.product} {trip.number}".strip(),
                    "country": "es", "operator": "Renfe",
                    "origin": origin, "destination": dest,
                    "scheduled": f"{dep // 3600 % 24:02d}:"
                                 f"{dep % 3600 // 60:02d}",
                    "delay_minutes": None, "cancelled": False,
                })
                if len(out) >= 6:
                    return out
        return out

    # -- details -----------------------------------------------------

    def get_service_details(self, service_id: str,
                            when: datetime | None = None) -> dict:
        self._wait_for_ld()
        trip_id = service_id[3:] if str(service_id).startswith("ES:") \
            else str(service_id)
        with self._lock:
            feeds = [self._feeds[n] for n in ("ld", "cer")
                     if n in self._feeds]
        feed = trip = None
        for candidate in feeds:
            if trip_id in candidate.trips:
                feed, trip = candidate, candidate.trips[trip_id]
                break
        if trip is None:
            # A CER trip may simply not have landed yet; give it the
            # same brief grace as LD before declaring it unknown.
            if "cer" not in self._feeds and self._cer_ready.wait(5.0):
                return self.get_service_details(service_id, when)
            window = self._window()
            raise RuntimeError(
                f"Spanish train {trip_id} is not in the loaded Renfe "
                f"timetable window ({window[0]} to {window[-1]}); it "
                "may run on another date or have been retimed")
        anchor = when or self._now_fn()
        if anchor.tzinfo is None:
            anchor = anchor.replace(tzinfo=TZ)
        else:
            anchor = anchor.astimezone(TZ)
        anchor_ts = int(anchor.timestamp())
        # Pick the service-date instance nearest the anchor (a trip_id
        # can run on several window days; after-midnight trains belong
        # to yesterday's service date).
        def instance_distance(day):
            base = _midnight_ts(day)
            start, end = base + trip.stops[0][2], base + trip.stops[-1][1]
            if start <= anchor_ts <= end:
                return 0
            return min(abs(anchor_ts - start), abs(anchor_ts - end))
        day = min(trip.dates, key=instance_distance)
        base = _midnight_ts(day)
        # RT only near now, as on boards: a replay/future anchor gets
        # the plain timetable, not today's delays stamped onto it.
        rt = self._rt() if abs(anchor - self._now_fn()) <= RT_ANCHOR_WINDOW \
            else {}
        # RT describes the run in progress now; never stamp it onto
        # tomorrow's instance of a repeating LD trip_id.
        if day > self._now_fn().astimezone(TZ).date():
            rt = {}
        e = rt.get(trip_id) or {}
        cancelled = bool(e.get("cancelled"))
        skipped = e.get("skipped") or set()
        trip_delay = e.get("delay_minutes")
        now_ts = int(self._now_fn().timestamp())
        points = []
        for idx, (stop_id, arr_secs, dep_secs) in enumerate(trip.stops):
            # Calling-point clock: departure where the train continues,
            # arrival at the terminus (mirrors the other providers'
            # single scheduled/expected pair per point).
            is_last = idx == len(trip.stops) - 1
            secs = arr_secs if is_last else dep_secs
            scheduled_ts = base + secs
            delay = trip_delay
            stu = (e.get("stu") or {}).get(stop_id)
            if stu and stu[0] is not None:
                delay = stu[0]
            elif stu and stu[1] is not None:
                derived = round((stu[1] - scheduled_ts) / 60)
                if abs(derived) <= 360:
                    delay = derived
            stop_cancelled = cancelled or stop_id in skipped
            if stop_cancelled:
                delay = None
            name, lat, lon = feed.stops.get(stop_id, (stop_id, None, None))
            expected_ts = scheduled_ts + (delay or 0) * 60
            points.append({
                "name": name, "crs": stop_id,
                "scheduled": _hhmm_from_ts(scheduled_ts),
                "expected": _expected(scheduled_ts, delay, stop_cancelled),
                "actual": "",
                # Per-stop platforms are not published (the CER
                # vehicle-label platform is for the train's current
                # stop, which one is not stated); top-level platform
                # carries it instead of guessing a calling point.
                "platform": "",
                "cancelled": stop_cancelled,
                "scheduled_ts": scheduled_ts,
                "expected_ts": expected_ts,
                "delay_minutes": delay,
                "arrived": bool(rt) and not stop_cancelled and idx > 0
                           and base + arr_secs + (delay or 0) * 60 <= now_ts,
                "departed": bool(rt) and not stop_cancelled
                            and not is_last and expected_ts <= now_ts,
                "lat": lat, "lon": lon,
            })
        first, last = points[0], points[-1]
        result = {
            "source": self.source, "country": self.country,
            "service_id": f"ES:{trip_id}",
            "uid": f"{trip.product} {trip.number}".strip() or trip_id,
            "operator": "Renfe",
            "scheduled": first["scheduled"], "expected": first["expected"],
            "platform": e.get("platform", ""),
            "cancelled": cancelled,
            "origin": first["name"], "destination": last["name"],
            "calling_points": points, "note": self.note,
        }
        live = e.get("live")
        # Only for the instance actually running around now.
        running = (base + trip.stops[0][2] - 3600 <= now_ts
                   <= base + trip.stops[-1][1] + 7200)
        if live and rt and running:
            lat, lon, vehicle_ts = live
            # Freshness: per-vehicle timestamp when present (CER);
            # LD has none, so the 45s RT cache fetch time is the bound.
            if vehicle_ts is None or abs(
                    int(self._now_fn().timestamp()) - vehicle_ts) <= 600:
                result["live_position"] = {"lat": lat, "lon": lon}
        return result

    # -- journey planner ---------------------------------------------

    @staticmethod
    def _normalise_stop_id(stop_id) -> str:
        value = str(stop_id or "").strip()
        if value.upper().startswith("ES:"):
            value = value[3:]
        return value

    @staticmethod
    def _plan_station(feeds, stop_id: str, name_override) -> dict:
        name, country = name_override, "es"
        for feed in feeds:
            if stop_id in feed.stops:
                stop_name, lat, lon = feed.stops[stop_id]
                name = name or stop_name
                if not _is_spanish_stop(stop_id, lat, lon):
                    # Foreign LD stops ride along (Lyon, Porto…).
                    if stop_id[:2] == "87" or stop_id == "79316":
                        country = "fr"
                    elif stop_id[:2] == "96" or stop_id in (
                            "94021", "94033", "94346"):
                        country = "pt"
                break
        return _jm_station(name or stop_id, stop_id, country)

    def plan(self, from_id, to_id, when=None, from_name=None,
             to_name=None) -> list[dict]:
        """Direct Renfe trains from ``from_id`` to ``to_id`` (ADIF
        stop ids) departing at/after ``when`` (default now,
        Europe/Madrid; naive means Madrid).

        Computed from both GTFS departure indexes (LD + Cercanías):
        bisect each to the anchor and walk merged candidates — at
        least the next ~3h and at least the first ~40 departures,
        extending (bounded: 24h / 800 candidates) until 8 direct
        trains are found. Candidates sharing (train number,
        departure) form one dedupe group (LD portions splitting to
        different destinations, LD-vs-CER Rodalies duplicates): the
        group yields one journey, from the longest portion that
        reaches ``to_id``, with RT delay/cancellation/platform
        merged across the group and the LD product name preferred,
        mirroring board semantics. RT is overlaid only when the
        anchor is within ~3h of now and never onto tomorrow's run
        of a repeating trip_id. Platforms: LD platforms are not
        published by Renfe (None + "platform not published"); a
        Cercanías platform is shown when RT carries it, otherwise
        None + "platform announced later". Timetable loading
        failures propagate as RuntimeError from _wait_for_ld; an
        anchor outside the loaded window raises RuntimeError, as
        on boards.
        """
        from_stop = self._normalise_stop_id(from_id)
        to_stop = self._normalise_stop_id(to_id)
        if not from_stop or not to_stop or from_stop == to_stop:
            return []
        self._wait_for_ld()
        anchor = self._anchor(when)
        with self._lock:
            feeds = [self._feeds[n] for n in ("ld", "cer")
                     if n in self._feeds]
            cer_loaded = "cer" in self._feeds
        window = (min(f.window[0] for f in feeds),
                  max(f.window[1] for f in feeds))
        if not (window[0] <= anchor.date()
                <= window[1] + timedelta(days=1)):
            raise RuntimeError(
                f"Spain timetable is loaded for {window[0]} to "
                f"{window[1]}; {anchor.date()} is outside that window")
        now = self._now()
        rt = self._rt() if abs(anchor - now) <= RT_ANCHOR_WINDOW else {}
        today = now.date()
        anchor_ts = int(anchor.timestamp())
        # Merged walk over both feeds' indexes, a whole departure
        # minute at a time so a dedupe group is never split by a
        # scan bound. Groups keep insertion (departure) order.
        pointers = []
        for feed in feeds:
            entries = feed.dep_index.get(from_stop, [])
            pointers.append([feed, entries,
                             bisect_left(entries,
                                 (anchor_ts - DEPARTURE_GRACE_SECONDS,))])
        groups: dict[tuple, list] = {}
        reaching: set = set()
        scanned = 0
        while True:
            next_ts = None
            for _feed, entries, pos in pointers:
                if pos < len(entries) and (next_ts is None
                                           or entries[pos][0] < next_ts):
                    next_ts = entries[pos][0]
            if next_ts is None or next_ts > anchor_ts + 24 * 3600 \
                    or scanned >= 800:
                break
            if (scanned >= 40 and next_ts > anchor_ts + 3 * 3600
                    and len(reaching) >= 8):
                break
            for slot in pointers:
                feed, entries = slot[0], slot[1]
                while slot[2] < len(entries) \
                        and entries[slot[2]][0] == next_ts:
                    entry = entries[slot[2]]
                    slot[2] += 1
                    scanned += 1
                    trip = feed.trips[entry[1]]
                    key = (trip.number.lstrip("0") or trip.trip_id,
                           next_ts)
                    groups.setdefault(key, []).append((feed, entry))
                    if any(stop_id == to_stop for stop_id, _a, _d
                           in trip.stops[entry[3] + 1:]):
                        reaching.add(key)
        from_station = self._plan_station(feeds, from_stop, from_name)
        to_station = self._plan_station(feeds, to_stop, to_name)
        note = "Direct trains · Renfe only"
        if not cer_loaded:
            note += " Cercanías timetable is still loading."
        journeys: list[dict] = []
        for (_number_key, dep_ts), members in groups.items():
            # Portions of this group that actually reach to_stop,
            # with their arrival there; longest portion wins (most
            # stops, then latest final arrival; CER on a tie, as it
            # carries the platform and full stop list).
            options = []
            for feed, entry in members:
                _ts, trip_id, day, idx = entry
                trip = feed.trips[trip_id]
                base = _midnight_ts(day)
                for stop_id, arr_secs, _dep_secs in trip.stops[idx + 1:]:
                    if stop_id == to_stop:
                        options.append((feed, entry, base + arr_secs))
                        break
            options = [o for o in options if o[2] > dep_ts]
            if not options:
                continue

            def portion_rank(member):
                feed, (_ts, trip_id, _day, _idx) = member[0], member[1]
                trip = feed.trips[trip_id]
                return (len(trip.stops), trip.stops[-1][1],
                        1 if feed.name == "cer" else 0)

            primary_feed, primary_entry, arr_ts = max(
                options, key=portion_rank)
            _ts, primary_id, primary_day, _idx = primary_entry
            primary = primary_feed.trips[primary_id]
            ordered = sorted(members, key=portion_rank, reverse=True)

            def rt_for(trip_id, day):
                # RT describes the run in progress now; never stamp
                # it onto tomorrow's instance of a repeating trip_id.
                return (rt.get(trip_id) or {}) if day <= today else {}

            primary_rt = rt_for(primary_id, primary_day)
            cancelled = bool(primary_rt.get("cancelled")) or bool(
                {from_stop, to_stop}
                & (primary_rt.get("skipped") or set()))
            delay_minutes, platform = None, ""
            for feed, (_ts, trip_id, day, _idx) in ordered:
                e = rt_for(trip_id, day)
                if not platform and e.get("platform"):
                    platform = e["platform"]
                if delay_minutes is None:
                    stu = (e.get("stu") or {}).get(from_stop)
                    if stu and stu[0] is not None:
                        delay_minutes = stu[0]
                    elif stu and stu[1] is not None:
                        derived = round((stu[1] - dep_ts) / 60)
                        if abs(derived) <= 360:
                            delay_minutes = derived
                    elif e.get("delay_minutes") is not None:
                        delay_minutes = e["delay_minutes"]
            if cancelled:
                delay_minutes = None
            ld = [m for m in members if m[0].name == "ld"]
            product = ""
            if ld:
                ld_feed, ld_entry = max(ld, key=portion_rank)
                product = ld_feed.trips[ld_entry[1]].product
            product = product or primary.product
            if platform:
                platform_note = None
            elif any(feed.name == "cer" for feed, _e in members):
                platform_note = "platform announced later"
            else:
                platform_note = "platform not published"
            journeys.append(_jm_journey(
                legs=[_jm_leg(
                    uid=f"{product} {primary.number}".strip()
                        or primary_id,
                    operator="Renfe",
                    from_station=from_station, to_station=to_station,
                    dep=datetime.fromtimestamp(dep_ts, TZ),
                    arr=datetime.fromtimestamp(arr_ts, TZ),
                    dep_platform=platform or None, arr_platform=None,
                    platform_note=platform_note,
                    delay_minutes=delay_minutes, cancelled=cancelled,
                    service_id=f"ES:{primary_id}",
                    service_country="es")],
                source=self.source, note=note))
        return sort_journeys(
            filter_departures(journeys, anchor_ts))[:8]
