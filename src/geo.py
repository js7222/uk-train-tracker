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
        "gatwick airport": (51.157, -0.161),  # was (51.153, -0.183) — the airport, not the station; fixed 12 Dec 2026
        "east croydon": (51.375, -0.093),  # was (51.075, ...) — a typo, 33km south of the real station; fixed 12 Dec 2026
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
        "luton airport parkway": (51.873, -0.396),  # was (51.874, -0.376), ~2km off; fixed 12 Dec 2026
        # Southern / Thameslink locals on James's routes
        # (Bognor/Portsmouth portions via Horsham, Thameslink
        # north via St Pancras): Nominatim railway-station
        # results, 12 Dec 2026 — previously unmapped, so the
        # tracked train showed "N stops not shown on the map".
        # Marston Vale line (Bedford -> Bletchley), 12 Dec 2026:
        # NOTHING on this line was seeded, so a Bedford->
        # Bletchley train's route had only Bedford mapped and
        # its triangle floated with no line at all (James's
        # Bedford screenshot, 18:43). Nominatim railway
        # results; Bletchley/Bow Brickhill/Woburn Sands/
        # Ridgmont top hits are the station-forecourt bus
        # stops, Bletchley refined to the station building.
        "aspley guise": (52.0212048, -0.6326933),
        "bedford st johns": (52.1293672, -0.4676347),
        "bletchley": (51.9951878, -0.7366431),
        "bow brickhill": (52.0047427, -0.6960452),
        "fenny stratford": (51.9999805, -0.7179834),
        "kempston hardwick": (52.0919553, -0.5039944),
        "lidlington": (52.0415839, -0.5589965),
        "millbrook": (52.0542365, -0.5323576),
        "ridgmont": (52.0264944, -0.5941575),
        "stewartby": (52.0690354, -0.5207575),
        "woburn sands": (52.0178529, -0.6529498),
        "amberley": (50.8964162, -0.5420304),
        # Sutton -> London Bridge corridor (Sydenham line) and
        # Sutton loop, 12 Dec 2026: Nominatim railway results.
        # Without these the Norwood Junction -> London Bridge leg
        # (no train calls in between) drew as a straight chord
        # across Sydenham, and Sutton/West Croydon/Wallington/
        # Waddon/Carshalton Beeches were unmapped (James's Sutton
        # screenshot, 20:31).
        "anerley": (51.4125768, -0.065494),
        "arundel": (50.8480121, -0.5462656),
        "ashwell & morden": (52.0306258, -0.1099212),
        "balcombe": (51.0555957, -0.137032),
        "baldock": (51.9928856, -0.1874969),
        "billingshurst": (51.0151815, -0.4503274),
        "bosham": (50.8427825, -0.8472623),
        "brockley": (51.4642287, -0.0376125),
        "burgess hill": (50.9536081, -0.1274304),
        "cambridge south": (52.1740325, 0.1312738),
        # Brighton main line intermediates (Nominatim railway
        # results, 20 Dec 2026): without Earlswood/Merstham/
        # Coulsdon South the Gatwick -> East Croydon corridor
        # chain detoured via the Caterham branch (Whyteleafe
        # South/Kenley), and without Selhurst/Thornton Heath
        # East Croydon -> Clapham Junction zigzagged via Waddon
        # (James 13:10, 20 Dec 2026).
        "coulsdon south": (51.3157631, -0.13799),
        "carshalton beeches": (51.3571959, -0.1693507),
        "christs hospital": (51.0508094, -0.3638616),
        "city thameslink": (51.515126, -0.103564),
        "cricklewood": (51.5586206, -0.2123304),
        "earlswood": (51.2274825, -0.170908),
        "elstree & borehamwood": (51.6531, -0.2802),
        "emsworth": (50.8516544, -0.9385075),
        "farringdon": (51.519964, -0.104555),
        "finsbury park": (51.5648345, -0.1064144),
        "fishbourne": (50.8391034, -0.8155144),
        "flitwick": (52.0037912, -0.4949825),
        "forest hill": (51.4392419, -0.0530903),
        "harlington": (51.9614072, -0.4953396),
        "harpenden": (51.8150249, -0.3533894),
        "hassocks": (50.9244227, -0.1453054),
        "hatfield": (51.7634718, -0.2154014),
        "hendon": (51.5802174, -0.2388805),
        "hilsea": (50.8283898, -1.058643),
        "hitchin": (51.9529764, -0.2654764),
        "honor oak park": (51.4504605, -0.0450199),
        "knebworth": (51.8668996, -0.1880670),
        "leagrave": (51.9075061, -0.4577614),
        "letchworth garden city": (51.9803536, -0.2289056),
        "merstham": (51.2638381, -0.1521106),
        "new cross gate": (51.4752983, -0.0404289),
        "norwood junction": (51.3971695, -0.0746988),
        "nutbourne": (50.8461502, -0.8839188),
        "penge east": (51.4191357, -0.054212),
        "penge west": (51.4175031, -0.060661),
        "potters bar": (51.6972865, -0.1920968),
        "preston park": (50.8460091, -0.1553443),
        "pulborough": (50.9575905, -0.5164713),
        "royston": (52.0531278, -0.0269459),
        "selhurst": (51.3922136, -0.0886537),
        "southbourne": (50.8481981, -0.9071791),
        "st albans city": (51.7506024, -0.3268051),
        "sutton (london)": (51.3596769, -0.1908861),
        "sydenham": (51.4264604, -0.0531484),
        "thornton heath": (51.3989438, -0.1005158),
        "waddon": (51.3673338, -0.1174351),
        "wallington": (51.3602348, -0.1505899),
        "warblington": (50.8530006, -0.9680413),
        "welwyn garden city": (51.8008507, -0.2038429),
        "west croydon": (51.378808, -0.1020387),
        "west hampstead thameslink": (51.5484242, -0.192322),
        "wimbledon": (51.4220252, -0.2052107),
        "wivelsfield": (50.9643606, -0.1207209),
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
        # Brenner corridor (RJ 84 Venezia->Muenchen, James
        # screenshot 17:31 6 Dec 2026): coords from the
        # committed Nominatim cache (data/station_coords.json)
        # so cross-border stops resolve locally, bilingual
        # spellings included.
        "vicenza": (45.5414812, 11.5407637),
        "rovereto": (45.890957, 11.033603),
        "trento": (46.072287, 11.118901),
        "bolzano": (46.4964289, 11.3588046),
        "bolzano bozen": (46.49638, 11.358787),
        "bressanone": (46.709892, 11.649768),
        "bressanone brixen": (46.709892, 11.649768),
        "fortezza": (46.788719, 11.610081),
        "fortezza franzensfeste": (46.788719, 11.610081),
        "brennero": (47.002338, 11.505428),
        "brennero brenner": (47.002338, 11.505428),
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
        # Roma east corridor (Roma->Pescara via
        # Tivoli/Avezzano/Sulmona) + Roma-Ancona NORTH via
        # Orte/Terni/Foligno (James screenshots
        # 17:37 6 Dec 2026: no stations east of Roma, Ancona/
        # Pescara dots disconnected, Roma-Latina chord).
        # Coords: Nominatim railway results 6 Dec 2026, as
        # cached in data/station_coords.json. Bagni di
        # Tivoli/Lunghezza/Salone/Settecamini/Fidene/Nuovo
        # Salario/Tor Vergata/Frascati have no Nominatim
        # railway result and stay honestly unmapped.
        "guidonia montecelio": (41.9779239, 12.721766),
        "tor sapienza": (41.9059007, 12.5879215),
        "roma prenestina": (41.8978602, 12.5460519),
        "serenissima": (41.8999933, 12.5578627),
        "grotte celoni": (41.8627739, 12.6461186),
        "ponte di nona": (41.9188064, 12.654363),
        "borghesiana": (41.8646918, 12.6672618),
        "finocchio": (41.8655206, 12.6876098),
        "val d ala": (41.9413762, 12.5174597),
        "nomentana": (41.932698, 12.523289),
        "torricola": (41.8092716, 12.5578278),
        "pomezia santa palomba": (41.7062765, 12.5734735),
        "aprilia": (41.592305, 12.6391885),
        "campoleone": (41.6423988, 12.6482818),
        "cisterna di latina": (41.5865167, 12.8275612),
        "latina": (41.5382079, 12.9463072),
        "maccarese fregene": (41.8790243, 12.2374316),
        "roma san pietro": (41.8960491, 12.4544522),
        "roma aurelia": (41.8830406, 12.3941869),
        "quattro venti": (41.8786721, 12.45859),
        "monte antenne": (41.9390621, 12.496373),
        "tor di quinto": (41.9503664, 12.4900375),
        "la storta": (42.0028528, 12.3806912),
        "olgiata": (42.0146059, 12.3636701),
        "cesano di roma": (42.0618915, 12.3265007),
        "anguillara": (42.0672163, 12.2933344),
        "bracciano": (42.1036634, 12.1729803),
        "manziana canale monterano": (42.1282407, 12.1349134),
        "oriolo": (42.1668437, 12.1384679),
        "vigna di valle": (42.0768844, 12.2107385),
        "capranica sutri": (42.2452194, 12.1571812),
        "zagarolo": (41.8218476, 12.826953),
        "colleferro segni paliano": (41.7401362, 13.0030024),
        "valmontone": (41.7743037, 12.9237341),
        "albano laziale": (41.7264619, 12.6579712),
        "marino laziale": (41.768981, 12.6559794),
        "castel gandolfo": (41.7468955, 12.6522763),
        "pavona": (41.7251279, 12.6100161),
        "santa maria delle mole": (41.7742755, 12.6062329),
        "acqua acetosa": (41.9315991, 12.4872444),
        "capannelle": (41.8307873, 12.5687872),
        "tuscolana": (41.8792595, 12.5236368),
        "piramide": (41.8748621, 12.4824769),
        "avezzano": (42.0395358, 13.4264593),
        "sulmona": (42.0609847, 13.9073245),
        "chieti": (42.3568761, 14.1381155),
        "pescara centrale": (42.4686227, 14.203958),
        "giulianova": (42.7516919, 13.9656672),
        "teramo": (42.6605377, 13.7158323),
        "l aquila": (42.3511866, 13.3850102),
        "rieti": (42.4059543, 12.8626316),
        "carsoli": (42.0956295, 13.0802505),
        "tagliacozzo": (42.0706403, 13.2556935),
        "celano ovindoli": (42.0770323, 13.5434188),
        "pratola peligna": (42.1023888, 13.8763912),
        "popoli vittorito": (42.1723837, 13.8261107),
        "bussi": (42.1941259, 13.8490483),
        "torre de passeri": (42.2440147, 13.9375206),
        "scafa san valentino": (42.267329, 13.9984589),
        "manoppello": (42.3058661, 14.061118),
        "pescara porta nuova": (42.4574413, 14.2123842),
        "francavilla al mare": (42.4212652, 14.2879487),
        "ortona": (42.3538252, 14.4076816),
        "san benedetto del tronto": (42.9543786, 13.8822242),
        "porto san giorgio fermo": (43.1795926, 13.7973957),
        "civitanova marche": (43.3091224, 13.7255719),
        "falconara marittima": (43.6304075, 13.3975281),
        "jesi": (43.5203995, 13.2518499),
        "fabriano": (43.3454862, 12.9053494),
        "foligno": (42.9542992, 12.7111425),
        "spoleto": (42.7480886, 12.7364118),
        "terni": (42.5705933, 12.6512537),
        "orte": (42.43758, 12.4089076),
        "poggio mirteto": (42.2421703, 12.6331005),
        "fara sabina": (42.1556138, 12.6483893),
        "monterotondo mentana": (42.0640937, 12.5958448),
        "settebagni": (42.0062734, 12.5201149),
        "tivoli": (41.9618813, 12.8050665),
        # Sourced station coords (Wikipedia station pages,
        # 6 Dec 2026): Gallipoli was unmapped so its Lecce
        # stub floated disconnected; Villa/Marittima are the
        # Messina ferry ports.
        "gallipoli": (40.0575, 17.98806),
        "villa san giovanni": (38.2166, 15.6344),
        "messina marittima": (38.18778, 15.56361),
        "messina centrale": (38.18489, 15.56136),
        "reggio calabria centrale": (38.10381, 15.63594),
        "ladispoli cerveteri": (41.951, 12.074),
        "ancona": (43.606, 13.497),
        # Sicily north/east coast + Calabria Tyrrhenian coast
        # (Nominatim railway results, 6 Dec 2026): without
        # these, Reggio spines chorded Messina->Palermo across
        # the Tyrrhenian and Reggio->Catania across the Ionian,
        # and Reggio->Roma detoured via Messina.
        "milazzo": (38.1978552, 15.2581173),
        "barcellona castroreale": (38.1540089, 15.1994604),
        "patti s piero patti": (38.1469838, 14.9753585),
        "sant agata di militello": (38.0736677, 14.640913),
        "cefalu": (38.0328026, 14.0195567),
        "termini imerese": (37.9798582, 13.7041153),
        "taormina giardini": (37.8453997, 15.2827301),
        # East Sicily coast between Messina and Taormina
        # (Nominatim railway, 6 Dec 2026): routed 1962 edge
        # Messina->Taormina chorded the Ionian without them.
        "scaletta zanclea": (38.0455908, 15.4629156),
        "ali terme": (38.0051941, 15.4235186),
        "letojanni": (37.8774550, 15.3032790),
        "giarre riposto": (37.7302567, 15.1936463),
        "acireale": (37.5957062, 15.1617566),
        "augusta": (37.2433481, 15.2185858),
        "gioia tauro": (38.4235132, 15.8975025),
        "rosarno": (38.488699, 15.9701018),
        "vibo valentia pizzo": (38.7146678, 16.1398896),
        "amantea": (39.1342924, 16.0684033),
        # Ionian coast Reggio->Catanzaro + Reggio suburban +
        # Tyrrhenian coast Villa->Lamezia (Nominatim railway
        # results, 6 Dec 2026): every stop on 5536/5639/
        # 21555 (Reggio<->Catanzaro Lido) and 21947/21955
        # (Melito<->Villa) was unmapped, so the station map
        # drew a dashed fan / straight inland chord instead
        # of the coastal line through Melito, Bova, Locri,
        # Soverato. Remaining suburban halts (Pellaro,
        # Aeroporto, OMECA, Lido, Pentimele, Archi, Scilla,
        # Zambrone) have no Nominatim railway result and
        # stay honestly unmapped; the client interpolates
        # them between mapped neighbours.
        "melito di porto salvo": (37.916705, 15.7814603),
        "bova marina": (37.930254, 15.9239253),
        "brancaleone": (37.9654601, 16.1033188),
        "bianco": (38.0890649, 16.1532938),
        "bovalino": (38.1490806, 16.180564),
        "locri": (38.2331919, 16.264793),
        "siderno": (38.2707944, 16.3020084),
        "gioiosa jonica": (38.3000373, 16.3309736),
        "roccella jonica": (38.3220326, 16.4068881),
        "monasterace stilo": (38.4374793, 16.5743362),
        "soverato": (38.6842741, 16.549437),
        "reggio di calabria s gregorio": (38.0587304, 15.6509279),
        "reggio calabria san gregorio": (38.0587304, 15.6509279),
        "reggio di calabria gallico": (38.1652583, 15.6507409),
        "reggio di calabria catona": (38.185699, 15.6411968),
        "bagnara": (38.2827249, 15.8003178),
        "palmi": (38.3649618, 15.8444046),
        "mileto": (38.5770976, 16.0599638),
        "pizzo": (38.726357, 16.1506026),
        "vibo marina": (38.7137134, 16.1202384),
        "briatico": (38.7253877, 16.0253572),
        "parghelia": (38.6833153, 15.9250253),
        "tropea": (38.6722638, 15.894614),
        "ricadi capo vaticano": (38.6306607, 15.839866),
        "joppolo": (38.5803246, 15.8970675),
        "nicotera": (38.5493415, 15.9337481),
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
        "munchen ost": (48.127437, 11.604975),
        "muenchen ost": (48.127437, 11.604975),
        "muenchen hbf": (48.140, 11.559),
        "rosenheim": (47.8503485, 12.1195039),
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
    "at": {
        "innsbruck hbf": (47.263043, 11.401019),
        "jenbach": (47.3884246, 11.778271),
        "woergl hbf": (47.491513, 12.06062),
        "worgl hbf": (47.491513, 12.06062),
        "kufstein": (47.5829718, 12.165727),
        "wien hbf": (48.184986, 16.37795),
    },
}

