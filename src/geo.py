"""Station coordinates for the train-tracking map.

Lookup order for ``geocode_station``:
  1. seed table, by station code (UK CRS, Italian S-code, German
     numeric stop id) — exact, no network;
  2. seed table, by normalised station name;
  3. on-disk cache (``data/station_coords.json``);
  4. Nominatim (OpenStreetMap), throttled to 1 request/second,
     preferring results classed as railway stations.

Coordinates are never invented: if every source fails, the caller
gets ``None`` and the stop is dropped from the map polyline.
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
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CACHE_FILE = ROOT / "data" / "station_coords.json"
NOMINATIM_URL = "https://nominatim.openstreetmap.org/search"
UA = "uk-train-tracker/0.1 (contact js7222@gmail.com)"
_MIN_INTERVAL = 1.0  # Nominatim usage policy: max 1 request/second

COUNTRY_NAMES = {
    "uk": "United Kingdom",
    "it": "Italy",
    "be": "Belgium",
    "de": "Germany",
    "at": "Austria",
    "es": "Spain",
    "fr": "France",
    "ch": "Switzerland",
}

# Seed coordinates: (lat, lon). Keyed by normalised name per country.
SEED_BY_NAME: dict[str, dict[str, tuple[float, float]]] = {
    "uk": {
        "horsham": (51.0656, -0.3204),
        "crawley": (51.112, -0.187),
        "three bridges": (51.117, -0.164),
        "gatwick airport": (51.153, -0.183),
        "east croydon": (51.075, -0.099),
        "london victoria": (51.495, -0.144),
        "london bridge": (51.505, -0.086),
        "london waterloo": (51.503, -0.113),
        "london kings cross": (51.532, -0.123),
        "london euston": (51.528, -0.133),
        "london paddington": (51.516, -0.176),
        "clapham junction": (51.465, -0.170),
        "brighton": (50.829, -0.141),
        "reading": (51.459, -0.978),
        "oxford": (51.753, -1.270),
        "cambridge": (52.194, 0.138),
        "manchester piccadilly": (53.477, -2.230),
        "leeds": (53.795, -1.547),
        "edinburgh waverley": (55.951, -3.190),
        "glasgow central": (55.859, -4.258),
        "haywards heath": (51.006, -0.099),
        "redhill": (51.239, -0.171),
        "guildford": (51.236, -0.588),
        "bognor regis": (50.783, -0.673),
        "portsmouth harbour": (50.797, -1.108),
        "littlehampton": (50.810, -0.540),
        "london blackfriars": (51.512, -0.103),
        "london cannon street": (51.511, -0.090),
        "london charing cross": (51.507, -0.127),
        "london st pancras international": (51.532, -0.126),
        "london liverpool street": (51.518, -0.082),
        "birmingham new street": (52.478, -1.898),
        "hove": (50.829, -0.183),
        "lewes": (50.872, 0.007),
        "eastbourne": (50.769, 0.268),
        "worthing": (50.814, -0.372),
        "southampton central": (50.908, -1.413),
        "chichester": (50.837, -0.779),
        "dorking": (51.231, -0.329),
        "sevenoaks": (51.272, 0.189),
        "bedford": (52.135, -0.468),
        "woking": (51.318, -0.558),
        "stansted airport": (51.885, 0.259),
        "luton airport parkway": (51.874, -0.376),
    },
    "it": {
        "milano centrale": (45.486, 9.205),
        "roma termini": (41.901, 12.501),
        "torino porta nuova": (45.063, 7.679),
        "napoli centrale": (40.853, 14.272),
        "salerno": (40.676, 14.772),
        "firenze smn": (43.776, 11.248),
        "firenze santa maria novella": (43.776, 11.248),
        "bologna centrale": (44.506, 11.342),
        "venezia santa lucia": (45.441, 12.320),
        "venezia mestre": (45.482, 12.232),
        # Venezia–Udine line, coords from the committed cache
        # (data/station_coords.json, Nominatim results 5 Dec 2026) so
        # the route works even if the cache file is ever lost. The
        # "venezia s lucia" spelling is what ViaggiaTreno returns.
        "venezia s lucia": (45.4410753, 12.3210322),
        "mogliano veneto": (45.5619855, 12.2330058),
        "treviso centrale": (45.6600557, 12.2452188),
        "conegliano": (45.8846972, 12.2989957),
        "sacile": (45.9485796, 12.4983924),
        "pordenone": (45.9564911, 12.6542229),
        "casarsa": (45.9531654, 12.8404632),
        "codroipo": (45.9656561, 12.9767585),
        "udine": (46.0559274, 13.241926),
        "gorizia centrale": (45.9330366, 13.6068521),
        "bassano del grappa": (45.7666297, 11.7412694),
        "verona porta nuova": (45.429, 10.983),
        "genova piazza principe": (44.416, 8.921),
        "ancona": (43.606, 13.497),
        "bari centrale": (41.117, 16.871),
        "catania centrale": (37.507, 15.083),
        "palermo centrale": (38.110, 13.367),
        "padova": (45.418, 11.879),
        "trieste centrale": (45.658, 13.772),
        "brescia": (45.532, 10.213),
        "chiasso": (45.834, 9.025),
        "gallarate": (45.661, 8.791),
        # Nominatim returns nothing for "Malpensa Aeroporto Terminal 1/2
        # railway station", but does for "Malpensa Aeroporto T1/T2" —
        # these coords are from those Nominatim results (5 Dec 2026).
        "malpensa aeroporto terminal 1": (45.6272, 8.7113),
        "malpensa aeroporto t1": (45.6272, 8.7113),
        "malpensa aeroporto terminal 2": (45.6506, 8.7219),
        "malpensa aeroporto t2": (45.6506, 8.7219),
        "nettuno": (41.459, 12.660),
        "ladispoli cerveteri": (41.951, 12.074),
        "ancona": (43.606, 13.497),
    },
    "be": {
        "brussels south": (50.836, 4.336),
        "brussels midi": (50.836, 4.336),
        "brussel zuid": (50.836, 4.336),
        "brussels central": (50.846, 4.357),
        "brussels north": (50.860, 4.360),
        "brussel noord": (50.860, 4.360),
        "antwerp central": (51.217, 4.421),
        "antwerpen centraal": (51.217, 4.421),
        "ghent sint pieters": (51.036, 3.710),
        "gent sint pieters": (51.036, 3.710),
        "bruges": (51.197, 3.217),
        "brugge": (51.197, 3.217),
        "leuven": (50.882, 4.716),
        "liege guillemins": (50.624, 5.566),
        "charleroi central": (50.405, 4.439),
        "charleroi sud": (50.405, 4.439),
        "mons": (50.456, 3.955),
        "namur": (50.466, 4.862),
        "ostend": (51.230, 2.911),
        "oostende": (51.230, 2.911),
        "dendermonde": (51.029, 4.101),
        "mechelen": (51.028, 4.481),
        "aalst": (50.937, 4.041),
        "kortrijk": (50.824, 3.264),
        "hasselt": (50.931, 5.339),
        "genk": (50.966, 5.500),
    },
    "de": {
        "berlin hbf": (52.525, 13.369),
        "berlin hauptbahnhof": (52.525, 13.369),
        "munchen hbf": (48.140, 11.559),
        "münchen hbf": (48.140, 11.559),
        "hamburg hbf": (53.553, 10.006),
        "frankfurt main hbf": (50.107, 8.663),
        "frankfurt am main hbf": (50.107, 8.663),
        "koln hbf": (50.943, 6.958),
        "köln hbf": (50.943, 6.958),
        "stuttgart hbf": (48.784, 9.181),
        "dusseldorf hbf": (51.220, 6.793),
        "düsseldorf hbf": (51.220, 6.793),
        "leipzig hbf": (51.345, 12.382),
        "dresden hbf": (51.040, 13.732),
        "hannover hbf": (52.377, 9.741),
    },
}

# Seed coordinates keyed by station code (upper-cased as stored).
# UK CRS codes, Italian S-codes, German numeric stop ids.
SEED_BY_CODE: dict[str, tuple[float, float]] = {
    # UK
    "HRH": (51.0656, -0.3204), "CRW": (51.112, -0.187),
    "TBD": (51.117, -0.164), "GTW": (51.153, -0.183),
    "ECR": (51.075, -0.099), "VIC": (51.495, -0.144),
    "LBG": (51.505, -0.086), "WAT": (51.503, -0.113),
    "KGX": (51.532, -0.123), "EUS": (51.528, -0.133),
    "PAD": (51.516, -0.176), "CLJ": (51.465, -0.170),
    "BTN": (50.829, -0.141), "RDG": (51.459, -0.978),
    "OXF": (51.753, -1.270), "CBG": (52.194, 0.138),
    "MAN": (53.477, -2.230), "LDS": (53.795, -1.547),
    "EDB": (55.951, -3.190), "GLC": (55.859, -4.258),
    "HHE": (51.006, -0.099), "RDH": (51.239, -0.171),
    "GLD": (51.236, -0.588), "BOG": (50.783, -0.673),
    "PMH": (50.797, -1.108), "LIT": (50.810, -0.540),
    "BFR": (51.512, -0.103), "CST": (51.511, -0.090),
    "CHX": (51.507, -0.127), "STP": (51.532, -0.126),
    "LST": (51.518, -0.082), "BHM": (52.478, -1.898),
    "HOV": (50.829, -0.183), "LWS": (50.872, 0.007),
    "EBN": (50.769, 0.268), "WRH": (50.814, -0.372),
    "SOU": (50.908, -1.413), "CCH": (50.837, -0.779),
    "DRK": (51.231, -0.329), "SEV": (51.272, 0.189),
    "BDM": (52.135, -0.468), "WOK": (51.318, -0.558),
    "SSD": (51.885, 0.259), "LTN": (51.874, -0.376),
    # Italy
    "S01700": (45.486, 9.205), "S08409": (41.901, 12.501),
    # Germany
    "8011160": (52.525, 13.369), "8000261": (48.140, 11.559),
    "8002549": (53.553, 10.006), "8000105": (50.107, 8.663),
    "8000207": (50.943, 6.958), "8000096": (48.784, 9.181),
    "8000086": (51.220, 6.793), "8010205": (51.345, 12.382),
    "8010085": (51.040, 13.732), "8000152": (52.377, 9.741),
}

_lock = threading.Lock()
_last_nominatim = 0.0
_cache: dict[str, list] = {}


def _load_cache() -> None:
    global _cache
    try:
        if CACHE_FILE.exists():
            data = json.loads(CACHE_FILE.read_text())
            if isinstance(data, dict):
                _cache = {str(k): v for k, v in data.items()}
    except Exception:  # noqa: BLE001 — cache is best-effort
        _cache = {}


def _save_cache() -> None:
    try:
        CACHE_FILE.parent.mkdir(parents=True, exist_ok=True)
        CACHE_FILE.write_text(json.dumps(_cache, indent=2, sort_keys=True))
    except Exception:  # noqa: BLE001 — cache is best-effort
        pass


_load_cache()


def _norm(name: str) -> str:
    """Lowercase, strip accents/punctuation, collapse spaces."""
    text = unicodedata.normalize("NFKD", name or "")
    text = "".join(c for c in text if not unicodedata.combining(c))
    text = text.lower()
    text = re.sub(r"[^a-z0-9]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


# Normalised seed lookup built once (handles accented keys above).
_NORM_SEED: dict[str, dict[str, tuple[float, float]]] = {
    country: {_norm(name): coords for name, coords in table.items()}
    for country, table in SEED_BY_NAME.items()
}


def _nominatim(name: str, country_code: str) -> tuple[float, float] | None:
    global _last_nominatim
    country = COUNTRY_NAMES.get(country_code, "")
    query = f"{name} railway station, {country}" if country else f"{name} railway station"
    params = urllib.parse.urlencode(
        {"q": query, "format": "json", "limit": 5, "addressdetails": 0})
    url = f"{NOMINATIM_URL}?{params}"
    with _lock:
        wait = _MIN_INTERVAL - (time.monotonic() - _last_nominatim)
        if wait > 0:
            time.sleep(wait)
        _last_nominatim = time.monotonic()
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            results = json.loads(resp.read().decode())
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, json.JSONDecodeError):
        return None
    if not isinstance(results, list):
        return None
    for item in results:
        if not isinstance(item, dict):
            continue
        try:
            lat, lon = float(item["lat"]), float(item["lon"])
        except (KeyError, TypeError, ValueError):
            continue
        if item.get("class") == "railway" or item.get("type") == "station":
            return (lat, lon)
    if results:
        try:
            return (float(results[0]["lat"]), float(results[0]["lon"]))
        except (KeyError, TypeError, ValueError):
            return None
    return None


def geocode_station(name: str, country_code: str,
                    code: str | None = None) -> tuple[float, float] | None:
    """Return (lat, lon) for a station, or None if it cannot be placed.

    Lookup order: seed by code, seed by normalised name, disk cache,
    Nominatim. Successful Nominatim lookups are cached on disk.
    """
    country = (country_code or "").strip().lower()
    if code:
        hit = SEED_BY_CODE.get(str(code).strip().upper())
        if hit:
            return hit
    norm = _norm(name)
    if norm:
        hit = _NORM_SEED.get(country, {}).get(norm)
        if hit:
            return hit
        # A name seeded under another country is still the same place
        # (e.g. "Chiasso" is Italian in the seed but queried as "it").
        for table in _NORM_SEED.values():
            hit = table.get(norm)
            if hit:
                return hit
    cache_key = f"{country}:{norm}" if norm else f"{country}:{code}"
    cached = _cache.get(cache_key)
    if cached and len(cached) == 2:
        try:
            return (float(cached[0]), float(cached[1]))
        except (TypeError, ValueError):
            pass
    if not norm:
        return None
    found = _nominatim(name, country)
    if found:
        _cache[cache_key] = [found[0], found[1]]
        _save_cache()
    return found


# ------------------------------------------------------- station dots
# "Other stations" dots on the map (James, 6 Dec 2026, 9420
# Venezia->Reggio: "add other stations in as dots, just the
# important ones by level of traffic; as you zoom in/out the
# level of importance changes; Ancona may not be connected but I
# should be allowed to press it"). Dataset = seed table + on-disk
# geocode cache (coords never invented; every entry came from a
# seed or a Nominatim result). Importance tier 1 = major
# capital/terminus/interchange, 2 = centrale/Hbf/airport/code-
# seeded, 3 = the rest. The client filters by zoom tier +
# viewport and caps the count; clicking resolves the board code
# via station search when the dot has no code.
_MAJOR_STATIONS = {
    # Italy
    "roma termini", "milano centrale", "napoli centrale",
    "bologna centrale", "firenze santa maria novella",
    "firenze smn", "venezia s lucia", "venezia santa lucia",
    "torino porta nuova", "genova piazza principe", "bari centrale",
    "ancona", "verona porta nuova", "padova", "trieste centrale",
    "palermo centrale", "catania centrale", "salerno", "brescia",
    "venezia mestre", "roma tiburtina", "milano porta garibaldi",
    "pescara centrale", "reggio calabria centrale", "lecce",
    "taranto", "foggia", "parma", "modena", "piacenza", "udine",
    "treviso centrale", "vicenza", "trento", "bolzano",
    # UK
    "london victoria", "london bridge", "london waterloo",
    "london kings cross", "london euston", "london paddington",
    "london liverpool street", "london st pancras international",
    "clapham junction", "birmingham new street",
    "manchester piccadilly", "leeds", "edinburgh waverley",
    "glasgow central", "brighton", "gatwick airport", "reading",
    # Belgium / Germany / Austria / Switzerland / France / Spain
    "brussels south", "brussels central", "brussels north",
    "antwerp central", "ghent sint pieters", "liege guillemins",
    "berlin hbf", "munchen hbf", "hamburg hbf",
    "frankfurt main hbf", "koln hbf", "stuttgart hbf",
    "wien hbf", "salzburg hbf", "innsbruck hbf", "graz hbf",
    "linz donau hbf", "zurich hb", "bern", "geneve", "basel sbb",
    "paris gare de lyon", "paris nord", "lyon part dieu",
    "marseille saint charles", "madrid atocha", "barcelona sants",
    "valencia joaquin sorolla", "sevilla santa justa",
}
_TIER2_WORDS = ("centrale", "central", "hbf", "hauptbahnhof",
                "termini", "airport", "aeroporto", "centraal",
                "sint pieters", "guillemins", "porta nuova")


def _dot_tier(norm_name: str, has_code: bool) -> int:
    if norm_name in _MAJOR_STATIONS:
        return 1
    if has_code or any(w in norm_name for w in _TIER2_WORDS):
        return 2
    return 3


def _display_name(norm_name: str) -> str:
    return " ".join(w if len(w) <= 2 else w.capitalize()
                    for w in norm_name.split())


def station_dots() -> list[dict]:
    """All seeded/cached stations as map dots, importance-tiered.

    Deduped by (country, normalised name), preferring entries
    with a board code. Sorted tier-then-name so the client can
    cap by viewport without re-ranking.
    """
    dots: dict[tuple[str, str], dict] = {}

    def add(country: str, norm: str, lat: float, lon: float,
            code: str | None = None) -> None:
        if not norm or lat is None or lon is None:
            return
        key = (country, norm)
        existing = dots.get(key)
        if existing and (existing.get("code") or not code):
            return
        dots[key] = {
            "name": _display_name(norm), "country": country,
            "lat": round(float(lat), 5), "lon": round(float(lon), 5),
            "code": code or "",
            "tier": _dot_tier(norm, bool(code)),
        }

    for country, table in _NORM_SEED.items():
        for norm, (lat, lon) in table.items():
            add(country, norm, lat, lon)
    # Code seeds: attach code to a same-coords dot where possible.
    by_coords = {(d["lat"], d["lon"]): d for d in dots.values()}
    for code, (lat, lon) in SEED_BY_CODE.items():
        hit = by_coords.get((round(lat, 5), round(lon, 5)))
        if hit is not None and not hit.get("code"):
            hit["code"] = code
            hit["tier"] = _dot_tier(_norm(hit["name"]), True)
    for cache_key, coords in _cache.items():
        if ":" not in cache_key or not coords or len(coords) != 2:
            continue
        country, norm = cache_key.split(":", 1)
        try:
            add(country, norm, float(coords[0]), float(coords[1]))
        except (TypeError, ValueError):
            continue
    return sorted(dots.values(),
                  key=lambda d: (d["tier"], d["country"], d["name"]))
