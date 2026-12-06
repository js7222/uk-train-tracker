"""Austria provider: ÖBB Scotty (HAFAS mgate), behind the common model.

Standalone by design: stdlib + src.cache only, no import of
src.europe (the parent wires this provider in; importing europe
here would risk a circular import). Dict shapes mirror the common
model documented in src/europe.py:

  service {service_id, uid, operator, scheduled "HH:MM",
           expected "HH:MM"|"Cancelled", platform, status,
           delay_minutes int|None, cancelled, cancel_reason,
           delay_reason, destination+destination_crs (departure)
           or origin+origin_crs (arrival)}
  board   {source, country, station "AT:<extId>", station_id,
           station_name, generated_at, kind, filter_to, services,
           note}
  details {source, country, service_id, operator, scheduled,
           expected, platform, cancelled, origin, destination,
           calling_points, note[, live_position]}
  calling point {name, crs (extId), scheduled, expected, actual,
                 platform, cancelled, scheduled_ts, expected_ts,
                 delay_minutes, arrived, departed, lat, lon,
                 border}

``expected`` is always a clock time (or "Cancelled"); lateness is
carried by ``status``/``delay_minutes``. All times Europe/Vienna.

Upstream (verified live from this VM 6 Dec 2026, samples in
/tmp/at-research/): POST https://fahrplan.oebb.at/bin/mgate.exe,
HAFAS envelope, methods LocMatch / StationBoard / JourneyDetails.
HTTP 200 even on parse errors, so err is checked at the top level
AND in svcResL[0]; unknown request fields are fatal PARSE errors,
so requests carry exactly the verified fields. Lookup tables live
in res.common (locL/prodL/opL), referenced by locX/prodX/oprX.

Verified traps handled here:
  * LocMatch returns foreign stations (Venezia, München) and POIs
    (type "P"); search keeps type "S" with countryCodeL == ["at"],
    drops pure U-Bahn/tram stops (pCls & 63 == 0; 63 is the rail
    product-class mask, also the StationBoard jnyFltrL value) and
    "(U)" entrance variants. "Wien Hbf" does NOT return Wien Hbf
    8103000 in the top 25 (U-Bahn/POI first), so major stations
    are seeded (ids/coords verified against the recorded samples)
    and merged into search, ranked exact/prefix/word-prefix with
    seed + pCls tie-breaks.
  * StationBoard times are HHMMSS, or 8-digit DDHHMMSS where DD
    is a day offset from the train's start date (01094800 =
    next-day 09:48). Past and future boards both work and retain
    realtime; boards roll over midnight.
  * On an arrivals board dirTxt is the train's DESTINATION, not
    its origin. Origin is derived from the jid 1S# extId resolved
    via common.locL (present in the recorded arrivals sample),
    then a learned/seed name table, then dirTxt as a last resort.
  * S-Bahn/REX product names embed the line ("S 80 (Zug-Nr.
    25020)"); uid is catOutS + prodCtx.num ("S 25020"), the
    actual train number.

Service id scheme (parent decision):
  AT:{number}:{yyyymmdd}:{originExtId}:{depHHMM}
number = prodCtx.num, date = trainStartDate, originExtId/depHHMM
from the jid 1S#/1T# fields (1T# is HHMM, verified against the
samples: 841 = 08:41, 2105 = 21:05; a leading day-offset digit
as in LT#10948 is stripped). Resolution boards the origin
10 minutes before depHHMM on that date, matches number (+ dep
time), then JourneyDetails on the found jid.

Caching: raw upstream payloads in a TTLCache with coalescing —
boards/details 60s, search 300s. One retry on timeout; other
upstream failures raise RuntimeError with a clear message.

Journey planner: plan() is Scotty TripSearch (depLocL/arrLocL
lids, outDate/outTime, numF, PROD 63) behind the normalised
src.journey_model shapes; foreign extId endpoints are accepted
(Nightjet Venezia -> Wien direct verified live), and
resolve_ext_id() maps a station name to an extId retaining
foreign rail stations for cross-border endpoint resolution.
"""
from __future__ import annotations

import json
import re
import socket
import unicodedata
import urllib.error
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
UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0 Safari/537.36 "
      "uk-train-tracker/0.1")
MGATE_URL = "https://fahrplan.oebb.at/bin/mgate.exe"
AID = "OWDL4fE4ixNiPBBm"

BOARD_CACHE_TTL_SECONDS = 90.0
DETAILS_CACHE_TTL_SECONDS = 60.0
SEARCH_CACHE_TTL_SECONDS = 600.0
PLAN_CACHE_TTL_SECONDS = 60.0

# UIC prefix -> country, fallback when a TripSearch locL entry
# carries no countryCodeL (foreign legs included).
_COUNTRY_BY_PREFIX = {
    "81": "at", "83": "it", "80": "de", "85": "ch", "87": "fr",
    "79": "si", "55": "hu", "54": "cz", "56": "sk", "51": "pl",
    "84": "nl", "88": "be", "71": "es", "70": "gb",
}
_cache = TTLCache(max_entries=400)
_register_persistent("austria", _cache)

AT_NOTE = (
    "ÖBB Scotty (fahrplan.oebb.at) — unofficial HAFAS endpoint, "
    "no key; may change without notice. Covers ÖBB and cross-border "
    "trains in the ÖBB timetable (incl. Italian/German legs)."
)