# Seed coordinates keyed by station code (upper-cased as stored).
# UK CRS codes, Italian S-codes, German numeric stop ids.
SEED_BY_CODE: dict[str, tuple[float, float]] = {
    # UK
    "HRH": (51.0656, -0.3204), "CRW": (51.112, -0.187),
    "TBD": (51.117, -0.164), "GTW": (51.157, -0.161),
    "ECR": (51.375, -0.093), "VIC": (51.495, -0.144),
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
    "SSD": (51.885, 0.259), "LTN": (51.873, -0.396),
    # Marston Vale line (Bedford -> Bletchley), 12 Dec 2026.
    "APG": (52.0212048, -0.6326933),
    "BLY": (51.9951878, -0.7366431),
    "BSJ": (52.1293672, -0.4676347),
    "BWB": (52.0047427, -0.6960452),
    "FEN": (51.9999805, -0.7179834),
    "KMH": (52.0919553, -0.5039944),
    "LID": (52.0415839, -0.5589965),
    "MBK": (52.0542365, -0.5323576),
    "RID": (52.0264944, -0.5941575),
    "SWB": (52.0690354, -0.5207575),
    "WBS": (52.0178529, -0.6529498),
    # Southern / Thameslink locals, 12 Dec 2026 (see above).
    "AMY": (50.8964162, -0.5420304),
    "ARU": (50.8480121, -0.5462656),
    "AWM": (52.0306258, -0.1099212),
    "BAB": (51.0555957, -0.137032),
    "BDK": (51.9928856, -0.1874969),
    "BIG": (51.0151815, -0.4503274),
    "BOH": (50.8427825, -0.8472623),
    "BUG": (50.9536081, -0.1274304),
    "CHH": (51.0508094, -0.3638616),
    "CMS": (52.1740325, 0.1312738),
    "CRI": (51.5586206, -0.2123304),
    "CTK": (51.515126, -0.103564),
    "ELS": (51.6531, -0.2802),
    "EMS": (50.8516544, -0.9385075),
    "FLT": (52.0037912, -0.4949825),
    "FPK": (51.5648345, -0.1064144),
    "FSB": (50.8391034, -0.8155144),
    "HAT": (51.7634718, -0.2154014),
    "HEN": (51.5802174, -0.2388805),
    "HIT": (51.9529764, -0.2654764),
    "HLN": (51.9614072, -0.4953396),
    "HLS": (50.8283898, -1.058643),
    "HPD": (51.8150249, -0.3533894),
    "HSK": (50.9244227, -0.1453054),
    "KBW": (51.8668996, -0.1880670),
    "LEA": (51.9075061, -0.4577614),
    "LET": (51.9803536, -0.2289056),
    "NUT": (50.8461502, -0.8839188),
    "PBR": (51.6972865, -0.1920968),
    "PRP": (50.8460091, -0.1553443),
    "PUL": (50.9575905, -0.5164713),
    "RYS": (52.0531278, -0.0269459),
    "SAC": (51.7506024, -0.3268051),
    "SOB": (50.8481981, -0.9071791),
    "WBL": (50.8530006, -0.9680413),
    "WGC": (51.8008507, -0.2038429),
    "WHP": (51.5484242, -0.192322),
    "WVF": (50.9643606, -0.1207209),
    "ZFD": (51.519964, -0.104555),
    # Sutton -> London Bridge corridor (Sydenham line) and
    # Sutton loop, 12 Dec 2026 (see the name seeds above).
    "ANZ": (51.4125768, -0.065494),
    "BCY": (51.4642287, -0.0376125),
    "CSB": (51.3571959, -0.1693507),
    "FOH": (51.4392419, -0.0530903),
    "HPA": (51.4504605, -0.0450199),
    "NXG": (51.4752983, -0.0404289),
    "NWD": (51.3971695, -0.0746988),
    "PNE": (51.4191357, -0.054212),
    "PNW": (51.4175031, -0.060661),
    "SUO": (51.3596769, -0.1908861),
    "SYD": (51.4264604, -0.0531484),
    "WDO": (51.3673338, -0.1174351),
    "WLT": (51.3602348, -0.1505899),
    "WCY": (51.378808, -0.1020387),
    "WIM": (51.4220252, -0.2052107),
    # Italy
    "S01700": (45.486, 9.205), "S08409": (41.901, 12.501),
    # Messina strait (Reggio/Villa/Messina station map hang,
    # 6 Dec 2026: dots carried no code and board names are
    # abbreviated REGGIO CAL CLE / VILLA S.GIOVANNI, so hub
    # coords never resolved). Coords as seeded by name above /
    # station_coords cache.
    "S11781": (38.10381, 15.63594), "S11774": (38.2166, 15.6344),
    "S12301": (38.18489, 15.56136),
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
                    code: str | None = None,
                    network: bool = True) -> tuple[float, float] | None:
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
    if not norm or not network:
        # Local-only lookup (seed/cache): route builds use this
        # first so a long route never serialises through
        # Nominatim at 1 req/s (IC 1962 Reggio->Palermo timed
        # out at 25s geocoding Sicily stops, 6 Dec 2026).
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
    "bristol temple meads", "cardiff central", "newcastle", "york",
    # Belgium / Germany / Austria / Switzerland / France / Spain
    "brussels south", "brussels central", "brussels north",
    "antwerp central", "ghent sint pieters", "liege guillemins",
    "berlin hbf", "munchen hbf", "hamburg hbf",
    "frankfurt main hbf", "koln hbf", "stuttgart hbf",
    "dusseldorf hbf", "hannover hbf", "leipzig hbf",
    "wien hbf", "salzburg hbf", "innsbruck hbf", "graz hbf",
    "linz donau hbf", "zurich hb", "bern", "geneve", "basel sbb",
    "lausanne", "luzern", "lugano",
    "paris gare de lyon", "paris gare du nord", "paris nord",
    "paris montparnasse", "lyon part dieu", "marseille saint charles",
    "bordeaux saint jean", "lille europe", "lille flandres",
    "strasbourg", "toulouse matabiau", "nantes", "nice ville",
    "madrid atocha", "madrid chamartin", "barcelona sants",
    "valencia joaquin sorolla", "valencia nord", "sevilla santa justa",
    "zaragoza delicias", "malaga maria zambrano", "bilbao abando",
}
_TIER2_WORDS = ("centrale", "central", "hbf", "hauptbahnhof",
                "termini", "airport", "aeroporto", "centraal",
                "sint pieters", "guillemins", "porta nuova")


