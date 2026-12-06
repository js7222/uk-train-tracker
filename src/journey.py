"""Journey planner orchestration: route a from/to query to the
provider that can answer it, behind one cache.

Routing (verified live 6 Dec 2026):
  same country        -> that country's provider plan()
  UK <-> UK           -> darwin.plan_journey (live filterCrs when
                         the Darwin key lands, labelled DEMO until)
  either end AT / DE, or IT corridor cross-border
                      -> ÖBB Scotty TripSearch (native changes,
                         incl. Nightjet Venezia -> Wien direct)
  FR <-> IT/ES/BE/CH  -> SNCF GTFS direct (static carries the
                         full foreign legs)
  IT <-> CH           -> opendata.ch connections
  BE <-> neighbours   -> iRail connections
  ES <-> FR           -> SNCF (above); ES other cross-border has
                         no keyless source: honest empty + note
  UK <-> elsewhere    -> no keyless source (Eurostar not in any
                         feed we have): honest empty + note

Endpoint ids arrive in each country's native scheme (IT S-code,
BE name, AT/CH/DE extId, ES Renfe code, FR UIC, UK CRS). For a
foreign provider the id is translated to UIC form where the
scheme allows (IT S01700 -> 8301700, ES 60000 -> 7160000,
BE name stays a name for iRail, Scotty resolves by name when
the translation is not confident).
"""
from __future__ import annotations

import re
from datetime import datetime
from zoneinfo import ZoneInfo

from src import darwin, europe
from src.cache import TTLCache
from src.journey_model import filter_departures, sort_journeys

JOURNEY_CACHE_TTL_SECONDS = 60.0
_cache = TTLCache(max_entries=200)

TIMEZONES = {"uk": "Europe/London", "it": "Europe/Rome",
             "be": "Europe/Brussels", "de": "Europe/Berlin",
             "at": "Europe/Vienna", "es": "Europe/Madrid",
             "fr": "Europe/Paris", "ch": "Europe/Zurich"}

COUNTRY_NAMES = {"uk": "UK", "it": "Italy", "be": "Belgium",
                 "de": "Germany", "at": "Austria", "es": "Spain",
                 "fr": "France", "ch": "Switzerland"}


def _corridor_note(from_country: str, to_country: str,
                   reason: str = "") -> str:
    """Corridor-specific unsupported message. Other cross-border
    corridors DO work, so a blanket "cross-border journeys
    aren't supported yet" is wrong; name the actual pair."""
    note = (f"No journey data for "
            f"{COUNTRY_NAMES.get(from_country, from_country.upper())} "
            f"↔ {COUNTRY_NAMES.get(to_country, to_country.upper())} yet")
    return f"{note} — {reason}" if reason else f"{note}."

# Italian stations Scotty is known to carry under a UIC extId
# that is NOT the S-code transform (verified in route stitching:
# Venezia S.lucia S02593 -> 8300094, Mestre S02589 -> 8300093).
_IT_SCOTTY_EXTID = {"S02593": "8300094", "S02589": "8300093"}


def _uic(country: str, station_id: str) -> str | None:
    """Native id -> 8-digit UIC, or None when not confident."""
    sid = str(station_id or "").strip()
    if country == "it":
        m = re.fullmatch(r"S(\d{5})", sid.upper())
        return f"83{m.group(1)}" if m else None
    if country == "es":
        if re.fullmatch(r"\d{5}", sid):
            return f"71{sid}"
        if re.fullmatch(r"71\d{6}", sid):
            return sid
        return None
    if country in ("at", "ch", "de", "fr"):
        return sid if re.fullmatch(r"\d{7,8}", sid) else None
    if country == "be":
        m = re.fullmatch(r"BE\.NMBS\.00(\d{7})", sid)
        return m.group(1) if m else None
    return None


def _anchor(when: datetime | None, country: str) -> datetime:
    tz = ZoneInfo(TIMEZONES.get(country, "Europe/London"))
    if when is None:
        return datetime.now(tz)
    if when.tzinfo is None:
        return when.replace(tzinfo=tz)
    return when.astimezone(tz)


def _scotty_endpoint(country: str, station_id: str,
                     name: str | None) -> str:
    """extId for Scotty TripSearch for an endpoint of any country."""
    if country == "at":
        return str(station_id)
    if country == "it" and str(station_id).upper() in _IT_SCOTTY_EXTID:
        return _IT_SCOTTY_EXTID[str(station_id).upper()]
    uic = _uic(country, station_id)
    if uic and country in ("de", "ch", "fr"):
        return uic
    # Resolve by name through LocMatch (retains foreign stations):
    # the S-code transform is not Scotty's extId for Italian
    # stations generally, and Belgian ids are names here.
    provider = europe.get_provider("at")
    resolver = getattr(provider, "resolve_ext_id", None)
    if resolver is not None and name:
        resolved = resolver(name)
        if resolved:
            return str(resolved[0] if isinstance(resolved, (tuple, list))
                       else resolved)
    if uic:
        return uic
    raise RuntimeError(
        f"Cannot resolve {name or station_id} for ÖBB journey search")