# Major stations seeded because LocMatch ranking buries them
# (Wien Hbf is absent from its own top-25). Ids and coordinates
# verified against the recorded 6 Dec 2026 samples (LocMatch /
# board / journey locL entries). ``aliases`` are extra search
# names: the upstream name is what boards/journeys display, but
# users type "Linz Hbf" / "Wiener Neustadt" / "St. Pölten".
SEED_STATIONS = [
    {"stationName": "Wien Hbf", "stationId": "8103000",
     "lat": 48.184986, "lon": 16.377950,
     "aliases": ["Wien Hauptbahnhof", "Vienna Hbf"]},
    {"stationName": "Wien Meidling Bahnhof", "stationId": "8100514",
     "lat": 48.174532, "lon": 16.333966, "aliases": ["Wien Meidling"]},
    {"stationName": "Salzburg Hbf", "stationId": "8100002",
     "lat": 47.813057, "lon": 13.045856, "aliases": []},
    {"stationName": "Innsbruck Hbf", "stationId": "8100108",
     "lat": 47.263043, "lon": 11.401019, "aliases": []},
    {"stationName": "Linz/Donau Hbf", "stationId": "8100013",
     "lat": 48.290241, "lon": 14.291860, "aliases": ["Linz Hbf", "Linz"]},
    {"stationName": "Graz Hbf", "stationId": "8100173",
     "lat": 47.072400, "lon": 15.416518, "aliases": []},
    {"stationName": "Klagenfurt Hbf", "stationId": "8100085",
     "lat": 46.616044, "lon": 14.313578, "aliases": []},
    {"stationName": "Villach Hbf", "stationId": "8100147",
     "lat": 46.618616, "lon": 13.848449, "aliases": []},
    {"stationName": "St.Pölten Hbf", "stationId": "8100008",
     "lat": 48.208277, "lon": 15.624681,
     "aliases": ["St. Pölten Hbf", "St Pölten", "Sankt Pölten"]},
    {"stationName": "Wels Hbf", "stationId": "8100014",
     "lat": 48.165947, "lon": 14.026507, "aliases": []},
    {"stationName": "Wr.Neustadt Hbf", "stationId": "8100516",
     "lat": 47.811080, "lon": 16.233656,
     "aliases": ["Wiener Neustadt Hbf", "Wiener Neustadt"]},
]
_SEED_BY_ID = {s["stationId"]: s for s in SEED_STATIONS}

# extId -> display name, seeded and learned from every locL seen.
# Resolves arrival origins / board station names when the current
# payload's locL does not carry the station.
_known_names: dict[str, str] = {
    s["stationId"]: s["stationName"] for s in SEED_STATIONS}


# ------------------------------------------------------------ helpers

def _clean_name(name: str) -> str:
    """Display name: drop platform-group / track suffixes the
    upstream glues on ("Wien Hbf (Bahnsteige 3-12)",
    "München Hbf Gl.5-10")."""
    out = re.sub(r"\s*\(Bahnsteige[^)]*\)\s*$", "", (name or "").strip())
    out = re.sub(r"\s+Gl\.\S+\s*$", "", out)
    return out.strip()


def _fold(text: str) -> str:
    """Lowercase, diacritics stripped, ß->ss, punctuation spaced:
    "St.Pölten Hbf" -> "st polten hbf"."""
    decomposed = unicodedata.normalize("NFD", text or "")
    plain = "".join(c for c in decomposed if not unicodedata.combining(c))
    plain = plain.replace("ß", "ss").replace("ẞ", "ss")
    return re.sub(r"[^a-z0-9]+", " ", plain.lower()).strip()


def _search_rank(name: str, needle: str) -> int | None:
    """0 exact, 1 prefix, 2 word-prefix, 3 all-tokens-substring,
    None when the name does not match the query at all (LocMatch
    returns loosely related stations, e.g. Wr.Neustadt Hbf for
    "Wien Hbf" — those must not surface)."""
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


def _parse_hafas_time(value, base_date, tz: ZoneInfo) -> datetime | None:
    """HAFAS time string -> aware datetime. "HHMMSS", or 8-digit
    "DDHHMMSS" with DD a day offset from ``base_date`` (the
    train's start date): "01094800" on 2026-12-05 is
    2026-12-06 09:48. ``base_date`` is a date object."""
    s = str(value or "").strip()
    if not s.isdigit() or base_date is None:
        return None
    if len(s) == 8:
        offset, s = int(s[:2]), s[2:]
    elif len(s) == 6:
        offset = 0
    else:
        return None
    try:
        day = base_date + timedelta(days=offset)
        return datetime(day.year, day.month, day.day,
                        int(s[0:2]), int(s[2:4]), int(s[4:6]), tzinfo=tz)
    except ValueError:
        return None


def _parse_yyyymmdd(value) -> object | None:
    s = re.sub(r"\D", "", str(value or ""))
    if len(s) != 8:
        return None
    try:
        return datetime.strptime(s, "%Y%m%d").date()
    except ValueError:
        return None


def _jid_fields(jid: str) -> dict:
    """jid "2|#VN#1#ST#...#1S#8300094#1T#1135#LS#...#LT#1838#..."
    -> {"VN": "1", "1S": "8300094", "1T": "1135", ...}."""
    parts = str(jid or "").split("#")
    out = {}
    for i in range(1, len(parts) - 1, 2):
        out[parts[i]] = parts[i + 1]
    return out


def _jid_hhmm(value) -> str | None:
    """jid time field -> "HHMM". Verified HHMM (841 = 08:41);
    values over 2359 carry a leading day-offset digit
    (LT#10948 = next-day 09:48), stripped here."""
    s = str(value or "").strip()
    if not s.isdigit():
        return None
    n = int(s) % 10000
    hh, mm = divmod(n, 100)
    if hh > 23 or mm > 59:
        return None
    return f"{hh:02d}{mm:02d}"


def _prod_number(prod: dict) -> str:
    ctx = prod.get("prodCtx") or {}
    num = str(ctx.get("num") or prod.get("number") or "").strip()
    return num


def _uid(prod: dict) -> str:
    ctx = prod.get("prodCtx") or {}
    cat = str(ctx.get("catOutS") or "").strip().upper()
    num = _prod_number(prod)
    if cat and num:
        return f"{cat} {num}"
    # Fall back to the product name minus the "(Zug-Nr. ...)" tail.
    name = re.sub(r"\s*\(Zug-Nr\.[^)]*\)\s*$", "",
                  str(prod.get("name") or "")).strip()
    return name or num


def _platform(stop: dict, prefix: str) -> str:
    for key in (f"{prefix}PltfR", f"{prefix}PltfS"):
        val = stop.get(key)
        if isinstance(val, dict) and val.get("txt"):
            return str(val["txt"])
    return ""


def _lookup(table, idx) -> dict:
    if isinstance(table, list) and isinstance(idx, int) \
            and 0 <= idx < len(table) and isinstance(table[idx], dict):
        return table[idx]
    return {}


def _learn_names(loc_l) -> None:
    for loc in loc_l or []:
        if isinstance(loc, dict) and loc.get("extId") and loc.get("name"):
            _known_names.setdefault(str(loc["extId"]),
                                    _clean_name(loc["name"]))