# Explicit importance (1 major .. 5 local) for the denser dot
# dataset added 6 Dec 2026 (James: only Ancona visible over
# central Italy). Coords for these came from Nominatim railway
# results into data/station_coords.json — never invented.
# Keyed "country:norm name".
_DOT_IMPORTANCE: dict[str, int] = {
    'at:amstetten': 2, 'at:attnang puchheim': 2, 'at:bad ischl': 2, 'at:bischofshofen': 2,
    'at:bludenz': 2, 'at:bregenz': 2, 'at:bruck an der mur': 2, 'at:dornbirn': 2,
    'at:feldkirch': 2, 'at:floridsdorf': 2, 'at:gmuend': 2, 'at:gmunden': 2,
    'at:goetzis': 2, 'at:hall in tirol': 2, 'at:hohenems': 2, 'at:hollabrunn': 2,
    'at:imst pitztal': 2, 'at:jenbach': 2, 'at:kitzbuehel': 2, 'at:korneuburg': 2,
    'at:krems an der donau': 2, 'at:kufstein': 2, 'at:landeck zams': 2, 'at:leoben hbf': 2,
    'at:liezen': 2, 'at:lustenau': 2, 'at:moedling': 2, 'at:muerzzuschlag': 2,
    'at:rankweil': 2, 'at:schladming': 2, 'at:schwaz': 2, 'at:selzthal': 2,
    'at:st anton am arlberg': 2, 'at:st poelten hbf': 2, 'at:steyr': 2, 'at:stockerau': 2,
    'at:voecklabruck': 2, 'at:wels hbf': 2, 'at:wien meidling': 2, 'at:wiener neustadt hbf': 2,
    'at:woergl hbf': 2, 'at:zell am see': 2, 'be:aalst': 2, 'be:arlon': 2,
    'be:ath': 2, 'be:blankenberge': 2, 'be:brugge': 2, 'be:charleroi central': 2,
    'be:ciney': 2, 'be:deinze': 2, 'be:denderleeuw': 2, 'be:dendermonde': 2,
    'be:dinant': 2, 'be:eupen': 2, 'be:gembloux': 2, 'be:genk': 2,
    'be:geraardsbergen': 2, 'be:halle': 2, 'be:hasselt': 2, 'be:herentals': 2,
    'be:ieper': 2, 'be:knokke': 2, 'be:kortrijk': 2, 'be:la louviere sud': 2,
    'be:leuven': 2, 'be:libramont': 2, 'be:lier': 2, 'be:mechelen': 2,
    'be:mons': 2, 'be:mouscron': 2, 'be:namur': 2, 'be:nivelles': 2,
    'be:oostende': 2, 'be:ottignies': 2, 'be:oudenaarde': 2, 'be:roeselare': 2,
    'be:sint niklaas': 2, 'be:tournai': 2, 'be:turnhout': 2, 'be:verviers central': 2,
    'be:waregem': 2, 'be:wavre': 2, 'be:zottegem': 2, 'ch:aarau': 2,
    'ch:airolo': 2, 'ch:altstetten': 2, 'ch:amriswil': 2, 'ch:appenzell': 2,
    'ch:arbon': 2, 'ch:arth goldau': 2, 'ch:baden': 2, 'ch:bellinzona': 2,
    'ch:biasca': 2, 'ch:biel bienne': 2, 'ch:brugg ag': 2, 'ch:brunnen': 2,
    'ch:buchs sg': 2, 'ch:burgdorf': 2, 'ch:chiasso': 2, 'ch:chur': 2,
    'ch:davos platz': 2, 'ch:dietikon': 2, 'ch:disentis muster': 2, 'ch:ebnat kappel': 2,
    'ch:effretikon': 2, 'ch:fluelen': 2, 'ch:frauenfeld': 2, 'ch:fribourg': 2,
    'ch:geneve aeroport': 2, 'ch:glarus': 2, 'ch:goeschenen': 2, 'ch:gossau sg': 2,
    'ch:heerbrugg': 2, 'ch:herisau': 2, 'ch:hinwil': 2, 'ch:ilanz': 2,
    'ch:klosters platz': 2, 'ch:kreuzlingen': 2, 'ch:lachen': 2, 'ch:landquart': 2,
    'ch:langenthal': 2, 'ch:lausanne': 2, 'ch:lichtensteig': 2, 'ch:locarno': 2,
    'ch:lugano': 2, 'ch:luzern': 2, 'ch:lyss': 2, 'ch:meilen': 2,
    'ch:mendrisio': 2, 'ch:montreux': 2, 'ch:morges': 2, 'ch:murten': 2,
    'ch:neuchatel': 2, 'ch:nyon': 2, 'ch:oerlikon': 2, 'ch:olten': 2,
    'ch:payerne': 2, 'ch:pfaeffikon sz': 2, 'ch:rapperswil': 2, 'ch:romanshorn': 2,
    'ch:rorschach': 2, 'ch:sargans': 2, 'ch:schaffhausen': 2, 'ch:schwanden': 2,
    'ch:schwyz': 2, 'ch:sierre': 2, 'ch:sion': 2, 'ch:solothurn': 2,
    'ch:st gallen': 2, 'ch:st moritz': 2, 'ch:thun': 2, 'ch:thusis': 2,
    'ch:uster': 2, 'ch:uznach': 2, 'ch:uzwil': 2, 'ch:vevey': 2,
    'ch:waedenswil': 2, 'ch:wallisellen': 2, 'ch:wattwil': 2, 'ch:weinfelden': 2,
    'ch:wetzikon': 2, 'ch:wil': 2, 'ch:winterthur': 2, 'ch:yverdon les bains': 2,
    'ch:ziegelbruecke': 2, 'ch:zug': 2, 'de:aachen hbf': 3, 'de:aalen hbf': 3,
    'de:amberg': 3, 'de:ansbach': 3, 'de:aschaffenburg hbf': 2, 'de:augsburg hbf': 2,
    'de:backnang': 3, 'de:bad kreuznach': 3, 'de:bad reichenhall': 3, 'de:baden baden': 2,
    'de:bamberg': 3, 'de:bayreuth hbf': 3, 'de:berchtesgaden hbf': 3, 'de:berlin ostbahnhof': 2,
    'de:berlin suedkreuz': 2, 'de:biberach riss': 3, 'de:bielefeld hbf': 2, 'de:bingen hbf': 3,
    'de:bochum hbf': 3, 'de:braunschweig hbf': 2, 'de:bremen hbf': 2, 'de:bruchsal': 3,
    'de:chemnitz hbf': 2, 'de:coburg': 3, 'de:cottbus hbf': 2, 'de:darmstadt hbf': 2,
    'de:donaueschingen': 3, 'de:donauwoerth': 3, 'de:dortmund hbf': 3, 'de:duisburg hbf': 3,
    'de:erfurt hbf': 2, 'de:erlangen': 3, 'de:essen hbf': 3, 'de:flensburg': 2,
    'de:frankfurt flughafen fernbahnhof': 3, 'de:freiburg hbf': 2, 'de:freising': 3, 'de:fuerth hbf': 3,
    'de:fulda': 3, 'de:garmisch partenkirchen': 3, 'de:gera hbf': 2, 'de:giessen': 3,
    'de:goerlitz': 2, 'de:goettingen': 2, 'de:hagen hbf': 3, 'de:halle saale hbf': 2,
    'de:hanau hbf': 3, 'de:heidelberg hbf': 2, 'de:heilbronn hbf': 3, 'de:hildesheim hbf': 2,
    'de:hof hbf': 3, 'de:homburg saar hbf': 3, 'de:ingolstadt hbf': 2, 'de:jena paradies': 2,
    'de:kaiserslautern hbf': 2, 'de:karlsruhe hbf': 2, 'de:kassel wilhelmshoehe': 2, 'de:kempten allgaeu hbf': 3,
    'de:kiel hbf': 2, 'de:koblenz hbf': 2, 'de:konstanz': 2, 'de:krefeld hbf': 3,
    'de:landau pfalz hbf': 3, 'de:landshut hbf': 3, 'de:lindau reutin': 3, 'de:loerrach hbf': 3,
    'de:ludwigshafen hbf': 2, 'de:luebeck hbf': 2, 'de:magdeburg hbf': 2, 'de:mainz hbf': 2,
    'de:mannheim hbf': 2, 'de:marburg': 3, 'de:memmingen': 3, 'de:moenchengladbach hbf': 3,
    'de:muenster hbf': 2, 'de:neunkirchen saar hbf': 3, 'de:neustadt weinstrasse hbf': 3, 'de:nuernberg hbf': 2,
    'de:offenbach ost': 3, 'de:offenburg': 2, 'de:oldenburg hbf': 2, 'de:osnabrueck hbf': 2,
    'de:paderborn hbf': 2, 'de:passau hbf': 2, 'de:pforzheim hbf': 2, 'de:plattling': 3,
    'de:potsdam hbf': 2, 'de:radolfzell': 3, 'de:ravensburg': 3, 'de:regensburg hbf': 2,
    'de:reutlingen hbf': 2, 'de:rosenheim': 3, 'de:rostock hbf': 2, 'de:saarbruecken hbf': 2,
    'de:schorndorf': 3, 'de:schwandorf': 3, 'de:schwerin hbf': 2, 'de:siegen hbf': 3,
    'de:sigmaringen': 3, 'de:singen hohentwiel': 3, 'de:speyer hbf': 3, 'de:straubing': 3,
    'de:titisee': 3, 'de:traunstein': 3, 'de:trier hbf': 2, 'de:tuebingen hbf': 2,
    'de:tuttlingen': 3, 'de:ueberlingen': 3, 'de:ulm hbf': 2, 'de:villingen schwarzwald': 3,
    'de:waldshut': 3, 'de:weiden oberpfalz': 3, 'de:weimar': 2, 'de:wiesbaden hbf': 2,
    'de:wolfsburg hbf': 2, 'de:worms hbf': 2, 'de:wuerzburg hbf': 2, 'de:wuppertal hbf': 3,
    'de:zwickau hbf': 2, 'es:a coruna': 2, 'es:albacete los llanos': 2, 'es:alcala de henares': 2,
    'es:alcantarilla': 3, 'es:alcazar de san juan': 3, 'es:algeciras': 3, 'es:alicante terminal': 2,
    'es:almansa': 3, 'es:almeria': 2, 'es:antequera santa ana': 3, 'es:aranjuez': 2,
    'es:avila': 2, 'es:badajoz': 2, 'es:barcelona franca': 2, 'es:bilbao abando': 2,
    'es:bobadilla': 3, 'es:burgos rosa manzano': 2, 'es:caceres': 2, 'es:cadiz': 2,
    'es:calatayud': 2, 'es:campo de criptana': 3, 'es:cartagena': 2, 'es:ciudad real': 2,
    'es:cordoba central': 2, 'es:cuenca fernando zobel': 2, 'es:el puerto de santa maria': 3, 'es:elche parque': 2,
    'es:elda petrer': 3, 'es:ferrol': 2, 'es:gijon': 2, 'es:girona': 2,
    'es:granada': 2, 'es:guadalajara': 2, 'es:guadix': 3, 'es:huelva': 2,
    'es:huesca': 2, 'es:jerez de la frontera': 3, 'es:jodar ubeda': 3, 'es:la roda': 3,
    'es:leon': 2, 'es:linares baeza': 3, 'es:lleida pirineus': 2, 'es:logrono': 2,
    'es:loja': 3, 'es:lugo': 2, 'es:madrid chamartin': 2, 'es:malaga maria zambrano': 2,
    'es:manzanares': 3, 'es:merida': 2, 'es:miranda de ebro': 2, 'es:murcia del carmen': 2,
    'es:novelda': 3, 'es:orihuela': 3, 'es:ourense': 2, 'es:oviedo': 2,
    'es:palencia': 2, 'es:pamplona': 2, 'es:plasencia': 2, 'es:pontevedra': 2,
    'es:puertollano': 2, 'es:reus': 2, 'es:ronda': 3, 'es:salamanca': 2,
    'es:san fernando bahia sur': 3, 'es:san roque la linea': 3, 'es:san sebastian': 2, 'es:santander': 2,
    'es:santiago de compostela': 2, 'es:segovia guiomar': 2, 'es:tarragona': 2, 'es:teruel': 2,
    'es:toledo': 2, 'es:tudela de navarra': 2, 'es:valdepenas': 3, 'es:valencia nord': 2,
    'es:valladolid campo grande': 2, 'es:vigo urzaiz': 2, 'es:villarrobledo': 3, 'es:villena': 3,
    'es:vitoria gasteiz': 2, 'es:zamora': 2, 'es:zaragoza delicias': 2, 'fr:abbeville': 3,
    'fr:agen': 2, 'fr:aix les bains le revard': 3, 'fr:albertville': 3, 'fr:albi ville': 2,
    'fr:amberieu en bugey': 3, 'fr:amiens': 2, 'fr:angers saint laud': 2, 'fr:angouleme': 2,
    'fr:annecy': 2, 'fr:antibes': 2, 'fr:arbois': 3, 'fr:arles': 2,
    'fr:arras': 2, 'fr:auray': 2, 'fr:auxonne': 3, 'fr:avignon centre': 2,
    'fr:avignon tgv': 2, 'fr:bar le duc': 3, 'fr:bayonne': 2, 'fr:beaune': 3,
    'fr:beauvais': 3, 'fr:belfort': 3, 'fr:bellegarde': 3, 'fr:bergerac': 2,
    'fr:besancon viotte': 2, 'fr:beziers': 2, 'fr:bordeaux saint jean': 2, 'fr:boulogne ville': 3,
    'fr:bourg en bresse': 2, 'fr:bourg saint maurice': 3, 'fr:bourgoin jallieu': 3, 'fr:brest': 2,
    'fr:briancon': 3, 'fr:brive la gaillarde': 2, 'fr:caen': 2, 'fr:calais frethun': 3,
    'fr:cannes': 2, 'fr:carcassonne': 2, 'fr:chalon sur saone': 3, 'fr:chalons en champagne': 3,
    'fr:chambery challes les eaux': 2, 'fr:champagnole': 3, 'fr:chateau thierry': 3, 'fr:cherbourg': 2,
    'fr:clermont ferrand': 2, 'fr:compiegne': 3, 'fr:dijon ville': 2, 'fr:dole ville': 3,
    'fr:embrun': 3, 'fr:epernay': 3, 'fr:epinal': 3, 'fr:frasne': 3,
    'fr:gap': 3, 'fr:grenoble': 2, 'fr:istres': 3, 'fr:la roche sur yon': 2,
    'fr:la rochelle': 2, 'fr:laon': 3, 'fr:le havre': 2, 'fr:le mans': 2,
    'fr:libourne': 2, 'fr:lille europe': 2, 'fr:lille flandres': 2, 'fr:limoges benedictins': 2,
    'fr:lons le saunier': 3, 'fr:lorient': 2, 'fr:luneville': 3, 'fr:lyon part dieu': 2,
    'fr:macon ville': 3, 'fr:manosque greoux les bains': 3, 'fr:marseille saint charles': 2, 'fr:martigues': 3,
    'fr:miramas': 3, 'fr:modane': 3, 'fr:montauban ville bourbon': 2, 'fr:montbeliard': 3,
    'fr:montelimar': 3, 'fr:montpellier saint roch': 2, 'fr:morez': 3, 'fr:morlaix': 2,
    'fr:mouchard': 3, 'fr:moutiers salins brides les bains': 3, 'fr:mulhouse ville': 2, 'fr:nancy ville': 2,
    'fr:nantes': 2, 'fr:narbonne': 2, 'fr:nevers': 2, 'fr:nice ville': 2,
    'fr:nimes': 2, 'fr:niort': 2, 'fr:orange': 3, 'fr:paris austerlitz': 2,
    'fr:paris est': 2, 'fr:paris gare du nord': 2, 'fr:paris montparnasse': 2, 'fr:paris saint lazare': 2,
    'fr:pau': 2, 'fr:perigueux': 2, 'fr:perpignan': 2, 'fr:pertuis': 3,
    'fr:poitiers': 2, 'fr:poligny': 3, 'fr:pontarlier': 3, 'fr:quimper': 2,
    'fr:redon': 2, 'fr:reims': 2, 'fr:remiremont': 3, 'fr:rennes': 2,
    'fr:rodez': 2, 'fr:romans bourg de peage': 3, 'fr:rouen rive droite': 2, 'fr:saint brieuc': 2,
    'fr:saint etienne chateaucreux': 2, 'fr:saint nazaire': 2, 'fr:saint quentin': 3, 'fr:saintes': 2,
    'fr:salon': 3, 'fr:soissons': 3, 'fr:strasbourg': 2, 'fr:toul': 3,
    'fr:toulon': 2, 'fr:toulouse matabiau': 2, 'fr:tours': 2, 'fr:valence tgv': 2,
    'fr:valence ville': 3, 'fr:vannes': 2, 'fr:verdun': 3, 'fr:vesoul': 3,
    'fr:villefranche sur saone': 3, 'fr:voiron': 3, 'it:agrigento centrale': 3, 'it:albinia': 4,
    'it:alessandria': 2, 'it:aosta': 3, 'it:arezzo': 2, 'it:asciano monte oliveto maggiore': 4,
    'it:ascoli piceno': 3, 'it:assisi': 3, 'it:asti': 3, 'it:attigliano bomarzo': 4,
    'it:avellino': 3, 'it:avezzano': 3, 'it:barletta': 3, 'it:bastia umbra': 4,
    'it:battipaglia': 3, 'it:benevento': 2, 'it:bergamo': 2, 'it:bolzano': 2,
    'it:brindisi': 3, 'it:buonconvento': 4, 'it:cagliari': 2, 'it:campiglia marittima': 4,
    'it:campobasso': 3, 'it:capalbio': 4, 'it:carpi': 3, 'it:caserta': 2,
    'it:castiglione del lago': 4, 'it:catanzaro lido': 3, 'it:cecina': 4, 'it:certaldo': 4,
    'it:cesena': 2, 'it:chieti': 3, 'it:chiusi chianciano terme': 3, 'it:ciampino': 3,
    'it:citta di castello': 4, 'it:civitavecchia': 3, 'it:como san giovanni': 2, 'it:cremona': 2,
    'it:crotone': 3, 'it:cuneo': 3, 'it:deruta': 4, 'it:domodossola': 3,
    'it:empoli': 3, 'it:fabriano': 3, 'it:faenza': 3, 'it:falconara marittima': 3,
    'it:fano': 3, 'it:ferrara': 2, 'it:ficulle': 4, 'it:firenze campo di marte': 3,
    'it:foligno': 3, 'it:follonica': 4, 'it:forli': 2, 'it:frosinone': 2,
    'it:giulianova': 3, 'it:gorizia centrale': 3, 'it:grosseto': 2, 'it:grotte santo stefano': 4,
    'it:imola': 3, 'it:imperia': 3, 'it:isernia': 3, 'it:jesi': 3,
    'it:l aquila': 3, 'it:la spezia centrale': 2, 'it:lamezia terme centrale': 2, 'it:latina': 2,
    'it:lecco': 3, 'it:livorno centrale': 2, 'it:lodi': 3, 'it:lucca': 2,
    'it:macerata': 3, 'it:magione': 4, 'it:mantova': 2, 'it:marsciano': 4,
    'it:massa centro': 3, 'it:messina centrale': 2, 'it:metaponto': 3,
    'it:milazzo': 3, 'it:barcellona castroreale': 3,
    'it:patti s piero patti': 3, 'it:sant agata di militello': 3,
    'it:cefalu': 3, 'it:termini imerese': 3,
    'it:taormina giardini': 3, 'it:giarre riposto': 3,
    'it:acireale': 3, 'it:augusta': 3, 'it:gioia tauro': 3,
    'it:rosarno': 3, 'it:vibo valentia pizzo': 3, 'it:amantea': 3,
    'it:tivoli': 2, 'it:guidonia montecelio': 3, 'it:avezzano': 2, 'it:sulmona': 2, 'it:pescara centrale': 2, 'it:chieti': 3, 'it:latina': 2, 'it:aprilia': 3, 'it:cisterna di latina': 3, 'it:zagarolo': 3, 'it:valmontone': 3, 'it:colleferro segni paliano': 3, 'it:albano laziale': 3, 'it:bracciano': 3, 'it:anguillara': 3, 'it:cesano di roma': 3, 'it:la storta': 3, 'it:monterotondo mentana': 3, 'it:fara sabina': 3, 'it:poggio mirteto': 3, 'it:orte': 3, 'it:terni': 2, 'it:spoleto': 3, 'it:foligno': 3, 'it:fabriano': 3, 'it:jesi': 3, 'it:falconara marittima': 3, 'it:civitanova marche': 3, 'it:san benedetto del tronto': 3, 'it:giulianova': 3, 'it:teramo': 3, 'it:l aquila': 3, 'it:rieti': 3, 'it:carsoli': 3, 'it:tagliacozzo': 3, 'it:tor sapienza': 4, 'it:ponte di nona': 4, 'it:grotte celoni': 4, 'it:borghesiana': 4, 'it:finocchio': 4, 'it:torricola': 4, 'it:pomezia santa palomba': 4, 'it:campoleone': 4, 'it:capannelle': 4, 'it:ciampino': 3,
 'it:milano cadorna': 3,
    'it:milano lambrate': 3, 'it:modena': 2, 'it:monopoli': 3, 'it:montalto di castro': 4,
    'it:montecatini terme': 3, 'it:montefiascone': 4, 'it:montepulciano': 4, 'it:monza': 3,
    'it:napoli campi flegrei': 3, 'it:narni amelia': 4, 'it:novara': 2, 'it:olbia': 2,
    'it:orbetello monte argentario': 4, 'it:oristano': 3, 'it:orte': 3, 'it:orvieto': 3,
    'it:ostuni': 3, 'it:paola': 3, 'it:parma': 2, 'it:passignano sul trasimeno': 4,
    'it:pavia': 2, 'it:perugia': 2, 'it:pesaro': 2, 'it:pescara centrale': 2,
    'it:piacenza': 2, 'it:pisa centrale': 2, 'it:pistoia': 2, 'it:poggibonsi san gimignano': 4,
    'it:ponte san giovanni': 4, 'it:pontedera casciana terme': 4, 'it:pordenone': 3, 'it:porto san giorgio fermo': 3,
    'it:potenza centrale': 2, 'it:prato centrale': 2, 'it:ravenna': 2, 'it:reggio calabria centrale': 2,
    'it:reggio emilia': 2, 'it:rieti': 3, 'it:rimini': 2, 'it:roma ostiense': 3,
    'it:roma trastevere': 3, 'it:rosignano': 4, 'it:rovereto': 3, 'it:rovigo': 3,
    'it:san benedetto del tronto': 3, 'it:san miniato fucecchio': 4, 'it:san severo': 3, 'it:santa marinella': 4,
    'it:sapri': 3, 'it:sassari': 2, 'it:savona': 2, 'it:senigallia': 3,
    'it:siena': 2, 'it:sinalunga': 4, 'it:siracusa': 2, 'it:spello': 4,
    'it:spoleto': 3, 'it:sulmona': 3, 'it:taranto': 3, 'it:tarquinia': 4,
    'it:termoli': 3, 'it:terni': 2, 'it:terontola cortona': 3, 'it:tivoli': 3,
    'it:todi ponte rio': 4, 'it:torino lingotto': 3, 'it:trani': 3, 'it:trapani': 3,
    'it:trento': 2, 'it:trevi': 4, 'it:treviglio': 3, 'it:treviso centrale': 2,
    'it:tuoro sul trasimeno': 4, 'it:udine': 2, 'it:umbertide': 4, 'it:varese': 2,
    'it:vasto san salvo': 3, 'it:velletri': 3, 'it:ventimiglia': 3, 'it:vercelli': 3,
    'it:viareggio': 2, 'it:vicenza': 2, 'it:viterbo': 2, 'it:viterbo porta fiorentina': 4,
    'it:viterbo porta romana': 4, 'uk:aberdeen': 2, 'uk:aberystwyth': 3, 'uk:andover': 3,
    'uk:ashford international': 3, 'uk:ayr': 2, 'uk:banbury': 3, 'uk:basingstoke': 2,
    'uk:bath spa': 3, 'uk:bodmin parkway': 3, 'uk:bridgend': 3, 'uk:bristol parkway': 3,
    'uk:bristol temple meads': 2, 'uk:canterbury west': 3, 'uk:cardiff central': 2, 'uk:carlisle': 2,
    'uk:carmarthen': 3, 'uk:chelmsford': 2, 'uk:cheltenham spa': 2, 'uk:chester': 2,
    'uk:chippenham': 3, 'uk:colchester': 2, 'uk:coventry': 2, 'uk:crewe': 2,
    'uk:darlington': 2, 'uk:didcot parkway': 3, 'uk:doncaster': 2, 'uk:dover priory': 3,
    'uk:dundee': 2, 'uk:durham': 2, 'uk:eastleigh': 3, 'uk:exeter central': 3,
    'uk:exeter st davids': 2, 'uk:fareham': 3, 'uk:folkestone central': 3, 'uk:gloucester': 2,
    'uk:harrogate': 2, 'uk:hastings': 3, 'uk:havant': 3, 'uk:hereford': 2,
    'uk:huddersfield': 2, 'uk:hull': 2, 'uk:inverness': 2, 'uk:ipswich': 2,
    'uk:kidderminster': 3, 'uk:lancaster': 2, 'uk:leamington spa': 3, 'uk:lincoln central': 2,
    'uk:liskeard': 3, 'uk:llandudno junction': 3, 'uk:luton': 2, 'uk:middlesbrough': 2,
    'uk:milton keynes central': 2, 'uk:motherwell': 2, 'uk:neath': 3, 'uk:newbury': 3,
    'uk:newcastle': 2, 'uk:newport': 3, 'uk:newton abbot': 3, 'uk:nottingham': 2,
    'uk:paisley gilmour street': 2, 'uk:penzance': 3, 'uk:perth': 2, 'uk:peterborough': 2,
    'uk:plymouth': 2, 'uk:portsmouth and southsea': 2, 'uk:preston': 2, 'uk:redditch': 3,
    'uk:rhyl': 3, 'uk:salisbury': 2, 'uk:sheffield': 2, 'uk:shrewsbury': 2,
    'uk:solihull': 3, 'uk:st albans city': 2, 'uk:st austell': 3, 'uk:stafford': 2,
    'uk:stevenage': 2, 'uk:stirling': 2, 'uk:stockport': 2, 'uk:stroud': 3,
    'uk:sunderland': 2, 'uk:swansea': 2, 'uk:swindon': 2, 'uk:telford central': 3,
    'uk:tiverton parkway': 3, 'uk:totnes': 3, 'uk:truro': 3, 'uk:wakefield westgate': 2,
    'uk:watford junction': 2, 'uk:westbury': 3, 'uk:weymouth': 2, 'uk:winchester': 2,
    'uk:wolverhampton': 2, 'uk:worcester foregate street': 2, 'uk:wrexham general': 3, 'uk:york': 2,
}