def _plan_uncached(from_country, from_id, to_country, to_id,
                   when, from_name, to_name) -> dict:
    anchor = _anchor(when, from_country)
    note = None
    source = None
    demo = False
    journeys: list[dict] = []

    if from_country == to_country == "uk":
        journeys = darwin.plan_journey(
            from_id, to_id, when=anchor,
            from_name=from_name, to_name=to_name)
        demo = any(j.get("demo") for j in journeys) \
            or not darwin.darwin_configured()
        source = "darwin" if darwin.darwin_configured() else "demo"
        if demo:
            note = ("DEMO — UK trains are demo data, not live. "
                    "Direct and one-change examples.")
    elif from_country == "uk" or to_country == "uk":
        source = "none"
        note = _corridor_note(
            from_country, to_country,
            "no keyless Eurostar feed")
    elif from_country == to_country:
        provider = europe.get_provider(from_country)
        plan = getattr(provider, "plan", None)
        if plan is None:
            # Germany: boards only, no journey source wired yet.
            source = "none"
            note = _corridor_note(from_country, to_country)
        else:
            journeys = plan(from_id, to_id, anchor,
                            from_name=from_name,
                            to_name=to_name)
            source = provider.source
    elif "at" in (from_country, to_country) \
            or "de" in (from_country, to_country) \
            or {from_country, to_country} == {"it", "at"}:
        provider = europe.get_provider("at")
        journeys = provider.plan(
            _scotty_endpoint(from_country, from_id, from_name),
            _scotty_endpoint(to_country, to_id, to_name),
            anchor, from_name=from_name, to_name=to_name)
        source = provider.source
        note = ("ÖBB Scotty cross-border journey. Platforms "
                "outside Austria may only be shown at the station.")
    elif {from_country, to_country} == {"it", "ch"}:
        provider = europe.get_provider("ch")
        journeys = provider.plan(
            _uic(from_country, from_id) or from_id,
            _uic(to_country, to_id) or to_id,
            anchor, from_name=from_name, to_name=to_name)
        source = provider.source
    elif "fr" in (from_country, to_country):
        provider = europe.get_provider("fr")
        journeys = provider.plan(
            _uic(from_country, from_id) or from_id,
            _uic(to_country, to_id) or to_id,
            anchor, from_name=from_name, to_name=to_name)
        source = provider.source
        note = "Direct trains from SNCF timetable (SNCF only)."
    elif "be" in (from_country, to_country):
        provider = europe.get_provider("be")
        journeys = provider.plan(
            from_name or from_id, to_name or to_id, anchor,
            from_name=from_name, to_name=to_name)
        source = provider.source
    elif {from_country, to_country} == {"it", "es"} \
            or "es" in (from_country, to_country):
        source = "none"
        note = _corridor_note(
            from_country, to_country,
            "no keyless source for Spain beyond France")
    else:
        # IT <-> BE and similar long shots: Scotty's timetable
        # covers much of central Europe; try it before giving up.
        provider = europe.get_provider("at")
        journeys = provider.plan(
            _scotty_endpoint(from_country, from_id, from_name),
            _scotty_endpoint(to_country, to_id, to_name),
            anchor, from_name=from_name, to_name=to_name)
        source = provider.source
        note = ("ÖBB Scotty cross-border journey. Platforms "
                "outside Austria may only be shown at the station.")

    # Final guard for every provider: nothing departing before
    # the requested moment (minus the just-departing grace) is
    # an upcoming journey, whatever slice/query produced it.
    journeys = sort_journeys(
        filter_departures(journeys, int(anchor.timestamp())))[:8]
    if journeys and not note:
        note = journeys[0].get("note")
        # Provider source boilerplate (AT/CH) is not a journey caveat;
        # keep only short notes like "Direct trains".
        if note and len(note) > 90 and "DEMO" not in note:
            note = None
    return {
        "from": {"name": from_name or from_id, "id": from_id,
                 "country": from_country},
        "to": {"name": to_name or to_id, "id": to_id,
               "country": to_country},
        "when": anchor.isoformat(timespec="seconds"),
        "journeys": journeys,
        "source": source,
        "note": note,
        "demo": demo,
    }


def plan(from_country: str, from_id: str, to_country: str,
         to_id: str, when: datetime | None = None,
         from_name: str | None = None,
         to_name: str | None = None) -> dict:
    """Cached/coalesced journey search (60s, minute-bucketed)."""
    from_country = (from_country or "").strip().lower()
    to_country = (to_country or "").strip().lower()
    for country in (from_country, to_country):
        if country not in TIMEZONES:
            raise ValueError(f"Unknown country: {country!r}")
    anchor = _anchor(when, from_country)
    bucket = anchor.replace(second=0, microsecond=0)
    key = ("journey", from_country, str(from_id), to_country,
           str(to_id), bucket.strftime("%Y%m%d%H%M"))
    return _cache.get_or_fetch(
        key, JOURNEY_CACHE_TTL_SECONDS,
        lambda: _plan_uncached(from_country, from_id, to_country,
                                to_id, bucket, from_name, to_name))