def _coords(loc: dict) -> tuple[float | None, float | None]:
    crd = loc.get("crd") or {}
    try:
        return float(crd["y"]) / 1e6, float(crd["x"]) / 1e6
    except (KeyError, TypeError, ValueError):
        return None, None


# ------------------------------------------------------------ provider

class AustriaProvider:
    country = "at"
    label = "ÖBB Scotty"
    source = "oebb-scotty"
    tz = ZoneInfo("Europe/Vienna")
    note = AT_NOTE
    verified_live = True
    base = MGATE_URL

    # -- upstream -------------------------------------------------

    def _mgate(self, meth: str, req: dict) -> dict:
        """One mgate call -> svcResL[0].res. Raises RuntimeError
        on upstream err / HTTP failure; one retry on timeout.
        This is the stub point for tests."""
        envelope = {
            "id": "1", "ver": "1.67", "lang": "deu",
            "auth": {"type": "AID", "aid": AID},
            "client": {"id": "OEBB", "type": "WEB",
                       "name": "webapp", "l": "vs_webapp"},
            "formatted": False,
            "svcReqL": [{"meth": meth, "req": req}],
        }
        body = json.dumps(envelope).encode()
        last_exc: Exception | None = None
        for attempt in (0, 1):
            request = urllib.request.Request(
                self.base, data=body, method="POST",
                headers={"Content-Type": "application/json",
                         "User-Agent": UA})
            try:
                with urllib.request.urlopen(request,
                                            timeout=TIMEOUT) as resp:
                    payload = json.loads(resp.read().decode())
                break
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
        else:  # pragma: no cover - loop always breaks or raises
            raise RuntimeError(f"{self.label} request failed: {last_exc}")
        # HTTP 200 even on parse errors: check err at both levels.
        if not isinstance(payload, dict) or payload.get("err") != "OK":
            raise RuntimeError(
                f"{self.label} error: "
                f"{(payload or {}).get('err')} "
                f"{(payload or {}).get('errTxt') or ''}".strip())
        svc = (payload.get("svcResL") or [{}])[0]
        if svc.get("err") != "OK":
            raise RuntimeError(
                f"{self.label} {meth} error: {svc.get('err')} "
                f"{svc.get('errTxt') or ''}".strip())
        res = svc.get("res")
        if not isinstance(res, dict):
            raise RuntimeError(f"{self.label} {meth} returned no result")
        return res

    def _loc_match(self, q: str) -> dict:
        return _cache.get_or_fetch(
            ("at-search", _fold(q)), SEARCH_CACHE_TTL_SECONDS,
            lambda: self._mgate("LocMatch", {
                "input": {"field": "S",
                          "loc": {"name": q, "type": "ALL"},
                          "maxLoc": 25}}))

    def _station_board_raw(self, ext_id: str, kind: str,
                           when: datetime, max_jny: int) -> dict:
        """Raw StationBoard res, cached/coalesced. The query time
        is floored to the minute so repeat boards inside a minute
        share one upstream call (selection against the caller's
        exact anchor happens in get_board)."""
        bucket = when.astimezone(self.tz).replace(second=0,
                                                  microsecond=0)
        name = _known_names.get(ext_id, ext_id)
        req = {
            "stbLoc": {"lid": f"A=1@O={name}@L={ext_id}@",
                       "type": "S"},
            "date": bucket.strftime("%Y%m%d"),
            "time": bucket.strftime("%H%M%S"),
            "type": "ARR" if kind == "arrival" else "DEP",
            "maxJny": max(1, min(60, int(max_jny))),
            # 63 = rail product classes only (verified: drops
            # U-Bahn/tram/bus from the Wien Hbf board).
            "jnyFltrL": [{"type": "PROD", "mode": "INC",
                          "value": "63"}],
        }
        return _cache.get_or_fetch(
            ("at-board", ext_id, kind, bucket.strftime("%Y%m%d%H%M"),
             req["maxJny"]),
            BOARD_CACHE_TTL_SECONDS,
            lambda: self._mgate("StationBoard", req))

    def _journey_raw(self, jid: str) -> dict:
        return _cache.get_or_fetch(
            ("at-journey", jid), DETAILS_CACHE_TTL_SECONDS,
            lambda: self._mgate("JourneyDetails", {"jid": jid}))

    def search_train(self, number: str) -> list[dict]:
        """Direct train-number lookup via HAFAS JourneyMatch —
        no station board. Input is the typed form ("RJ 84",
        "NJ 40236"); results carry jid + product + first/last
        stop, enough to build our AT service id."""
        query = " ".join(str(number or "").strip().upper().split())
        if not query:
            return []
        today = datetime.now(self.tz).strftime("%Y%m%d")
        res = _cache.get_or_fetch(
            ("at-train-search", query, today), 60.0,
            lambda: self._mgate("JourneyMatch", {
                "date": today, "input": query,
                "jnyFltrL": [{"type": "PROD", "mode": "INC",
                              "value": "63"}]}))
        common = res.get("common") or {}
        loc_l = common.get("locL") or []
        prod_l = common.get("prodL") or []
        _learn_names(loc_l)
        loc_by_id = {str(l["extId"]): l for l in loc_l
                     if isinstance(l, dict) and l.get("extId")}
        journeys = res.get("jnyL") or []
        if not journeys and res.get("outConL"):
            journeys = [sec.get("jny") or {}
                        for con in res["outConL"]
                        for sec in con.get("secL") or []]
        bare = query.split()[-1].lstrip("0") or "0"
        out: list[dict] = []
        seen: set[str] = set()
        for jny in journeys:
            if not isinstance(jny, dict):
                continue
            prod = _lookup(prod_l, jny.get("prodX"))
            num = _prod_number(prod) or bare
            if num.lstrip("0") != bare:
                continue
            fields = _jid_fields(jny.get("jid") or "")
            origin_id = fields.get("1S") or ""
            dep_hhmm = _jid_hhmm(fields.get("1T")) or ""
            if not origin_id or not dep_hhmm:
                continue
            date_str = (str(jny.get("trainStartDate") or "")
                        or str(jny.get("date") or "") or today)
            sid = f"AT:{num}:{date_str}:{origin_id}:{dep_hhmm}"
            if sid in seen:
                continue
            # JourneyMatch is worldwide: "1588" returned Romanian,
            # Swedish, Czech, Spanish and German trains flooding
            # the Austria results (James, 6 Dec 2026). Keep only
            # trains touching Austria/Italy/Switzerland (UIC extId
            # prefixes 81/83/85); a train wholly in Italy or
            # Switzerland is grouped under that country (IC 1588
            # Reggio->Milano is Italian, S 1588 Thusis->Chur
            # Swiss), cross-border via Austria stays Austrian.
            dest_id = fields.get("LS") or ""
            prefixes = {str(origin_id)[:2], str(dest_id)[:2]}
            if not prefixes & {"81", "83", "85"}:
                continue
            if prefixes == {"83"}:
                group_country = "it"
            elif prefixes == {"85"}:
                group_country = "ch"
            elif "81" in prefixes:
                group_country = "at"
            elif "83" in prefixes:
                # Cross-border out of Italy (RJ 84 Venezia->
                # München): ÖBB row grouped Austria; the Italian
                # provider's own enriched row shows under Italy.
                group_country = "at"
            elif "85" in prefixes:
                group_country = "ch"
            else:
                continue
            seen.add(sid)
            origin_loc = loc_by_id.get(origin_id) or {}
            dest_loc = loc_by_id.get(dest_id) or {}
            out.append({
                # uid from the source product only; never echo
                # the typed query as a category.
                "service_id": sid, "uid": _uid(prod) or num,
                "country": group_country, "operator": "ÖBB",
                "origin": _clean_name(origin_loc.get("name") or "")
                or _known_names.get(origin_id) or "",
                "destination": _clean_name(dest_loc.get("name") or "")
                or _clean_name(jny.get("dirTxt") or ""),
                "scheduled": f"{dep_hhmm[:2]}:{dep_hhmm[2:]}",
                "delay_minutes": None, "cancelled": False,
            })
        return out

    # -- search ---------------------------------------------------

    def search_stations(self, q: str) -> list[dict]:
        query = (q or "").strip()
        if not query:
            return []
        candidates: dict[str, dict] = {}

        def alias_rank(alias: str) -> int | None:
            # Aliases match strictly: exact, token-boundary
            # prefix, or all query tokens exact. Loose prefix
            # matching would surface Wr.Neustadt Hbf (alias
            # "Wiener Neustadt Hbf") for "Wien" / "Wien Hbf".
            a, q = _fold(alias), _fold(query)
            if a == q:
                return 0
            if a.startswith(q + " "):
                return 1
            if q and all(t in a.split() for t in q.split()):
                return 2
            return None

        def add(ext_id, name, p_cls, meta, seed, aliases=()):
            ranks = [_search_rank(name, query)]
            ranks += [alias_rank(a) for a in aliases]
            ranks = [r for r in ranks if r is not None]
            if not ranks:
                return
            rank = min(ranks)
            # A seed matching exactly or by prefix outranks a
            # same-prefix city meta station ("Salzburg" the meta
            # vs Salzburg Hbf the station the user wants).
            effective = 0 if seed and rank <= 1 else rank
            entry = {
                "stationName": _clean_name(name),
                "stationId": str(ext_id),
                "_sort": (effective, 0 if seed else 1,
                          1 if meta else 0, -(p_cls or 0),
                          len(name)),
            }
            old = candidates.get(str(ext_id))
            if old is None or entry["_sort"] < old["_sort"]:
                candidates[str(ext_id)] = entry

        for seed in SEED_STATIONS:
            add(seed["stationId"], seed["stationName"], 63, False,
                True, seed["aliases"])
        try:
            res = self._loc_match(query)
        except Exception:
            # Upstream unreachable: seeds still answer the major
            # stations; with no seed match, surface the failure.
            seeded = sorted(candidates.values(),
                            key=lambda e: e["_sort"])
            if seeded:
                return [{"stationName": e["stationName"],
                         "stationId": e["stationId"]}
                        for e in seeded[:10]]
            raise
        loc_l = (res.get("match") or {}).get("locL") or []
        _learn_names(loc_l)
        for loc in loc_l:
            if not isinstance(loc, dict):
                continue
            # Austrian rail stations only: foreign stations and
            # POIs pollute LocMatch; pure U-Bahn/tram stops have
            # no rail product class (pCls & 63 == 0), and "(U)"
            # entries are U-Bahn entrances of a rail station.
            if loc.get("type") != "S":
                continue
            if loc.get("countryCodeL") != ["at"]:
                continue
            p_cls = loc.get("pCls")
            if isinstance(p_cls, int) and (p_cls & 63) == 0:
                continue
            name = str(loc.get("name") or "")
            if re.search(r"\(U\d*\)\s*$", name):
                continue
            if not loc.get("extId") or not name:
                continue
            add(loc["extId"], name, p_cls if isinstance(p_cls, int) else 0,
                bool(loc.get("meta")),
                str(loc["extId"]) in _SEED_BY_ID)
        ranked = sorted(candidates.values(), key=lambda e: e["_sort"])
        # Dedupe identical display names (meta + real variants of
        # one station), keeping the best-ranked id.
        seen: set[str] = set()
        out = []
        for entry in ranked:
            key = _fold(entry["stationName"])
            if key in seen:
                continue
            seen.add(key)
            out.append({"stationName": entry["stationName"],
                        "stationId": entry["stationId"]})
            if len(out) >= 10:
                break
        return out

    def resolve_ext_id(self, name: str) -> tuple[str, str] | None:
        """Station name -> (extId, display name) for journey
        endpoints, RETAINING foreign rail stations (unlike
        search_stations, which is Austrian-only): LocMatch
        "Venezia Santa Lucia" -> ("8300094", ...). Seeds answer
        first (LocMatch buries Wien Hbf). Cached via _loc_match.
        None when nothing rail-like matches the name."""
        query = (name or "").strip()
        if not query:
            return None
        for seed in SEED_STATIONS:
            names = [seed["stationName"], *seed["aliases"]]
            if any(_fold(n) == _fold(query) for n in names):
                return seed["stationId"], seed["stationName"]
        res = self._loc_match(query)
        loc_l = (res.get("match") or {}).get("locL") or []
        _learn_names(loc_l)
        candidates = []
        for loc in loc_l:
            if not isinstance(loc, dict):
                continue
            if loc.get("type") != "S" or not loc.get("extId"):
                continue
            p_cls = loc.get("pCls")
            if isinstance(p_cls, int) and (p_cls & 63) == 0:
                continue  # pure U-Bahn/tram stop, not rail
            loc_name = str(loc.get("name") or "")
            if not loc_name or re.search(r"\(U\d*\)\s*$", loc_name):
                continue
            rank = _search_rank(loc_name, query)
            if rank is None:
                continue
            candidates.append((
                (rank, 1 if loc.get("meta") else 0,
                 -(p_cls if isinstance(p_cls, int) else 0),
                 len(loc_name)),
                str(loc["extId"]), _clean_name(loc_name)))
        if not candidates:
            return None
        candidates.sort(key=lambda c: c[0])
        return candidates[0][1], candidates[0][2]

    # -- boards ---------------------------------------------------

    def _parse_board(self, res: dict, station_id: str,
                     kind: str) -> tuple[str, list[tuple]]:
        """Raw StationBoard res -> (station_name, entries), where
        each entry is (scheduled_dt, service_dict, jid, number)."""
        common = res.get("common") or {}
        loc_l = common.get("locL") or []
        prod_l = common.get("prodL") or []
        op_l = common.get("opL") or []
        _learn_names(loc_l)
        loc_by_id = {str(l["extId"]): l for l in loc_l
                     if isinstance(l, dict) and l.get("extId")}
        station_name = (
            _SEED_BY_ID.get(station_id, {}).get("stationName")
            or _clean_name((loc_by_id.get(station_id) or {}).get("name")
                           or "")
            or _known_names.get(station_id)
            or station_id)
        prefix = "a" if kind == "arrival" else "d"
        other_prefix = "d" if kind == "arrival" else "a"
        entries: list[tuple] = []
        for jny in res.get("jnyL") or []:
            if not isinstance(jny, dict):
                continue
            stop = jny.get("stbStop") or {}
            base_date = (_parse_yyyymmdd(jny.get("trainStartDate"))
                         or _parse_yyyymmdd(jny.get("date")))
            scheduled = _parse_hafas_time(
                stop.get(f"{prefix}TimeS"), base_date, self.tz)
            if scheduled is None:
                scheduled = _parse_hafas_time(
                    stop.get(f"{other_prefix}TimeS"), base_date, self.tz)
            if scheduled is None:
                continue
            realtime = _parse_hafas_time(
                stop.get(f"{prefix}TimeR"), base_date, self.tz)
            delay = (round((realtime - scheduled).total_seconds() / 60)
                     if realtime is not None else None)
            cancelled = bool(jny.get("isCncl")
                             or stop.get(f"{prefix}Cncl"))
            prod = _lookup(prod_l, jny.get("prodX"))
            operator = (_lookup(op_l, prod.get("oprX")).get("name")
                        or "ÖBB-Personenverkehr AG")
            fields = _jid_fields(jny.get("jid") or "")
            number = _prod_number(prod)
            # Service id: AT:{number}:{yyyymmdd}:{origin}:{depHHMM}
            origin_id = fields.get("1S") or station_id
            dep_hhmm = _jid_hhmm(fields.get("1T")) or scheduled.strftime("%H%M")
            date_str = (str(jny.get("trainStartDate") or "")
                        or str(jny.get("date") or "")
                        or scheduled.strftime("%Y%m%d"))
            service_id = f"AT:{number}:{date_str}:{origin_id}:{dep_hhmm}"
            dir_txt = _clean_name(jny.get("dirTxt") or "")
            if kind == "departure":
                other_name = dir_txt
                other_crs = fields.get("LS") or ""
            else:
                # dirTxt is the DESTINATION on arrivals boards;
                # origin is the jid 1S# station.
                other_crs = fields.get("1S") or ""
                origin_loc = loc_by_id.get(other_crs) or {}
                other_name = (
                    _clean_name(origin_loc.get("name") or "")
                    or _known_names.get(other_crs)
                    or dir_txt)
            svc = {
                "country": "at",
                "service_id": service_id,
                "uid": _uid(prod),
                "operator": operator,
                "scheduled": _hhmm(scheduled),
                "scheduled_date": scheduled.date().isoformat(),
                "scheduled_ts": int(scheduled.timestamp()),
                "expected": _expected(scheduled, delay, cancelled),
                "platform": (_platform(stop, prefix)
                             or _platform(stop, other_prefix)),
                "status": _status(delay, cancelled),
                "delay_minutes": delay,
                "cancelled": cancelled,
                "cancel_reason": ("Cancelled by operator"
                                  if cancelled else ""),
                "delay_reason": "",
            }
            if kind == "departure":
                svc["destination"] = other_name
                svc["destination_crs"] = other_crs
            else:
                svc["origin"] = other_name
                svc["origin_crs"] = other_crs
            entries.append((scheduled, svc, jny.get("jid") or "",
                            number))
        entries.sort(key=lambda e: e[0])
        return station_name, entries

    def _board_entries(self, ext_id: str, kind: str, when: datetime,
                       max_jny: int) -> tuple[str, list[tuple]]:
        res = self._station_board_raw(ext_id, kind, when, max_jny)
        return self._parse_board(res, ext_id, kind)

    def _board_dict(self, station_id: str, station_name: str,
                    kind: str, services: list,
                    filter_to: str | None) -> dict:
        return {
            "source": self.source,
            "country": self.country,
            "station": f"AT:{station_id}",
            "station_id": station_id,
            "station_name": station_name,
            "generated_at": datetime.now(self.tz).isoformat(
                timespec="seconds"),
            "kind": kind,
            "filter_to": filter_to,
            "services": services,
            "note": self.note,
        }

    @staticmethod
    def _normalise_station(station: str) -> str:
        ext_id = str(station or "").strip()
        if ext_id.upper().startswith("AT:"):
            ext_id = ext_id[3:]
        return ext_id

    def _anchor(self, when: datetime | None) -> datetime:
        if when is None:
            return datetime.now(self.tz)
        if when.tzinfo is None:
            return when.replace(tzinfo=self.tz)
        return when.astimezone(self.tz)

    def board_at(self, ext_id: str, when: datetime | None = None,
                 kind: str = "departure", rows: int = 20) -> dict:
        """Board of upcoming services from ``when`` (no recent
        side). Raw-ish helper for parent stitching/anchoring."""
        ext_id = self._normalise_station(ext_id)
        anchor = self._anchor(when)
        rows = max(1, min(50, int(rows)))
        station_name, entries = self._board_entries(
            ext_id, kind, anchor, min(60, rows + 10))
        services = [svc for sched, svc, _jid, _num in entries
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

        One StationBoard query slightly before the anchor usually
        covers both sides (maxJny = rows+recent+10, cap 60). At a
        busy station that window can end before ``rows`` upcoming
        are covered, and at a quiet station the recent side can
        start before the query — so a top-up query at the anchor
        (upcoming short) or two hours back (recent short) is
        merged in only when the first query demonstrably fell
        short. All queries are cached/coalesced for 60s.
        """
        ext_id = self._normalise_station(station)
        anchor = self._anchor(when)
        rows = max(1, min(50, int(rows)))
        cap = 5 if recent_cap is None else max(0, min(60,
                                                      int(recent_cap)))
        offset = 0 if cap == 0 else min(60, 10 + cap * 3)
        max_jny = min(60, rows + cap + 10)
        station_name, entries = self._board_entries(
            ext_id, kind, anchor - timedelta(minutes=offset), max_jny)

        def merge(extra: list[tuple]) -> None:
            seen = {(jid or svc["service_id"]) for _s, svc, jid, _n
                    in entries}
            for entry in extra:
                key = entry[2] or entry[1]["service_id"]
                if key not in seen:
                    entries.append(entry)
                    seen.add(key)
            entries.sort(key=lambda e: e[0])

        def counts() -> tuple[int, int]:
            window_start = anchor - timedelta(hours=2)
            recent = sum(1 for sched, *_ in entries
                         if window_start <= sched < anchor)
            upcoming = sum(1 for sched, *_ in entries
                           if sched >= anchor)
            return recent, upcoming

        _recent, upcoming = counts()
        if upcoming < rows and offset:
            _name, extra = self._board_entries(
                ext_id, kind, anchor, min(60, rows + 10))
            merge(extra)
        recent, _upcoming = counts()
        if cap and recent < cap and offset < 120:
            # Quiet station: recent trains may sit before the
            # first query's start. One look-back query, merged.
            _name, extra = self._board_entries(
                ext_id, kind, anchor - timedelta(hours=2), 60)
            merge(extra)

        window_start = anchor - timedelta(hours=2)
        recent_services: list[dict] = []
        upcoming_services: list[dict] = []
        for sched, svc, _jid, _num in entries:
            if sched < window_start:
                continue
            if to:
                other_crs = (svc.get("destination_crs")
                             or svc.get("origin_crs") or "")
                other_name = (svc.get("destination")
                              or svc.get("origin") or "")
                if other_crs != to and to.lower() not in \
                        other_name.lower():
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

    def _parse_journey(self, res: dict,
                       service_id: str | None = None) -> dict:
        common = res.get("common") or {}
        loc_l = common.get("locL") or []
        prod_l = common.get("prodL") or []
        op_l = common.get("opL") or []
        _learn_names(loc_l)
        journey = res.get("journey") or {}
        base_date = (_parse_yyyymmdd(journey.get("trainStartDate"))
                     or _parse_yyyymmdd(journey.get("date")))
        now = datetime.now(self.tz)
        points = []
        stops = sorted(journey.get("stopL") or [],
                       key=lambda s: s.get("idx", 0)
                       if isinstance(s, dict) else 0)
        for stop in stops:
            if not isinstance(stop, dict):
                continue
            loc = _lookup(loc_l, stop.get("locX"))
            # Scheduled/expected pair: departure if present, else
            # arrival (origin has no arrival, terminus no dep).
            if stop.get("dTimeS"):
                sched_raw, real_raw = stop.get("dTimeS"), stop.get("dTimeR")
            else:
                sched_raw, real_raw = stop.get("aTimeS"), stop.get("aTimeR")
            scheduled = _parse_hafas_time(sched_raw, base_date, self.tz)
            if scheduled is None:
                continue
            realtime = _parse_hafas_time(real_raw, base_date, self.tz)
            delay = (round((realtime - scheduled).total_seconds() / 60)
                     if realtime is not None else None)
            expected_dt = realtime or scheduled
            cancelled = bool(stop.get("aCncl") or stop.get("dCncl"))
            arr_dt = (_parse_hafas_time(stop.get("aTimeR"), base_date,
                                        self.tz)
                      or _parse_hafas_time(stop.get("aTimeS"), base_date,
                                           self.tz))
            dep_dt = (_parse_hafas_time(stop.get("dTimeR"), base_date,
                                        self.tz)
                      or _parse_hafas_time(stop.get("dTimeS"), base_date,
                                           self.tz))
            lat, lon = _coords(loc)
            points.append({
                "name": _clean_name(loc.get("name") or ""),
                "crs": str(loc.get("extId") or ""),
                "scheduled": _hhmm(scheduled),
                "expected": _expected(scheduled, delay, cancelled),
                "actual": "",
                "platform": (_platform(stop, "d")
                             or _platform(stop, "a")),
                "cancelled": cancelled,
                "scheduled_ts": int(scheduled.timestamp()),
                "expected_ts": int(expected_dt.timestamp()),
                "delay_minutes": delay,
                "arrived": bool(arr_dt and arr_dt <= now),
                "departed": bool(dep_dt and dep_dt <= now),
                "lat": lat,
                "lon": lon,
                "border": bool(stop.get("border")),
                "country": (loc.get("countryCodeL") or [None])[0],
            })
        if not points:
            raise RuntimeError(
                f"{self.label} returned no calling points for this train")
        prod = _lookup(prod_l, journey.get("prodX"))
        if not prod and stops:
            prod = (_lookup(prod_l, stops[0].get("dProdX"))
                    or _lookup(prod_l, stops[0].get("aProdX")))
        operator = (_lookup(op_l, prod.get("oprX")).get("name")
                    or "ÖBB-Personenverkehr AG")
        if service_id is None:
            fields = _jid_fields(journey.get("jid") or "")
            number = _prod_number(prod)
            date_str = (str(journey.get("trainStartDate") or "")
                        or str(journey.get("date") or ""))
            origin_id = fields.get("1S") or points[0]["crs"]
            dep_hhmm = _jid_hhmm(fields.get("1T")) \
                or points[0]["scheduled"].replace(":", "")
            service_id = f"AT:{number}:{date_str}:{origin_id}:{dep_hhmm}"
        first, last = points[0], points[-1]
        result = {
            "source": self.source,
            "country": self.country,
            "service_id": service_id,
            "uid": _uid(prod),
            "operator": operator,
            "scheduled": first["scheduled"],
            "expected": first["expected"],
            "platform": first["platform"],
            "cancelled": bool(journey.get("isCncl"))
                         or all(p["cancelled"] for p in points),
            "origin": first["name"],
            "destination": last["name"],
            "calling_points": points,
            "note": self.note,
        }
        pos = journey.get("pos") or {}
        try:
            result["live_position"] = {
                "lat": float(pos["y"]) / 1e6,
                "lon": float(pos["x"]) / 1e6,
            }
        except (KeyError, TypeError, ValueError):
            pass
        return result

    def _details_for_jid(self, jid: str,
                         service_id: str | None = None) -> dict:
        return self._parse_journey(self._journey_raw(jid), service_id)

    @staticmethod
    def _number_matches(entry_number: str, wanted: str) -> bool:
        def norm(value: str) -> str:
            digits = re.sub(r"\D", "", str(value or ""))
            return digits.lstrip("0") or digits
        return bool(wanted) and norm(entry_number) == norm(wanted)

    def get_service_details(self, service_id: str,
                            when: datetime | None = None) -> dict:
        """Resolve AT:{number}:{yyyymmdd}:{originExtId}:{depHHMM}:
        board the origin 10 minutes before departure on that
        date, match number (+ dep time), JourneyDetails.
        ``when`` is accepted for a uniform provider signature and
        ignored — the id is already dated. Cached 60s."""
        sid = str(service_id or "").strip()
        return _cache.get_or_fetch(
            ("at-details", sid), DETAILS_CACHE_TTL_SECONDS,
            lambda: self._resolve_service_details(sid))

    def _resolve_service_details(self, service_id: str) -> dict:
        parts = service_id.split(":")
        if len(parts) != 5 or parts[0].upper() != "AT":
            raise RuntimeError(
                f"Unrecognised Austrian service id: {service_id}")
        _at, number, date_str, origin_id, dep_hhmm = parts
        day = _parse_yyyymmdd(date_str)
        dep = _jid_hhmm(dep_hhmm)
        if day is None or dep is None or not number.isdigit():
            raise RuntimeError(
                f"Unrecognised Austrian service id: {service_id}")
        dep_dt = datetime(day.year, day.month, day.day,
                          int(dep[:2]), int(dep[2:]), tzinfo=self.tz)
        _name, entries = self._board_entries(
            origin_id, "departure", dep_dt - timedelta(minutes=10), 60)
        candidates = [e for e in entries
                      if self._number_matches(e[3], number)]
        exact = [e for e in candidates
                 if e[0].strftime("%H%M") == dep]
        chosen = exact[0] if exact else (
            candidates[0] if len(candidates) == 1 else None)
        if chosen is None or not chosen[2]:
            raise RuntimeError(
                f"{self.label} could not resolve train {number} "
                f"from {origin_id} at {dep[:2]}:{dep[2:]} "
                f"on {date_str}")
        return self._details_for_jid(chosen[2], service_id)

    # -- journey planner ------------------------------------------

    def _trip_search_raw(self, from_id: str, to_id: str,
                         anchor: datetime,
                         from_name: str | None,
                         to_name: str | None) -> dict:
        """Raw TripSearch res, cached/coalesced 60s on a
        minute-bucketed anchor. Verified live 6 Dec 2026
        (Wien Hbf -> Salzburg Hbf, Venezia Santa Lucia ->
        Wien Hbf incl. NJ 40236 direct). Exactly these fields:
        unknown fields are fatal PARSE errors in mgate.
        Endpoints may be foreign extIds; no Austrian-only
        filtering here."""
        bucket = anchor.astimezone(self.tz).replace(second=0,
                                                    microsecond=0)

        def lid(ext_id: str, name: str | None) -> str:
            label = (name or _known_names.get(ext_id) or ext_id)
            return f"A=1@O={_clean_name(label)}@L={ext_id}@"

        req = {
            "depLocL": [{"lid": lid(from_id, from_name),
                         "type": "S"}],
            "arrLocL": [{"lid": lid(to_id, to_name), "type": "S"}],
            "outDate": bucket.strftime("%Y%m%d"),
            "outTime": bucket.strftime("%H%M%S"),
            "numF": 12,  # surplus: past departures are filtered before the 8 cap
            # 63 = rail product classes only, as on boards.
            "jnyFltrL": [{"type": "PROD", "mode": "INC",
                          "value": "63"}],
        }
        return _cache.get_or_fetch(
            ("at-plan", from_id, to_id,
             bucket.strftime("%Y%m%d%H%M")),
            PLAN_CACHE_TTL_SECONDS,
            lambda: self._mgate("TripSearch", req))

    def plan(self, from_id: str, to_id: str,
             when: datetime | None = None,
             from_name: str | None = None,
             to_name: str | None = None) -> list[dict]:
        """Journey planner: Scotty TripSearch -> normalised
        journeys (src.journey_model), direct first then by
        arrival, capped at 8. ``when`` may be naive (read as
        Europe/Vienna) or aware. Empty list when Scotty finds
        no connection; RuntimeError on upstream failure.

        Parsing notes (live payload): outConL[] connections,
        each with ``date`` (the base date for section times;
        8-digit DDHHMMSS carries a day offset from it, e.g.
        NJ 40236 arr "01075800" = next-day 07:58) and secL[]
        sections. JNY sections are rail legs; WALK/TRSF
        sections are skipped (changes = legs - 1 still matches
        the connection's ``chg``). Section dep/arr are stop
        dicts: dTimeS/dTimeR, aTimeS/aTimeR, platforms
        dPltfR/dPltfS + aPltfR/aPltfS (realtime wins, via
        _platform). Leg times are scheduled; delay_minutes is
        realtime-minus-scheduled at departure (arrival as
        fallback), None when no realtime is published.
        Foreign legs often publish no platform: dep_platform
        is then None with platform_note "platform shown at
        station" — never invented."""
        from_id = self._normalise_station(str(from_id or ""))
        to_id = self._normalise_station(str(to_id or ""))
        if not from_id or not to_id:
            raise RuntimeError(
                f"{self.label} journey search needs both stations")
        anchor = self._anchor(when)
        res = self._trip_search_raw(from_id, to_id, anchor,
                                    from_name, to_name)
        common = res.get("common") or {}
        loc_l = common.get("locL") or []
        prod_l = common.get("prodL") or []
        op_l = common.get("opL") or []
        _learn_names(loc_l)

        def station_of(stop: dict, fallback_id: str,
                       fallback_name: str | None) -> dict:
            loc = _lookup(loc_l, stop.get("locX"))
            ext_id = str(loc.get("extId") or fallback_id or "")
            name = (_clean_name(loc.get("name") or "")
                    or _known_names.get(ext_id)
                    or fallback_name or ext_id)
            codes = loc.get("countryCodeL") or []
            country = (str(codes[0]).lower() if codes else
                       _COUNTRY_BY_PREFIX.get(ext_id[:2], ""))
            return _station(name, ext_id, country)

        journeys: list[dict] = []
        seen: set[tuple] = set()
        for con in res.get("outConL") or []:
            if not isinstance(con, dict):
                continue
            base_date = (_parse_yyyymmdd(con.get("date"))
                         or anchor.date())
            legs: list[dict] = []
            broken = False
            for sec in con.get("secL") or []:
                if not isinstance(sec, dict):
                    continue
                jny = sec.get("jny")
                if sec.get("type") != "JNY" \
                        or not isinstance(jny, dict):
                    continue  # WALK / TRSF: not a rail leg
                stops = jny.get("stopL") or []
                dep_stop = sec.get("dep") or (
                    stops[0] if stops else {})
                arr_stop = sec.get("arr") or (
                    stops[-1] if stops else {})
                dep_dt = _parse_hafas_time(
                    dep_stop.get("dTimeS"), base_date, self.tz)
                arr_dt = _parse_hafas_time(
                    arr_stop.get("aTimeS"), base_date, self.tz)
                if dep_dt is None or arr_dt is None:
                    broken = True
                    break
                delay = None
                for sched_key, real_key, sched_dt in (
                        ("dTimeS", "dTimeR", dep_dt),
                        ("aTimeS", "aTimeR", arr_dt)):
                    real_dt = _parse_hafas_time(
                        (dep_stop if sched_key.startswith("d")
                         else arr_stop).get(real_key),
                        base_date, self.tz)
                    if real_dt is not None:
                        delay = round(
                            (real_dt - sched_dt).total_seconds()
                            / 60)
                        break
                cancelled = bool(
                    sec.get("isCncl") or jny.get("isCncl")
                    or dep_stop.get("dCncl")
                    or arr_stop.get("aCncl"))
                prod = _lookup(prod_l, jny.get("prodX"))
                if not prod:
                    prod = _lookup(prod_l, dep_stop.get("dProdX"))
                operator = _lookup(
                    op_l, prod.get("oprX")).get("name") or ""
                fields = _jid_fields(jny.get("jid") or "")
                number = _prod_number(prod)
                date_str = (str(jny.get("trainStartDate") or "")
                            or str(jny.get("date") or ""))
                origin_id = fields.get("1S") or ""
                dep_hhmm = _jid_hhmm(fields.get("1T"))
                service_id = None
                if number and origin_id and dep_hhmm \
                        and _parse_yyyymmdd(date_str) is not None:
                    service_id = (f"AT:{number}:{date_str}:"
                                  f"{origin_id}:{dep_hhmm}")
                dep_platform = _platform(dep_stop, "d") or None
                legs.append(_leg(
                    uid=_uid(prod),
                    operator=operator,
                    from_station=station_of(dep_stop, from_id,
                                            from_name),
                    to_station=station_of(arr_stop, to_id,
                                          to_name),
                    dep=dep_dt, arr=arr_dt,
                    dep_platform=dep_platform,
                    arr_platform=_platform(arr_stop, "a") or None,
                    platform_note=(None if dep_platform else
                                   "platform shown at station"),
                    delay_minutes=delay,
                    cancelled=cancelled,
                    service_id=service_id,
                    service_country="at"))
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

    def find_journey(self, number, date_yyyymmdd, station_extid,
                     approx_hhmm=None) -> dict | None:
        """Find a train by number at a station on a date, for
        cross-border stitching (e.g. RJ 84 at Brenner, NJ 40236
        at Venezia). Boards the station around ``approx_hhmm``
        ("HH:MM"/"HHMM", scheduled time there) or, without it,
        in 6-hour windows across the day; matches the train
        number and returns JourneyDetails in details shape, or
        None when no such train is on those boards. The date may
        be the train's start date or the board date at this
        station (after-midnight legs differ)."""
        wanted = re.sub(r"\D", "", str(number or ""))
        day = _parse_yyyymmdd(date_yyyymmdd)
        if not wanted or day is None:
            return None
        ext_id = self._normalise_station(str(station_extid))
        date_str = day.strftime("%Y%m%d")
        if approx_hhmm is not None:
            approx = _jid_hhmm(str(approx_hhmm).replace(":", ""))
            if approx is None:
                return None
            centre = datetime(day.year, day.month, day.day,
                              int(approx[:2]), int(approx[2:]),
                              tzinfo=self.tz)
            windows = [centre - timedelta(minutes=45), centre]
        else:
            windows = [datetime(day.year, day.month, day.day, hour,
                                tzinfo=self.tz)
                       for hour in (0, 6, 12, 18)]
        for window in windows:
            _name, entries = self._board_entries(
                ext_id, "departure", window, 60)
            for sched, svc, jid, entry_number in entries:
                if not self._number_matches(entry_number, wanted):
                    continue
                # Date guard: start date (in the service id) or
                # the scheduled date at this station.
                start_date = svc["service_id"].split(":")[2] \
                    if svc["service_id"].count(":") == 4 else ""
                if date_str not in (start_date,
                                    sched.strftime("%Y%m%d")):
                    continue
                if approx_hhmm is not None and abs(
                        (sched - centre).total_seconds()) > 3 * 3600:
                    continue
                if jid:
                    return self._details_for_jid(jid)
        return None