# Zoom-tier refinements for UK/EU major hubs & local branches
# (Gemini cleanup, Dec 2026 — verified against the repo seed
# tables; tier 1 = show zoomed out, tier 4 = local, zoom in).
_DOT_IMPORTANCE.update({
    'ch:lausanne': 1, 'ch:lugano': 1, 'ch:luzern': 1, 'es:bilbao abando': 1,
    'es:madrid chamartin': 1, 'es:malaga maria zambrano': 1,
    'es:valencia nord': 1, 'es:zaragoza delicias': 1,
    'fr:bordeaux saint jean': 1, 'fr:lille europe': 1,
    'fr:lyon part dieu': 1, 'fr:marseille saint charles': 1, 'fr:nantes': 1,
    'fr:nice ville': 1, 'fr:paris gare du nord': 1,
    'fr:paris montparnasse': 1, 'fr:strasbourg': 1,
    'fr:toulouse matabiau': 1, 'uk:aberystwyth': 4, 'uk:andover': 4,
    'uk:bodmin parkway': 4, 'uk:bridgend': 4, 'uk:bristol temple meads': 1,
    'uk:canterbury west': 4, 'uk:cardiff central': 1, 'uk:carmarthen': 4,
    'uk:chippenham': 4, 'uk:didcot parkway': 4, 'uk:eastleigh': 4,
    'uk:exeter central': 4, 'uk:fareham': 4, 'uk:folkestone central': 4,
    'uk:hastings': 4, 'uk:havant': 4, 'uk:kidderminster': 4,
    'uk:leamington spa': 4, 'uk:liskeard': 4, 'uk:llandudno junction': 4,
    'uk:neath': 4, 'uk:newbury': 4, 'uk:newcastle': 1, 'uk:newton abbot': 4,
    'uk:redditch': 4, 'uk:rhyl': 4, 'uk:solihull': 4, 'uk:st austell': 4,
    'uk:stroud': 4, 'uk:telford central': 4, 'uk:tiverton parkway': 4,
    'uk:totnes': 4, 'uk:truro': 4, 'uk:westbury': 4,
    'uk:wrexham general': 4, 'uk:york': 1,
})


# Verified board codes for major hubs (from darwin / europe /
# france / austria / spain / switzerland seed tables) so clicking
# or /api/network resolves immediately without an extra search.
_DOT_CODES: dict[str, str] = {
    "it:roma termini": "S08409",
    "it:milano centrale": "S01700", "it:napoli centrale": "S09218",
    "it:venezia s lucia": "S02593", "it:venezia santa lucia": "S02593",
    "it:venezia mestre": "S02589", "it:torino porta nuova": "S00243",
    "it:firenze smn": "S00343", "it:firenze santa maria novella": "S00343",
    "it:bologna centrale": "S00402", "it:verona porta nuova": "S00616",
    "it:genova piazza principe": "S00820", "it:bari centrale": "S01111",
    "it:trieste centrale": "S03317", "it:treviso centrale": "S02712",
    "it:ancona": "S07113", "it:reggio calabria centrale": "S11781",
    "de:berlin hbf": "8011160", "de:munchen hbf": "8000261",
    "de:hamburg hbf": "8002549", "de:frankfurt main hbf": "8000105",
    "de:koln hbf": "8000207", "de:stuttgart hbf": "8000096",
    "de:dusseldorf hbf": "8000086", "de:leipzig hbf": "8010205",
    "de:hannover hbf": "8000152",
    "at:wien hbf": "8103000", "at:salzburg hbf": "8100002",
    "at:innsbruck hbf": "8100108", "at:linz donau hbf": "8100013",
    "at:graz hbf": "8100173", "at:klagenfurt hbf": "8100085",
    "at:villach hbf": "8100147",
    "ch:zurich hb": "8503000", "ch:bern": "8507000",
    "ch:geneve": "8501008", "ch:basel sbb": "8500010",
    "ch:luzern": "8505000", "ch:lugano": "8505300",
    "ch:lausanne": "8501120", "ch:winterthur": "8506000",
    "ch:st gallen": "8506302",
    "fr:paris gare de lyon": "87686006", "fr:paris gare du nord": "87271007",
    "fr:paris montparnasse": "87391003", "fr:paris est": "87113001",
    "fr:paris saint lazare": "87384008", "fr:paris austerlitz": "87547000",
    "fr:lyon part dieu": "87723197", "fr:marseille saint charles": "87751008",
    "fr:bordeaux saint jean": "87581009", "fr:nantes": "87481002",
    "fr:lille flandres": "87286005", "fr:lille europe": "87223263",
    "fr:strasbourg": "87212027", "fr:nice ville": "87756056",
    "fr:toulouse matabiau": "87611004", "fr:montpellier saint roch": "87773002",
    "es:madrid puerta de atocha almudena grandes": "60000",
    "es:madrid atocha": "60000", "es:madrid chamartin": "17000",
    "es:barcelona sants": "71801", "es:valencia joaquin sorolla": "03216",
    "es:valencia nord": "65000", "es:sevilla santa justa": "51003",
    "es:malaga maria zambrano": "54413", "es:zaragoza delicias": "04040",
    "es:bilbao abando": "13200", "es:a coruna": "31412",
}


def _dot_tier(norm_name: str, has_code: bool) -> int:
    if norm_name in _MAJOR_STATIONS:
        return 1
    if has_code or any(w in norm_name for w in _TIER2_WORDS):
        return 2
    return 3


def _display_name(norm_name: str) -> str:
    if norm_name == "l aquila":
        return "L'Aquila"
    return " ".join("St" if w == "st"
                    else (w if len(w) <= 2 else w.capitalize())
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
        resolved_code = code or _DOT_CODES.get(f"{country}:{norm}") or ""
        key = (country, norm)
        existing = dots.get(key)
        if existing and (existing.get("code") or not resolved_code):
            return
        tier = _dot_tier(norm, bool(resolved_code))
        dots[key] = {
            "name": _display_name(norm), "country": country,
            "lat": round(float(lat), 5), "lon": round(float(lon), 5),
            "code": resolved_code,
            "tier": tier,
            "imp": _DOT_IMPORTANCE.get(
                f"{country}:{norm}",
                1 if tier == 1 else 3 if tier == 2 else 5),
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
            if f"{hit['country']}:{_norm(hit['name'])}" \
                    not in _DOT_IMPORTANCE:
                hit["imp"] = 1 if hit["tier"] == 1 else 3
    for cache_key, coords in _cache.items():
        if ":" not in cache_key or not coords or len(coords) != 2:
            continue
        country, norm = cache_key.split(":", 1)
        try:
            add(country, norm, float(coords[0]), float(coords[1]))
        except (TypeError, ValueError):
            continue
    # Dedupe same-place aliases (Pescara / Pescara Centrale at
    # identical coords): keep the most important, then coded.
    by_place: dict[tuple, dict] = {}
    for d in dots.values():
        place = (d["country"], round(d["lat"], 3), round(d["lon"], 3))
        cur = by_place.get(place)
        if cur is None or (d["imp"], 0 if d["code"] else 1) < \
                (cur["imp"], 0 if cur["code"] else 1):
            by_place[place] = d
    return sorted(by_place.values(),
                  key=lambda d: (d["imp"], d["country"], d["name"]))
