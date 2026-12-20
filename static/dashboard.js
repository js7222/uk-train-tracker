let currentKind = 'departure';
if (new URLSearchParams(location.search).get('debug') === '1') {
  const _dp = document.getElementById('debugPanel');
  if (_dp) _dp.style.display = 'block';
}
let refreshTimer = null;
// The view encoded in the URL hash when this page loaded. Captured
// BEFORE anything writes the hash (loadBoard/updateHash run at
// startup), so a deep link is never clobbered before restore reads it.
const initialHashString = location.hash || '';
// updateHash() is a no-op until restoreFromHash() has run — nothing
// may overwrite the incoming hash before it is parsed.
let hashReady = false;
// Last hash this app itself wrote (or is currently applying). The
// hashchange handler ignores it, so normalising an incoming link
// can never feed back into another apply. replaceState does not
// fire hashchange, but the guard also covers browsers/jsdom paths
// where a same-document hash assignment is observed.
let lastHashWritten = initialHashString;
let applyingHash = false;
// UK data source from /api/status: 'demo', 'darwin', or null until
// known. The banner is shown only for UK demo data on screen.
let ukDataSource = null;
// Loading feedback (end-user report, 6 Dec 2026: "I need a clear
// message, in the box, to say it is looking for data"). Plain
// words inside the box itself, from the instant of search or
// selection until data lands — never a blank box, never only a
// spinner. The helpers below own the shared indicators:
//   #wakeNote      first fetch slow (Render cold start)
//   #trackUpdating refresh over data already on screen
//   #diagramStatus graph/train diagram still being drawn
//   #trackHint     one-line guidance under the search box
let serverAwake = false;  // any api() call has succeeded
let wakeTimer = null;
function noteServerAwake() {
  serverAwake = true;
  if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = null; }
  const el = document.getElementById('wakeNote');
  if (el) el.style.display = 'none';
}
let updatingCount = 0;
let routeRefreshFailures = 0;
function setUpdating(delta) {
  updatingCount = Math.max(0, updatingCount + delta);
  const el = document.getElementById('trackUpdating');
  if (el) el.style.display = updatingCount > 0 ? 'block' : 'none';
}
function setDiagramStatus(text) {
  const el = document.getElementById('diagramStatus');
  if (!el) return;
  el.textContent = text || '';
  el.style.display = text ? 'block' : 'none';
}
function dismissTrackHint() {
  const el = document.getElementById('trackHint');
  if (el) el.style.display = 'none';
  try { localStorage.setItem('ttHintDismissed', '1'); } catch (e) {}
}
function maybeShowTrackHint() {
  let dismissed = false;
  try { dismissed = localStorage.getItem('ttHintDismissed') === '1'; }
  catch (e) {}
  const el = document.getElementById('trackHint');
  if (el) el.style.display = dismissed ? 'none' : 'flex';
}
// First successful selection retires the hint for good.
function noteSuccessfulSelection() { dismissTrackHint(); }

const debugApiLog = [];
function noteDebugApi(path, ms, ok, detail) {
  debugApiLog.push({path: path, ms: Math.round(ms), ok: ok,
    detail: detail || '', at: new Date().toLocaleTimeString()});
  if (debugApiLog.length > 50) debugApiLog.shift();
  renderDebugPanel();
}
function renderDebugPanel() {
  const el = document.getElementById('debugPanel');
  if (!el || el.style.display === 'none') return;
  el.innerHTML = '<strong>Debug</strong> · '
    + '<a href="/api/debug" target="_blank" rel="noopener">'
    + '/api/debug (server log)</a><br>'
    + debugApiLog.slice(-15).reverse().map(e =>
      e.at + ' ' + (e.ok ? 'ok' : 'ERR') + ' ' + e.ms + 'ms '
      + e.path + (e.detail ? ' — ' + e.detail : '')).join('<br>');
}
function toggleDebugPanel() {
  const el = document.getElementById('debugPanel');
  if (!el) return;
  el.style.display = el.style.display === 'none' ? 'block' : 'none';
  renderDebugPanel();
}
async function api(path, timeoutMs, onCtrl) {
  const _dbgT0 = performance.now();
  // Upstreams can hang (cold Render instance, flaky ViaggiaTreno):
  // time out instead of leaving the panel on "Loading…" for ever.
  // Default 25s; the /api/nearby call gets 45s because it fans out
  // to several upstream boards and route lookups.
  // onCtrl, when given, receives the AbortController so the caller
  // can abort a superseded call instead of leaving it running.
  const limit = timeoutMs || 25000;
  const ctrl = new AbortController();
  if (onCtrl) onCtrl(ctrl);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, limit);
  // Cold Render instance: if nothing has answered yet and this
  // first fetch is still pending after 3s, say so in plain words
  // instead of leaving a blank box.
  if (!serverAwake && !wakeTimer) {
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      if (serverAwake) return;
      const el = document.getElementById('wakeNote');
      if (el) el.style.display = 'block';
    }, 3000);
  }
  try {
    const r = await fetch(path, {signal: ctrl.signal});
    const j = await r.json();
    if (!r.ok) {
      const err = new Error(j.error || ('HTTP ' + r.status));
      err.status = r.status;
      err.kind = j.error_kind
        || (r.status >= 500 ? 'upstream' : 'error');
      err.path = path;
      throw err;
    }
    noteServerAwake();
    noteDebugApi(path, performance.now() - _dbgT0, true);
    return j;
  } catch (e) {
    if (e.name === 'AbortError' && timedOut) {
      const err = new Error('Request timed out — the data source did not respond in ' + (limit / 1000) + ' seconds');
      err.kind = 'timeout';
      err.path = path;
      e = err;
    } else if (!e.kind) {
      e.kind = e.name === 'AbortError' ? 'aborted' : 'network';
      e.path = path;
    }
    // Diagnostics (Lecce "happens a lot"): distinguish client
    // timeout vs upstream 502 vs network in the console, with
    // the path, so a screenshot report can be pinned down.
    noteDebugApi(path, performance.now() - _dbgT0, false,
      e.kind + ' ' + (e.status || '') + ' ' + e.message);
    if (e.kind !== 'aborted' && window.console) {
      console.warn('[tracker] api failed', e.kind,
        e.status || '', path, e.message);
    }
    throw e;
  } finally { clearTimeout(timer); }
}
// Delay wording, one place: an early train is "1 min early",
// never "-1 min late" (a negative delay_minutes is truthy, so the
// old inline ternaries rendered exactly that on the Trieste
// board). Unknown delay keeps the old "On time" board wording.
function delayLabel(minutes) {
  if (minutes == null || minutes === 0) return 'On time';
  return minutes > 0 ? minutes + ' min late' : (-minutes) + ' min early';
}
function delayClass(s) {
  return s.cancelled ? 'cancelled' : (s.delay_minutes > 0 ? 'late' : 'ontime');
}
// An expected TIME: some providers report the words "On time" in
// their expected field, and rendering "Departs <station>
// <expected>" then read "Departs Venezia S.lucia On time · On
// time". A non-clock expected falls back to the scheduled time;
// on-time-ness is delayLabel's job, shown once.
function isClockTime(v) {
  return typeof v === 'string' && v.length === 5 && v.charAt(2) === ':';
}
function expectedTime(s) {
  if (!s) return '';
  if (isClockTime(s.expected)) return s.expected;
  return isClockTime(s.scheduled) ? s.scheduled : (s.expected || '');
}
// Canonical service identity for dedupe / self-exclusion. Italy
// ids embed a timestamp that is not stable: boards use the
// service date at midnight, a deep link may use the departure
// moment — the same train 3447 therefore had two ids and showed
// up as its own neighbour. Key Italy ids by origin + number +
// Europe/Rome calendar date of the timestamp (mirrors
// src/route.py _service_key); other ids key on themselves.
function serviceKey(id) {
  if (!id) return '';
  const parts = String(id).split(':');
  if (parts.length === 4 && parts[0] === 'IT') {
    const ts = parseInt(parts[3], 10);
    if (!isNaN(ts)) {
      let day;
      try {
        day = new Intl.DateTimeFormat('en-CA',
          {timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit',
           day: '2-digit'}).format(new Date(ts));
      } catch (e) { day = new Date(ts).toISOString().slice(0, 10); }
      return 'IT:' + parts[1] + ':' + parts[2] + ':' + day;
    }
  }
  // UK Darwin ids are an 8-digit RID plus a TIPLOC suffix
  // (11597500SUTTON__), or the bare RID alone (a hash deep link,
  // a search result, a cached id). Both spellings are the same
  // train: a bare-RID deep link used to never render, because
  // renderLoadedRoute compares serviceKeys and '11597500' !==
  // '11597500SUTTON__' — the page sat on "Loading train…"
  // forever (12 Dec 2026). Normalise to the RID so every
  // spelling — deep link, search, cache, payload — agrees.
  // Other countries carry ':' in their ids, so this pattern
  // can only match a Darwin-style id.
  const uk = /^(\d{8})[A-Z_]*$/.exec(String(id));
  if (uk) return 'UK:' + uk[1];
  return String(id);
}
// The tracked train is never its own neighbour, and no train is
// listed/drawn twice — whatever the payload says. Applied to
// every others list before it is rendered or remembered.
// Cross-provider identity: the same Railjet can arrive as an
// Italian id (IT:S02593:84:...) and a Scotty id (AT:84:...).
// Same bare number + same scheduled time = same train, whichever
// provider spelled it — it must never list/draw twice, and the
// tracked RJ must never be its own neighbour under the other
// spelling.
function crossProviderKey(id, scheduled) {
  const parts = String(id || '').split(':');
  let num = null;
  if (parts[0] === 'IT' && parts.length === 4) num = parts[2];
  else if ((parts[0] === 'AT' || parts[0] === 'FR') && parts.length >= 3) {
    num = parts[1];
  }
  if (!num || !scheduled) return null;
  return 'X:' + String(num).replace(/^0+(?=\d)/, '') + '@' + scheduled;
}
function sanitizeOthers(others, trackedId) {
  const seen = new Set();
  const seenCross = new Set();
  if (trackedId) seen.add(serviceKey(trackedId));
  if (typeof trackCurrent !== 'undefined' && trackCurrent) {
    seen.add(serviceKey(trackCurrent.serviceId));
  }
  return (others || []).filter(o => {
    if (!o || !o.service_id || !o.position) return false;
    const k = serviceKey(o.service_id);
    if (seen.has(k)) return false;
    const xk = crossProviderKey(o.service_id, o.scheduled);
    if (xk && seenCross.has(xk)) return false;
    seen.add(k);
    if (xk) seenCross.add(xk);
    return true;
  });
}
// ------------------------------------------------------- client caches
// James: "It keeps fetching the other trains data when there must
// already be some data that can be utilised." He was right: the
// branch routes on screen were refetched when clicked, switching
// back to a train refetched route + nearby + every branch, the
// station panel refetched both boards on every click, and the 30s
// refresh fired up to 10 fetches. These in-memory caches hold what
// is already on screen, keyed by canonical service identity
// (serviceKey — Italy id aliases share an entry):
//   routeCache   train@anchor-bucket -> full route payload
//                (tracked or branch; live and replay/anchored
//                payloads are separate entries — see below)
//   nearbyCache  train@anchor-bucket -> other-trains list
//   boardCache   station/kind/rows@bucket -> board payload
// Fresh entries render instantly with NO fetch. Stale entries
// still render instantly (never a "Loading…" blank over data we
// already have) and refresh in the background, updating in place.
// Only a first load with nothing cached shows "Loading…". TTLs
// match the server caches; the route payload's generated_at keeps
// the Updated line honest. Concurrent identical fetches coalesce
// into one request. Caps prune oldest-first.
const ROUTE_CACHE_TTL_MS = 90000;
const NEARBY_CACHE_TTL_MS = 120000;
const BOARD_CACHE_TTL_MS = 90000;
// Adaptive polling cadence (scheduler at page bottom).
const POLL_BASE_MS = 60000;
const POLL_MAX_MS = 240000;
const NEARBY_POLL_MS = 240000;
const GRAPH_POLL_MS = 300000;
const routeCache = new Map();
const nearbyCache = new Map();
const boardCache = new Map();
const inflightFetches = new Map();
function cacheLookup(map, key, ttlMs) {
  const entry = map.get(key);
  if (!entry) return null;
  return {value: entry.value, at: entry.at,
    fresh: Date.now() - entry.at < ttlMs};
}
function cacheStore(map, key, value, cap) {
  map.delete(key);  // refresh insertion order (oldest first)
  map.set(key, {value: value, at: Date.now()});
  while (map.size > cap) map.delete(map.keys().next().value);
  schedulePersistCache(map);
}
// Session persistence (upfront-caching rework, 6 Dec 2026): the
// in-memory caches made revisits instant within a page load, but
// a reload, a reopened tab or a shared link started cold and
// the end user waited again. The newest entries of each cache
// now persist to sessionStorage with their original timestamps,
// so a reload renders the same stale-while-revalidate way a
// revisit does: instantly, "Updating…" while fresh data swaps
// in, generated_at honest. Anchor buckets are part of the keys,
// so a persisted replay payload can never pose as live. Caps
// keep well inside the ~5MB quota; any quota/parse failure just
// means a cold start, never an error on screen.
const PERSIST_MAX_AGE_MS = 30 * 60 * 1000;
const persistRegistry = new Map();  // map -> {name, cap, timer}
function registerPersistedCache(map, name, cap) {
  persistRegistry.set(map, {name: name, cap: cap, timer: null});
}
function schedulePersistCache(map) {
  const reg = persistRegistry.get(map);
  if (!reg || reg.timer) return;
  reg.timer = setTimeout(() => {
    reg.timer = null;
    persistCacheNow(map, reg);
  }, 250);
}
function persistCacheNow(map, reg) {
  try {
    let entries = [...map.entries()].slice(-reg.cap);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        sessionStorage.setItem('ttCacheV1:' + reg.name,
          JSON.stringify(entries));
        return;
      } catch (e) {
        entries = entries.slice(Math.ceil(entries.length / 2));
        if (!entries.length) return;
      }
    }
  } catch (e) { /* storage unavailable: cold start next time */ }
}
function restorePersistedCaches() {
  persistRegistry.forEach((reg, map) => {
    try {
      const raw = sessionStorage.getItem('ttCacheV1:' + reg.name);
      if (!raw) return;
      const entries = JSON.parse(raw);
      if (!Array.isArray(entries)) return;
      const cutoff = Date.now() - PERSIST_MAX_AGE_MS;
      entries.forEach(pair => {
        if (Array.isArray(pair) && typeof pair[0] === 'string'
            && pair[1] && typeof pair[1].at === 'number'
            && pair[1].at >= cutoff && !map.has(pair[0])) {
          map.set(pair[0], pair[1]);
        }
      });
    } catch (e) { /* corrupt/unavailable: ignore, fetch fresh */ }
  });
}
registerPersistedCache(routeCache, 'route', 12);
registerPersistedCache(nearbyCache, 'nearby', 8);
registerPersistedCache(boardCache, 'board', 12);
function coalescedFetch(key, doFetch) {
  const existing = inflightFetches.get(key);
  if (existing) return existing;
  const p = (async () => {
    try { return await doFetch(); }
    finally { inflightFetches.delete(key); }
  })();
  inflightFetches.set(key, p);
  return p;
}
// Prefetching (upfront-caching rework): fetch what the user is
// about to click BEFORE the click — on hover/touchstart of a
// search result or board row, and at idle for the most likely
// next click (first search result, next departures). Prefetches
// only fill the same caches a click would fill, coalesce with
// the click's own fetch, are deduped, concurrency-capped, skip
// anything already fresh, and fail silently. They never render
// and never change the selection.
const prefetchQueued = new Set();
const prefetchPending = [];
let prefetchActive = 0;
function queuePrefetch(key, fn, idle) {
  if (prefetchQueued.has(key)) return;
  prefetchQueued.add(key);
  const run = () => {
    prefetchPending.push({key: key, fn: fn});
    pumpPrefetch();
  };
  if (idle && window.requestIdleCallback) {
    requestIdleCallback(run, {timeout: 3000});
  } else if (idle) {
    setTimeout(run, 400);
  } else {
    run();
  }
}
function pumpPrefetch() {
  while (prefetchActive < 2 && prefetchPending.length) {
    if (document.hidden) return;  // resumed on visibilitychange
    const job = prefetchPending.shift();
    prefetchActive++;
    Promise.resolve().then(job.fn).catch(() => {}).finally(() => {
      prefetchActive--;
      prefetchQueued.delete(job.key);
      pumpPrefetch();
    });
  }
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) pumpPrefetch();
});
// Hover (desktop) or touchstart (phone, ~100-300ms before the
// click lands) starts the fetch the click will need.
function attachPrefetch(el, fn) {
  if (!el) return;
  let done = false;
  const go = () => { if (!done) { done = true; fn(); } };
  el.addEventListener('pointerenter', go);
  el.addEventListener('mouseenter', go);
  el.addEventListener('touchstart', go, {passive: true});
  el.addEventListener('focus', go);
}
function prefetchRoute(country, serviceId, idle) {
  if (!country || !serviceId) return;
  const hit = cacheLookup(routeCache,
    routeCacheKey(country, serviceId, replayAtParam()),
    ROUTE_CACHE_TTL_MS);
  if (hit && hit.fresh && !hit.value._slim) return;
  if (idle && !hit) return;  // idle: cached-only revalidation
  queuePrefetch('route:' + country + ':' + serviceKey(serviceId),
    () => fetchRoute(country, serviceId, replayAtParam()), idle);
}
// Warm the server's nearby cache for a train about to be clicked
// (hover/touch only — the fan-out is expensive, never idle). A
// running train's click asks with no anchor, so this is the same
// server key and the other-trains list lands instantly too.
function prefetchNearby(country, serviceId) {
  if (!country || !serviceId || replay) return;
  queuePrefetch('nearby:' + country + ':' + serviceKey(serviceId),
    () => api('/api/nearby?country=' + country
      + '&serviceId=' + encodeURIComponent(serviceId), 35000), false);
}
function prefetchBoards(country, key, idle) {
  if (!country || !key) return;
  ['departure', 'arrival'].forEach(kind => {
    const hit = cacheLookup(boardCache,
      boardCacheKey(country, key, kind, 30), BOARD_CACHE_TTL_MS);
    if (hit && hit.fresh) return;
    if (idle && !hit) return;  // idle: cached-only revalidation
    queuePrefetch('board:' + country + ':' + key + ':' + kind,
      () => fetchBoard(country, key, kind, 30), idle);
  });
}
// The anchor is part of the route cache key, exactly as it is
// for boards and nearby lists and on the server. An anchored
// payload (replay clock, or a not-yet-departed train's departure)
// carries position/status/expected times/generated_at AS OF that
// anchor; storing it under the live key meant returning to Live
// after scrubbing re-rendered the replay payload as if it were
// live — "Updated" stuck at the replay time, stops keeping
// replay expected times — until the entry aged out. Bucket by
// anchor minute: scrubbing to a new minute is a new entry,
// returning to a visited minute hits, and Live is its own entry
// that replay can never overwrite.
function routeAnchorBucket(atParam) {
  const m = atParam && /[?&]at=([^&]+)/.exec(atParam);
  if (!m) return 'live';
  const ms = Date.parse(decodeURIComponent(m[1]));
  return isNaN(ms) ? 'live' : 'a' + Math.floor(ms / 60000);
}
function routeCacheKey(country, serviceId, atParam) {
  return country + ':' + serviceKey(serviceId)
    + '@' + routeAnchorBucket(atParam);
}
// Any cached payload for this train, whatever anchor it was
// built for. Only for instant render while the exact-anchor
// payload fetches behind it (clicking a branch train whose route
// was anchored to its departure, returning to Live with only a
// replay payload on hand): positions/stops states are recomputed
// from the clock, and the exact payload replaces it on arrival.
// Never treated as fresh.
function routeCacheAny(country, serviceId) {
  const prefix = country + ':' + serviceKey(serviceId) + '@';
  let best = null;
  routeCache.forEach((entry, key) => {
    if (key.indexOf(prefix) === 0
        && (!best || entry.at > best.at)) best = entry;
  });
  return best ? {value: best.value, fresh: false} : null;
}
// Fetch a train's route (tracked, branch, or hub representative)
// and remember it under the train's canonical identity + anchor,
// so clicking that train later renders from here with no fetch.
function fetchRoute(country, serviceId, atParam, timeoutMs) {
  const key = routeCacheKey(country, serviceId, atParam);
  return coalescedFetch('route:' + key, async () => {
    const r = await api('/api/route?country=' + country
      + '&serviceId=' + encodeURIComponent(serviceId) + (atParam || ''),
      timeoutMs || 25000);
    if (r && r.stations) {
      r._anchorBucket = routeAnchorBucket(atParam);
      cacheStore(routeCache, key, r, 48);
    }
    return r;
  });
}
// Route from cache when fresh for THIS anchor, else fetch (and
// cache). Returns a promise either way; callers that need
// instant render read routeCache synchronously themselves.
function routeCachedOrFetch(country, serviceId, atParam) {
  const hit = cacheLookup(routeCache,
    routeCacheKey(country, serviceId, atParam), ROUTE_CACHE_TTL_MS);
  if (hit && hit.fresh && !hit.value._slim) {
    return Promise.resolve(hit.value);
  }
  return fetchRoute(country, serviceId, atParam);
}
function nearbyCacheKey(country, serviceId) {
  // The anchor bucket: nearby trains are as of the tracked train's
  // time, so the same train at a different anchor (replay seek,
  // departure reached) is a different list. Live-running is one
  // bucket, refreshed by TTL. nearbyAnchorMs reads the tracked
  // route, so call this only once that route is loaded.
  const anchor = nearbyAnchorMs();
  const bucket = replay ? 'r' + Math.floor(replay.atMs / 60000)
    : anchor ? 'a' + Math.round(anchor / 1000) : 'live';
  return country + ':' + serviceKey(serviceId) + '@' + bucket;
}
// ``recent`` widens the just-departed/arrived side of a board
// (train-number search); omitted keeps the station-board window.
function boardPath(country, key, kind, rows, recent) {
  return (country === 'uk'
    ? '/api/' + (kind === 'arrival' ? 'arrivals' : 'departures')
      + '?station=' + encodeURIComponent(key)
    : '/api/europe/' + (kind === 'arrival' ? 'arrivals' : 'departures')
      + '?country=' + country + '&station=' + encodeURIComponent(key))
    + '&rows=' + rows + (recent != null ? '&recent=' + recent : '')
    + replayAtParam();
}
function boardCacheKey(country, key, kind, rows, recent) {
  const bucket = replay ? 'r' + Math.floor(replay.atMs / 60000) : 'live';
  return country + ':' + key + ':' + kind + ':' + rows
    + (recent != null ? ':r' + recent : '') + '@' + bucket;
}
function fetchBoard(country, key, kind, rows, recent, opts) {
  const cacheKey = boardCacheKey(country, key, kind, rows, recent);
  return coalescedFetch('board:' + cacheKey, async () => {
    // Board resilience (Lecce, 6 Dec 2026): one slow/502 board
    // fetch used to surface immediately as "Could not load
    // departures or arrivals" — it happens a lot on free
    // Render + ViaggiaTreno. Retry twice with backoff before
    // giving up (25s per attempt); 4xx/aborts never retry.
    // opts.onRetry(attempt, err) lets the panel say it is
    // still looking instead of flashing an error.
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const b = await api(boardPath(country, key, kind, rows, recent),
          25000);
        cacheStore(boardCache, cacheKey, b, 48);
        return b;
      } catch (e) {
        lastErr = e;
        const retryable = e.kind !== 'aborted'
          && !(e.status >= 400 && e.status < 500);
        if (!retryable || attempt === 3) throw e;
        if (opts && opts.onRetry) opts.onRetry(attempt, e);
        await new Promise(r => setTimeout(r,
          attempt === 1 ? 700 : 1800));
      }
    }
    throw lastErr;
  });
}
function showPane(name, btn) {
  // Disabled tabs (Live board, Service details, History & stats,
  // Italy, Belgium, Germany) are paused for now — their panes and JS
  // stay intact so they can come back, but they are not reachable
  // from the UI. A disabled button cannot be clicked or tabbed to,
  // and this guard also stops any programmatic switch to one.
  const tabBtn = document.getElementById('tab-' + name);
  if (tabBtn && tabBtn.disabled) return;
  document.querySelectorAll('.pane').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('button.tab').forEach(b => b.classList.remove('active'));
  document.getElementById('pane-' + name).classList.add('active');
  btn.classList.add('active');
  updateBanner();
  if (name === 'track' && typeof trackMap !== 'undefined' && trackMap) {
    // Leaflet needs a size recalculation after being hidden.
    setTimeout(() => trackMap.invalidateSize(), 50);
  }
  updateHash();
}
// No country picker in the Track tab: the country is derived from
// the data itself. Service ids carry a prefix (IT:/BE./BE:/DE:,
// DEMO-); Darwin ids carry none, so an unprefixed id is UK.
const COUNTRY_NAMES = {uk: 'UK', it: 'Italy', be: 'Belgium', de: 'Germany',
  at: 'Austria', es: 'Spain', fr: 'France',
  ch: 'Switzerland'};
function countryFromServiceId(id) {
  if (!id) return null;
  if (id.indexOf('IT:') === 0) return 'it';
  if (id.indexOf('BE:') === 0 || id.indexOf('BE.') === 0) return 'be';
  if (id.indexOf('DE:') === 0) return 'de';
  if (id.indexOf('AT:') === 0) return 'at';
  if (id.indexOf('ES:') === 0) return 'es';
  if (id.indexOf('FR:') === 0) return 'fr';
  if (id.indexOf('CH:') === 0) return 'ch';
  return 'uk';
}
function countryFromStationKey(key) {
  if (!key) return null;
  if (/^S\d+$/.test(key)) return 'it';       // ViaggiaTreno S-code
  // Numeric stop ids are shared by DE/AT/ES — the hash always
  // carries country= alongside, so let that decide (null here).
  if (/^\d+$/.test(key)) return null;
  if (/^[A-Z]{3}$/.test(key)) return 'uk';   // CRS
  return 'be';                               // iRail takes names
}
function trackTrain(a, b, hint) {
  // One step, everywhere: a train triangle on the map/line, a row in a
  // station panel, a nearby-list row — all track immediately.
  // Called as trackTrain(serviceId), or trackTrain(country,
  // serviceId) from the older disabled panes. ``hint`` is what the
  // clicked row already knew (uid, destination, time, delay) for
  // the optimistic header while the route loads.
  const serviceId = b || a;
  const country = b ? a : countryFromServiceId(serviceId);
  noteSuccessfulSelection();
  showPane('track', document.getElementById('tab-track'));
  startTracking(country, serviceId, hint);
}
// Optimistic train header: the clicked board/nearby/search row
// already knows the train's number, destination, time and delay,
// so the click answers instantly with that instead of a blank
// "Loading train…" while the route fetches. The full route
// render replaces it wholesale; an error replaces it too.
function renderOptimisticTrainHeader(hint) {
  const info = document.getElementById('trackInfo');
  info.innerHTML = '';
  const h = document.createElement('h3');
  const route = hint.origin && hint.destination
    ? hint.origin + ' → ' + hint.destination
    : hint.destination ? '→ ' + hint.destination
    : hint.origin ? 'from ' + hint.origin : '';
  h.textContent = ((hint.uid ? hint.uid + ' · ' : '') + route).trim()
    || 'Train';
  info.appendChild(h);
  const p = document.createElement('p');
  const bits = [];
  if (hint.scheduled) {
    bits.push((hint.kind === 'arrival' ? 'Arrives ' : 'Departs ')
      + (hint.stationName ? hint.stationName + ' ' : '')
      + hint.scheduled
      + (hint.expected && hint.expected !== hint.scheduled
        ? ' (expected ' + hint.expected + ')' : ''));
  }
  if (hint.platform) bits.push('Platform ' + hint.platform);
  bits.push(hint.cancelled ? 'Cancelled' : delayLabel(hint.delay_minutes));
  if (hint.operator) bits.push(hint.operator);
  p.textContent = bits.join(' · ');
  info.appendChild(p);
  const note = document.createElement('p');
  note.className = 'loading-note';
  note.textContent = 'Loading route and stops…';
  info.appendChild(note);
}
function hintFromRoute(r) {
  return {uid: r.uid || '', origin: r.origin || '',
    destination: r.destination || '', scheduled: r.scheduled || '',
    expected: expectedTime(r), platform: '',
    delay_minutes: r.delay_minutes, cancelled: !!r.cancelled,
    operator: r.operator || '', kind: 'departure', stationName: ''};
}
function hintFromBoardService(s, kind, stationName) {
  return {uid: s.uid || '', origin: s.origin || '',
    destination: s.destination || '', scheduled: s.scheduled || '',
    expected: expectedTime(s), platform: s.platform || '',
    delay_minutes: s.delay_minutes, cancelled: !!s.cancelled,
    operator: s.operator || '', kind: kind,
    stationName: stationName || ''};
}
async function loadStatus() {
  try {
    const s = await api('/api/status');
    ukDataSource = s.source === 'darwin' ? 'darwin' : 'demo';
  } catch (e) {
    // No banner for an unknown source: updateBanner can still use
    // a demo payload already on screen as evidence.
    ukDataSource = null;
  }
  updateBanner();
}
async function searchStations() {
  const q = document.getElementById('stationSearch').value.trim();
  const box = document.getElementById('searchResults');
  if (q.length < 2) { box.innerHTML = ''; return; }
  try {
    const r = await api('/api/stations?q=' + encodeURIComponent(q));
    box.innerHTML = r.stations.slice(0, 8).map(s =>
      '<div onclick="pickStation(\'' + s.crsCode + '\')">' + s.stationName + ' (' + s.crsCode + ')</div>').join('');
  } catch (e) { box.innerHTML = ''; }
}
function pickStation(crs) {
  document.getElementById('crs').value = crs;
  document.getElementById('histCrs').value = crs;
  document.getElementById('searchResults').innerHTML = '';
  loadBoard('departure');
}
function serviceRow(s, kind) {
  const other = kind === 'arrival' ? s.origin : s.destination;
  const cls = delayClass(s);
  const exp = s.cancelled ? 'Cancelled' : expectedTime(s);
  return '<tr><td><a href="#" onclick="showService(\'' + s.service_id + '\');return false">' + s.service_id + '</a>'
    + ' <a href="#" onclick="trackTrain(\'uk\',\'' + s.service_id + '\');return false">Track</a></td>'
    + '<td>' + s.scheduled + '</td><td class="' + cls + '">' + exp + '</td>'
    + '<td>' + other + '</td><td>' + (s.operator || '') + '</td>'
    + '<td>' + (s.platform || '—') + '</td>'
    + '<td class="' + cls + '">' + (s.cancelled ? 'Cancelled' : delayLabel(s.delay_minutes)) + '</td></tr>';
}
async function loadBoard(kind) {
  currentKind = kind || currentKind;
  updateHash();
  const crs = document.getElementById('crs').value.trim().toUpperCase();
  const to = document.getElementById('toCrs').value.trim().toUpperCase();
  const rows = document.getElementById('rows').value || 10;
  const box = document.getElementById('board');
  box.innerHTML = '<p>Loading…</p>';
  try {
    const path = currentKind === 'arrival'
      ? '/api/arrivals?station=' + crs + '&rows=' + rows
      : '/api/departures?station=' + crs + '&rows=' + rows + (to ? '&to=' + to : '');
    const b = await api(path);
    document.getElementById('updated').textContent = b.generated_at || new Date().toLocaleTimeString();
    const head = currentKind === 'arrival' ? 'Arrivals' : 'Departures';
    const otherCol = currentKind === 'arrival' ? 'From' : 'To';
    box.innerHTML = '<h3>' + head + ' — ' + (b.station_name || b.station) + ' (' + b.station + ')</h3>'
      + (b.note ? '<p class="banner demo">' + b.note + '</p>' : '')
      + '<table><tr><th>Service</th><th>Scheduled</th><th>Expected</th><th>' + otherCol + '</th><th>Operator</th><th>Platform</th><th>Status</th></tr>'
      + b.services.map(s => serviceRow(s, currentKind)).join('') + '</table>';
  } catch (e) { box.innerHTML = '<p style="color:#c00">Error: ' + e.message + '</p>'; }
}
function showService(id) {
  document.getElementById('serviceId').value = id;
  document.querySelectorAll('button.tab')[1].click();
  loadService();
}
async function loadService() {
  const id = document.getElementById('serviceId').value.trim();
  const box = document.getElementById('service');
  if (!id) { box.innerHTML = '<p>Enter a service ID.</p>'; return; }
  box.innerHTML = '<p>Loading…</p>';
  try {
    const d = await api('/api/service?serviceId=' + encodeURIComponent(id));
    box.innerHTML = '<h3>' + d.origin + ' → ' + d.destination + ' (' + d.operator + ')</h3>'
      + '<p>Scheduled ' + d.scheduled + ' · Expected ' + expectedTime(d) + ' · Platform ' + (d.platform || '—')
      + (d.cancelled ? ' · <span class="cancelled">Cancelled</span>' : '')
      + ' · <a href="#" onclick="trackTrain(\'uk\',\'' + id + '\');return false">Track this train</a></p>'
      + (d.note ? '<p class="banner demo">' + d.note + '</p>' : '')
      + '<table><tr><th>Station</th><th>Scheduled</th><th>Expected</th><th>Platform</th><th>Status</th></tr>'
      + d.calling_points.map(cp => '<tr><td>' + cp.name + ' (' + cp.crs + ')</td><td>' + cp.scheduled
        + '</td><td>' + expectedTime(cp) + '</td><td>' + (cp.platform || '—') + '</td><td>'
        + (cp.cancelled ? '<span class="cancelled">Cancelled</span>' : delayLabel(cp.delay_minutes)) + '</td></tr>').join('') + '</table>';
  } catch (e) { box.innerHTML = '<p style="color:#c00">Error: ' + e.message + '</p>'; }
}
async function loadHistory() {
  const crs = document.getElementById('histCrs').value.trim().toUpperCase();
  const d = document.getElementById('histDate').value;
  const box = document.getElementById('histTable');
  box.innerHTML = '<p>Loading…</p>';
  try {
    const h = await api('/api/history?station=' + crs + '&date=' + d);
    box.innerHTML = '<h3>' + h.count + ' snapshots — ' + h.station + ' on ' + h.date + '</h3>'
      + (h.count ? '<table><tr><th>Fetched</th><th>Service</th><th>To</th><th>Sched</th><th>Expected</th><th>Platform</th><th>Status</th><th>Delay</th></tr>'
        + h.snapshots.map(s => '<tr><td>' + s.fetched_at + '</td><td>' + s.service_id + '</td><td>' + s.destination
          + '</td><td>' + s.scheduled + '</td><td>' + expectedTime(s) + '</td><td>' + (s.platform || '—') + '</td><td>'
          + s.status + '</td><td>' + (s.delay_minutes === null ? '—' : s.delay_minutes + ' min') + '</td></tr>').join('') + '</table>'
        : '<p>No snapshots stored for that station/date yet — load a live board or add the station to the watchlist.</p>');
  } catch (e) { box.innerHTML = '<p style="color:#c00">Error: ' + e.message + '</p>'; }
}
async function loadStats() {
  const crs = document.getElementById('histCrs').value.trim().toUpperCase();
  const box = document.getElementById('histStats');
  box.innerHTML = '<p>Loading…</p>';
  try {
    const s = await api('/api/stats?station=' + crs + '&days=7');
    const ops = Object.entries(s.by_operator).map(([op, v]) =>
      '<tr><td>' + op + '</td><td>' + v.services + '</td><td>' + v.cancelled + '</td><td>'
      + (v.on_time_pct === null ? '—' : v.on_time_pct + '%') + '</td><td>'
      + (v.avg_delay_minutes === null ? '—' : v.avg_delay_minutes + ' min') + '</td></tr>').join('');
    box.innerHTML = '<h3>Stats — ' + s.station + ', last ' + s.days + ' days</h3>'
      + '<p>Services seen: <strong>' + s.total_services_seen + '</strong> · Cancelled: <strong>' + s.cancelled
      + '</strong> · On time: <strong>' + (s.on_time_pct === null ? '—' : s.on_time_pct + '%')
      + '</strong> · Avg delay: <strong>' + (s.avg_delay_minutes === null ? '—' : s.avg_delay_minutes + ' min') + '</strong></p>'
      + (ops ? '<table><tr><th>Operator</th><th>Services</th><th>Cancelled</th><th>On time</th><th>Avg delay</th></tr>' + ops + '</table>' : '<p>No history yet.</p>');
  } catch (e) { box.innerHTML = '<p style="color:#c00">Error: ' + e.message + '</p>'; }
}
async function loadWatchlist() {
  const box = document.getElementById('watchlist');
  try {
    const w = await api('/api/watchlist');
    box.innerHTML = w.watchlist.length
      ? '<ul>' + w.watchlist.map(i => '<li>' + i.station + (i.to ? ' → ' + i.to : '')
        + ' <button onclick="removeWatch(\'' + i.station + '\')">Remove</button></li>').join('') + '</ul>'
      : '<p>No stations watched yet.</p>';
  } catch (e) { box.innerHTML = '<p>Could not load watchlist.</p>'; }
}
async function addWatch() {
  const crs = document.getElementById('crs').value.trim().toUpperCase();
  const to = document.getElementById('toCrs').value.trim().toUpperCase() || null;
  await fetch('/api/watchlist', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({station: crs, to: to})});
  loadWatchlist();
}
async function removeWatch(crs) {
  await fetch('/api/watchlist?station=' + crs, {method: 'DELETE'});
  loadWatchlist();
}
// ------------------------------------------------- per-country boards
// One parameterised set of functions serves the Italy, Belgium and
// Germany panes — each pane is hard-wired to its own country, there
// is no country selector anywhere in them.
const countryKind = {it: 'departure', be: 'departure', de: 'departure'};
async function countrySearch(country) {
  const q = document.getElementById(country + 'StationSearch').value.trim();
  const box = document.getElementById(country + 'SearchResults');
  if (q.length < 2) { box.innerHTML = ''; return; }
  try {
    const r = await api('/api/europe/stations?country=' + country + '&q=' + encodeURIComponent(q));
    box.innerHTML = r.stations.slice(0, 8).map(s =>
      '<div onclick="countryPick(\'' + country + '\',\'' + s.stationId + '\')">' + s.stationName + ' (' + s.stationId + ')</div>').join('');
  } catch (e) { box.innerHTML = '<div>' + e.message + '</div>'; }
}
function countryPick(country, id) {
  document.getElementById(country + 'Station').value = id;
  document.getElementById(country + 'SearchResults').innerHTML = '';
  countryLoadBoard(country, 'departure');
}
function countryServiceRow(country, s, kind) {
  const other = kind === 'arrival' ? s.origin : s.destination;
  const cls = delayClass(s);
  const exp = s.cancelled ? 'Cancelled' : expectedTime(s);
  return '<tr><td><a href="#" onclick="countryShowService(\'' + country + '\',\'' + s.service_id + '\');return false">' + s.service_id + '</a>'
    + ' <a href="#" onclick="trackTrain(\'' + country + '\',\'' + s.service_id + '\');return false">Track</a></td>'
    + '<td>' + s.scheduled + '</td><td class="' + cls + '">' + exp + '</td>'
    + '<td>' + other + '</td><td>' + (s.operator || '') + '</td>'
    + '<td>' + (s.platform || '—') + '</td>'
    + '<td class="' + cls + '">' + (s.cancelled ? 'Cancelled' : delayLabel(s.delay_minutes)) + '</td></tr>';
}
async function countryLoadBoard(country, kind) {
  countryKind[country] = kind || countryKind[country];
  updateHash();
  const station = document.getElementById(country + 'Station').value.trim();
  const rows = document.getElementById(country + 'Rows').value || 10;
  const box = document.getElementById(country + 'Board');
  box.innerHTML = '<p>Loading…</p>';
  try {
    const path = countryKind[country] === 'arrival'
      ? '/api/europe/arrivals?country=' + country + '&station=' + encodeURIComponent(station) + '&rows=' + rows
      : '/api/europe/departures?country=' + country + '&station=' + encodeURIComponent(station) + '&rows=' + rows;
    const b = await api(path);
    document.getElementById(country + 'Updated').textContent = b.generated_at || new Date().toLocaleTimeString();
    const head = countryKind[country] === 'arrival' ? 'Arrivals' : 'Departures';
    const otherCol = countryKind[country] === 'arrival' ? 'From' : 'To';
    box.innerHTML = '<h3>' + head + ' — ' + (b.station_name || b.station_id) + ' (' + b.station_id + ')</h3>'
      + (b.note ? '<p class="banner demo">' + b.note + '</p>' : '')
      + '<table><tr><th>Service</th><th>Scheduled</th><th>Expected</th><th>' + otherCol + '</th><th>Operator</th><th>Platform</th><th>Status</th></tr>'
      + b.services.map(s => countryServiceRow(country, s, countryKind[country])).join('') + '</table>';
  } catch (e) { box.innerHTML = '<p style="color:#c00">Error: ' + e.message + '</p>'; }
}
function countryShowService(country, id) {
  document.getElementById(country + 'ServiceId').value = id;
  countryLoadService(country);
}
async function countryLoadService(country) {
  const id = document.getElementById(country + 'ServiceId').value.trim();
  const box = document.getElementById(country + 'Service');
  if (!id) { box.innerHTML = '<p>Enter a service ID.</p>'; return; }
  box.innerHTML = '<p>Loading…</p>';
  try {
    const d = await api('/api/europe/service?country=' + country + '&serviceId=' + encodeURIComponent(id));
    box.innerHTML = '<h3>' + d.origin + ' → ' + d.destination + ' (' + d.operator + ')</h3>'
      + '<p>Scheduled ' + d.scheduled + ' · Expected ' + expectedTime(d) + ' · Platform ' + (d.platform || '—')
      + (d.cancelled ? ' · <span class="cancelled">Cancelled</span>' : '')
      + ' · <a href="#" onclick="trackTrain(\'' + country + '\',\'' + id + '\');return false">Track this train</a></p>'
      + (d.note ? '<p class="banner demo">' + d.note + '</p>' : '')
      + '<table><tr><th>Station</th><th>Scheduled</th><th>Expected</th><th>Platform</th><th>Status</th></tr>'
      + d.calling_points.map(cp => '<tr><td>' + cp.name + ' (' + cp.crs + ')</td><td>' + cp.scheduled
        + '</td><td>' + expectedTime(cp) + '</td><td>' + (cp.platform || '—') + '</td><td>'
        + (cp.cancelled ? '<span class="cancelled">Cancelled</span>' : delayLabel(cp.delay_minutes)) + '</td></tr>').join('') + '</table>';
  } catch (e) { box.innerHTML = '<p style="color:#c00">Error: ' + e.message + '</p>'; }
}

// ------------------------------------------------------- track a train
let trackMap = null;
let trackLayerGroup = null;
let trackCurrent = null;   // selected train {country, serviceId}
let trackRouteKey = null;  // route key the map was last fitted to
let trackFitSpan = null;   // {key, lat, lon} span last fitted
let trackMode = 'train';   // explicit Train / Station view
let trackView = 'map';     // diagram style: 'map' or 'line'
let trackData = null;      // last route load {tracked, others}
// Branch lines for the tracked train: full route payloads of the
// nearby trains, drawn as lighter lines joining the main line at
// shared stations (item 4). trackBranchKey is the tracked train
// they belong to.
let trackBranches = [];
let trackBranchKey = null;
let trackBranchSourceKey = null;  // branchKey + other-train ids drawn
let trackBranchPendingKey = null; // source seen while others were off
// Station graph for Station view: representative routes through
// the selected station merged into one network (shared stations
// and segments drawn once, branches forking where routes
// diverge), plus board trains shown on that network. Retained
// while Train view is shown so toggling back is instant.
// {hub, lines: [{route, count}], trains: [{route, label, kind}],
//  graph: buildStationGraph(...) output}.
let stationLines = null;
let stationLinesKey = null;
let stationLinesSignature = null;
let stationLinesSeq = 0;
// Station graphs by station (upfront-caching rework): switching
// away and back used to discard the graph and redraw routes
// from scratch behind "Drawing the routes…". The last few
// stations' graphs are retained; a revisit renders the retained
// graph instantly and computeStationLines refreshes it behind
// the boards if they changed. Bucketed live/replay-minute like
// every other cache, so a live graph never poses as replay.
const stationLinesByStation = new Map();
function stationLinesBucket() {
  return replay ? 'r' + Math.floor(replay.atMs / 60000) : 'live';
}
function restoreStationLines(country, key) {
  const hit = stationLinesByStation.get(country + ':' + key);
  if (hit && hit.bucket === stationLinesBucket()) {
    stationLines = hit.lines;
    stationLinesKey = country + ':' + key;
    // A partial (still-drawing / prefetched wave-1) graph renders
    // instantly but must not pose as complete: signature stays
    // unset so computeStationLines resumes the missing routes.
    stationLinesSignature = hit.complete ? hit.signature : null;
  } else {
    stationLines = null;
    stationLinesKey = null;
    stationLinesSignature = null;
  }
}
// Replay state (item 6): null = live. Otherwise {atMs (epoch ms),
// speed (1/5/15/60), playing, timer}. Positions are recomputed
// client-side from the route's station timestamps + this clock,
// so playing moves the train with no refetch.
let replay = null;
// Which selection the replay clock was set FOR
// ("train:country:serviceKey" / "station:country:key"). Replay
// belongs to that selection: picking a different train/station
// returns to Live instead of silently carrying a paused 03:50
// clock into an unrelated view, where every time looks wrong
// (James, 6 Dec 2026). A shared link's replay is adopted for
// the link's selection on load.
let replaySelectionKey = null;
// Slider scrub state: while dragging, playback is temporarily
// paused and positions update locally from data already on hand.
// wasPlaying is restored on release; atEnd records that the thumb
// reached the live edge during the drag, even if "now" has since
// advanced a second or two.
let replayScrub = null;
let replayCommitTimer = null;
let replayClockTimer = null;
// Element/marker refs for the replay tick: moving a train marker is a
// style/latLng patch, never a full re-render.
let trackMapTrainMarkers = [];   // [{marker, route, spread:[dlat, dlon]}]
let trackLineTrainDots = [];     // [{el, labelEl, route, place, isTracked, width}]
let trackMapStationMarkers = []; // [{marker, expectedTs, isSel}]
let trackLineStationDots = [];   // [{el, expectedTs, isSel, isHub}]
// Station/route label elements in train line view [{el}]:
// hidden while a triangle covers them (see
// updateLineTrainLabelOverlap), reappearing when it moves on.
let trackLineStationLabels = [];
// Sequence guard for background /api/nearby loads: only the latest
// one may touch the list or the map, so a slow reply for a previous
// train (or an earlier refresh) can never overwrite the current one.
let nearbySeq = 0;
// Key ("country:serviceId") of the nearby load currently in flight,
// or null. A 30s refresh must NOT start a second nearby load while
// one is already running for the same train: the refresh would bump
// the sequence, every reply would arrive superseded and be thrown
// away, and the section would sit on "Loading other trains…" for
// ever (Italy nearby takes ~22-35s, i.e. about one refresh). The
// in-flight load is left alone and renders when it lands; its 45s
// AbortController is the backstop if the server never answers.
let nearbyInFlightKey = null;
// AbortController of the in-flight nearby load, so tracking a
// different train (or stopping) can abort it instead of leaving it
// hammering the upstream while its reply is discarded anyway.
let nearbyCtrl = null;
// Whether the last nearby load for the current train FAILED (abort,
// timeout, error, or render failure). After a failure the 30s refresh
// must NOT auto-restart the load: the Italy call takes ~22s+ live and
// can exceed the 45s client abort, so refresh -> restart -> abort ->
// "unavailable" -> refresh -> "Loading…" -> … oscillates for ever and
// spot checks keep catching the "Loading…" phase. The section instead
// settles on "Other trains unavailable right now." with a manual
// "Try again" button. The refresh only re-loads nearby when a
// previous load SUCCEEDED (there are others to refresh). Reset when a
// different train is tracked (startTracking) or tracking stops, and
// cleared by the manual retry.
let nearbyFailed = false;
let showOthers = true;    // "Show other trains" toggle
let showBranches = false; // "Branches" toggle (Train view, Map +
                          // Line: partial-share branch lines and
                          // trains on the diverging stretch).
                          // OFF by default (James 13:09 6 Dec
                          // 2026, 3886 at Udine "still a mess"):
                          // default train Line = main line +
                          // stops + same-route trains only;
                          // branches are opt-in via the toggle
                          // or hash branches=on.
let showStations = true;  // "Other stations" toggle (never the
                          // tracked train's own stops — see below)
let showLabels = true;   // "Labels" toggle (James, 12 Dec 2026):
                         // map/line text labels on or off. Markers,
                         // dots and triangles stay; only the text
                         // goes. Default ON = current behaviour.
// ------------------------------------------------- zoom level-of-detail
// James: "When I zoom in I expect to see more trains and when I
// zoom out less. Pick the ones that are most relevant i.e most
// popular routes/most traffic." Five detail tiers (0 = furthest
// out, 4 = closest in); tier 2 is the default and matches the
// pre-LOD appearance exactly (8 other trains / 5 branches /
// 8 station trains / 6 representative routes). A ranked
// SUPERSET is fetched once (12 nearby others, 18 station board
// trains, 8 representative routes — all through the existing
// caches) and zoom only filters what is already on hand: no
// refetch on zoom, least relevant hidden first.
// Zoomed-out density (James, 12 Dec 2026: Roma at zoom ~6
// showed only 4 of 18 trains): tier 0 no longer thins to 4 —
// it shows 9, and a graduated far-zoom cap (see
// stationTrainCapForTier / othersCapForTier) thins further
// only as the absolute zoom drops below tier 0 (zoom 6: 8,
// zoom 5: 6), so zooming out shows MORE trains, not fewer,
// until the map is genuinely continent-wide.
//   others:        other trains drawn in Train view
//   branches:      branch lines drawn (of those others)
//   stationTrains: board trains drawn in Station view
//   repRoutes:     representative routes merged into the graph
//   scale:         line/graph diagram scale (scrolls when > 1)
const LOD_TIERS = [
  {others: 4,  branches: 2, stationTrains: 9,  repRoutes: 4, graphNodes: 20, scale: 0.72},
  {others: 6,  branches: 3, stationTrains: 10, repRoutes: 5, graphNodes: 24, scale: 0.86},
  {others: 8,  branches: 5, stationTrains: 8, repRoutes: 6, graphNodes: 24, scale: 1},
  {others: 12, branches: 6, stationTrains: 14, repRoutes: 8, graphNodes: 34, scale: 1.35},
  {others: 12, branches: 8, stationTrains: 18, repRoutes: 8, graphNodes: 42, scale: 1.8},
];
// Graduated caps by steps out from the fit zoom (0 = fit):
// station trains 12 / 10 / 9 / 8 / 6 / 5, other trains
// 8 / 6 / 5 / 4 / 3 / 2. Tier alone cannot tell zoom 5 from
// zoom 6 (both clamp to tier 0), so the absolute Leaflet zoom
// (map view) supplies the steps-out count when available;
// the line view falls back to the tier difference.
const STATION_TRAINS_BY_STEPS_OUT = [12, 10, 9, 8, 8, 6];
const OTHERS_BY_STEPS_OUT = [8, 6, 5, 4, 4, 3];
function stepsOutFromFit() {
  if (trackView === 'map' && trackMap && trackMap.getZoom
      && mapBaseZoom != null) {
    try {
      return Math.max(0, Math.round(mapBaseZoom - trackMap.getZoom()));
    } catch (e) { /* fall through to tier */ }
  }
  return Math.max(0, LOD_DEFAULT_TIER - currentLodTier());
}
function stationTrainCapForTier(tier) {
  const cfg = lodTierConfig(tier);
  const steps = stepsOutFromFit();
  if (steps <= 0) return cfg.stationTrains;
  return STATION_TRAINS_BY_STEPS_OUT[Math.min(steps,
    STATION_TRAINS_BY_STEPS_OUT.length - 1)];
}
function othersCapForTier(tier) {
  const cfg = lodTierConfig(tier);
  const steps = stepsOutFromFit();
  if (steps <= 0) return cfg.others;
  return OTHERS_BY_STEPS_OUT[Math.min(steps,
    OTHERS_BY_STEPS_OUT.length - 1)];
}
const LOD_DEFAULT_TIER = 2;
let diagramZoom = 0;      // line/graph zoom step, -2..+2 (tier - 2)
// Geometric line-diagram zoom (James 12:47: "add a zoom in and
// out to the line drawing too"): the laid-out diagram is scaled
// + panned inside a fixed-height viewport, centred on the hub /
// tracked train; LOD tier follows the scale ratio vs fit.
let lineZoom = {scale: 1, fitScale: 1, tx: 0, ty: 0, key: ''};
let lineFocus = null;     // {x, y} hub/tracked point, layout px
let mapBaseZoom = null;   // Leaflet zoom the current view fitted at
let mapLodTier = LOD_DEFAULT_TIER;
let mapLodStepsOut = 0;  // steps out from fit zoom; tier alone
// cannot tell zoom 5 from zoom 6 (both clamp to tier 0), so a
// zoom step that changes only the graduated cap still re-renders.
let mapZoomTimer = null;
let mapGraphRenderBounds = null; // viewport the station graph
// edges were clipped to at last render (see scheduleGraphViewportRerender)
let mapGraphRerenderTimer = null;
let mapUserZoomed = false; // the user has zoomed the map at least
// once (pinch, buttons, +/-): a zoom the code itself made (fit,
// placeholder centre) does not count. The first station-lines
// render fits the map ONLY if the user has not already chosen
// a zoom — otherwise the fit yanks a deliberate zoom-out back
// to the fit zoom, the overlay switches off and the hint drops
// its network trains (live harness, 12 Dec 2026). New stations
// still fit: showStationDetails sets mapFitPendingKey, which
// the gate below leaves alone.
let mapFittingZoom = false; // transient: a fit/centre is in progress
// Selection whose geography the map must fit on next render.
// Set ONLY on train/station change (never on refresh), so a
// retained hash selection can never pin the old geography and
// user pan/zoom within a view is never fought.
let mapFitPendingKey = null;
// Subject the map zoom centres on: the hub in Station view, the
// tracked train in Train view. Updated on every map render.
let mapZoomFocus = null;
let mapFocusVisibleAtZoomStart = false;
function validLatLon(p) {
  // typeof matters: isFinite(null) is true, so a null lat/lon
  // (unmapped stretch) used to pass as "valid", then throw on
  // null.toFixed in spreadTrainPositions and abort the marker
  // render, or place a marker at Leaflet's coerced (0,0).
  return p && typeof p[0] === 'number' && typeof p[1] === 'number'
    && isFinite(p[0]) && isFinite(p[1])
    && Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180
    && !(p[0] === 0 && p[1] === 0);
}
// Fit the map to points (selection change only) and record the
// fit zoom as the LOD tier-2 base BEFORE fitting, so the fit's
// own zoomend lands exactly on tier 2 and a user zoom straight
// afterwards still steps the tier. With a focus + cap (Station
// view hub, very long train routes) the bounds are centred on
// the focus and no point further than the cap stretches them:
// graph pruning compresses a Milano->Paris route to two hops,
// so "hub + 2 hops" alone fitted Barcelona->southern Italy with
// Milano at the edge. Distant route ends run off-screen; zoom
// out reveals them.
function fitMapBounds(pts, focus, cap) {
  let bounds;
  if (focus && validLatLon(focus)) {
    mapZoomFocus = focus;
    let halfLat = 0.12, halfLon = 0.18;
    pts.filter(validLatLon).forEach(p => {
      const dLat = Math.abs(p[0] - focus[0]);
      const dLon = Math.abs(p[1] - focus[1]);
      if (cap && (dLat > cap.lat || dLon > cap.lon)) return;
      halfLat = Math.max(halfLat, cap ? Math.min(dLat, cap.lat) : dLat);
      halfLon = Math.max(halfLon, cap ? Math.min(dLon, cap.lon) : dLon);
    });
    halfLat *= 1.15;
    halfLon *= 1.15;
    bounds = L.latLngBounds(
      [focus[0] - halfLat, focus[1] - halfLon],
      [focus[0] + halfLat, focus[1] + halfLon]);
  } else {
    bounds = L.latLngBounds(
      pts.map(p => L.latLng(p[0], p[1]))).pad(0.15);
  }
  if (trackMap.getBoundsZoom) mapBaseZoom = trackMap.getBoundsZoom(bounds);
  mapFittingZoom = true;
  try { trackMap.fitBounds(bounds, {animate: false}); }
  finally { mapFittingZoom = false; }
  if (!trackMap.getBoundsZoom && trackMap.getZoom) {
    mapBaseZoom = trackMap.getZoom();
  }
  mapLodTier = LOD_DEFAULT_TIER; mapLodStepsOut = 0;
}
function currentLodTier() {
  return trackView === 'map' ? mapLodTier : diagramZoom + LOD_DEFAULT_TIER;
}
function lodTierConfig(tier) {
  return LOD_TIERS[Math.max(0, Math.min(LOD_TIERS.length - 1, tier))];
}
// Relevance ranking, shared by every view. Highest first:
//   1. the tracked train / hub always (callers pin those);
//   2. same-route trains over partial-share over no-share;
//   3. category: long-distance (RJ/EC/ICE/TGV/AVE/NJ/EN/Lyria/
//      Frecciarossa) > IC/IR > RE/REX/TER/Intercity > local
//      (R/S/Cercanías); an uncategorised number (Italian
//      regional, UK headcode) sits between regional and local;
//   4. route traffic/popularity: how many board trains head to
//      the same destination (or use the same segment), log-
//      scaled so a busy corridor beats a quiet one without
//      swamping category;
//   5. shared stations with the tracked route / hub;
//   6. proximity (distance to the tracked train, or minutes
//      from the station clock) as the tiebreak.
// Deterministic: label, then service id, break final ties.
function trainCategoryScore(label, operator) {
  const op = String(operator || '').toLowerCase();
  if (/frecciarossa|lyria|tgv|ave|railjet|nightjet|eurocity/.test(op)) return 100;
  if (/cercan/.test(op)) return 10;
  const m = /^([A-Za-zÀ-ÿ]+)/.exec(String(label || '').trim());
  const cat = m ? m[1].toUpperCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') : '';
  if (['RJ', 'EC', 'ICE', 'TGV', 'AVE', 'NJ', 'EN', 'LYRIA', 'FR',
       'FRECCIAROSSA'].includes(cat)) return 100;
  if (['IC', 'IR', 'AVANT', 'AVLO', 'OUIGO', 'ICN', 'ECN'].includes(cat)) return 70;
  if (['RE', 'REX', 'TER', 'INTERCITES', 'INTERCITY', 'REG', 'REGIONAL',
       'MD', 'RV'].includes(cat)) return 40;
  if (['R', 'S', 'C', 'L', 'U', 'RB', 'MEX'].includes(cat)) return 10;
  return 25;  // bare number: regional-ish, above known locals
}
function relevanceScore(item) {
  // item: {label, operator, matchKind: 'same'|'partial'|'none'|null,
  //        traffic, shared, proximityKm, soonMins, isTracked}
  if (item.isTracked) return Infinity;
  let score = trainCategoryScore(item.label, item.operator);
  if (item.matchKind === 'same') score += 60;
  else if (item.matchKind === 'partial') score += 25;
  if (item.traffic) {
    score += Math.min(40, 8 * Math.log2(1 + item.traffic));
  }
  if (item.shared) score += Math.min(30, item.shared * 3);
  if (item.proximityKm != null && isFinite(item.proximityKm)) {
    score -= Math.min(20, item.proximityKm / 10);
  }
  if (item.soonMins != null && isFinite(item.soonMins)) {
    score -= Math.min(20, Math.abs(item.soonMins) / 6);
  }
  return score;
}
function rankByRelevance(items, describe) {
  return items.map(item => ({item: item, score: relevanceScore(describe(item))}))
    .sort((a, b) => (b.score - a.score)
      || String(describe(a.item).label || '').localeCompare(
           String(describe(b.item).label || ''))
      || String(describe(a.item).serviceId || '').localeCompare(
           String(describe(b.item).serviceId || '')))
    .map(x => x.item);
}
// "5 of 12 trains drawn — zoom in for more" when LOD hides
// things; hidden entirely when everything fetched is shown or
// the Other-trains toggle is off (the toggle wins over zoom).
// Station map zoomed out far enough that the wide-area network
// overlay is running (zoom <= 6, the overlay's own gate):
// zooming in switches the overlay off, so it cannot reveal
// MORE trains overall — the network trains vanish while only
// hub detail grows. "Zoom in for more" is false there (Roma
// zoom 6, 12 Dec 2026: "18 of 26 trains drawn — zoom in for
// more", while zooming in would have shown fewer trains).
function mapIsZoomedOut() {
  try {
    return trackView === 'map' && !(trackData && trackData.tracked)
      && !!trackMap && Math.round(trackMap.getZoom()) <= 6;
  } catch (e) { return false; }
}
function setLodHint(shown, total, noun, suffix, alwaysShow) {
  const el = document.getElementById('lodHint');
  if (!el) return;
  if (total == null || total <= 0 || shown >= total) {
    if (!alwaysShow || total == null || total <= 0) {
      el.style.display = 'none';
      el.firstChild.textContent = '';
      return;
    }
    // Station view (James, 12 Dec 2026 — the counter vanished
    // at Bedford after zooming in and back out, twice): the
    // counter must never vanish just because zooming in
    // revealed every train. A pinch landing half a step above
    // the fit zoom still draws them all (tier 3 cap 14 covers
    // a 13-train board) while the view looks unchanged, so a
    // missing counter reads as a bug. All drawn reads
    // "13 of 13 trains drawn." — no "zoom in for more", there
    // is nothing more to reveal. Train view keeps the
    // hide-when-complete rule.
    el.firstChild.textContent = shown + ' of ' + total + ' '
      + noun + ' drawn.';
    el.style.display = 'block';
    return;
  }
  // No explicit suffix: zoomed out, zooming in only adds local
  // detail — never promise it reveals more trains.
  const text = suffix || (mapIsZoomedOut()
    ? 'zoom in for more detail' : 'zoom in for more');
  // "drawn", not "showing": the count is triangles drawn on the
  // map layer, including ones off-screen after a pan (Bedford,
  // 12 Dec 2026: "Showing 10 of 17" with ~6 triangles visible
  // in the viewport). Saying "drawn" states the scope honestly
  // instead of implying all counted trains are visible.
  el.firstChild.textContent = shown + ' of ' + total + ' '
    + noun + ' drawn — ' + text + '.';
  el.style.display = 'block';
}
function clearLodHint() { setLodHint(0, 0, 'trains'); }
// Triangles actually drawn on the map, in the current render:
// the "X of Y trains drawn" hint must equal this, not the
// number of trains the code intended to draw (James, 12 Dec
// 2026: "Showing 10 of 16" with one triangle drawn; replay
// showed 8 claimed, 4 drawn). A collapsed "+n" cluster badge
// counts as ONE marker — it shows its train count itself, and
// zooming in splits it. Trains with no marker (invalid
// position) do not count; the tracked train does (it is a
// triangle on the map). Markers off-screen after a pan DO count
// — the fit is route-wide by design — which is why the hint
// says "drawn", not "showing". Callers record each marker's
// latLng in trackMapTrainMarkers.
function countDrawnTrainMarkers() {
  // The counter counts triangles actually drawn on the map
  // layer (a collapsed "+n" cluster badge counts as ONE
  // marker — it shows its train count itself; zooming in
  // splits it), not trains the code intended to draw and
  // not trains represented. The station view's fit is
  // hub-centred and bounded by design, so drawn markers
  // legitimately sit off-screen ("Far legs run off-map
  // faded; zooming out reveals them") — a viewport filter
  // here undercounted (Roma fit: 3 of 8 drawn, 12 Dec 2026)
  // and made the hint depend on fit timing. No bounds:
  // trackMapTrainMarkers only holds markers drawn in the
  // current render, each with a recorded latLng.
  let n = 0;
  (trackMapTrainMarkers || []).forEach(m => {
    if (!m || !m.marker || !m.latLng || !validLatLon(m.latLng)) return;
    n++;
  });
  return n;
}
function updateZoomButtons() {
  const out = document.getElementById('zoomOutBtn');
  const inn = document.getElementById('zoomInBtn');
  if (!out || !inn) return;
  // In Map view the buttons drive Leaflet itself: never disable
  // geographic zoom just because LOD detail is maxed/minned.
  out.disabled = trackView !== 'map' && lineZoom.scale <= 0.46;
  inn.disabled = trackView !== 'map' && lineZoom.scale >= 3.19;
  const lo = document.getElementById('lineZoomOutBtn');
  const li = document.getElementById('lineZoomInBtn');
  if (lo) lo.disabled = out.disabled;
  if (li) li.disabled = inn.disabled;
  const overlay = document.getElementById('lineZoomControls');
  if (overlay) {
    overlay.style.display = trackView === 'line' ? 'inline-flex' : 'none';
  }
  // One zoom group per view: in Line view the line controls
  // already carry −/Fit/+, so the map −/+ would sit beside
  // them doing the same job.
  const mapZoom = document.getElementById('mapZoomControls');
  if (mapZoom) {
    mapZoom.style.display = trackView === 'line' ? 'none' : '';
  }
}
// Zoom buttons: in Map view they drive Leaflet (LOD follows the
// zoom level), centred on the subject (hub / tracked train) so
// zooming in never pushes it off the edge — plain zoomIn centres
// on the bounds centre, which for Milano was south-east of the
// hub and shoved Milano off the top after two presses. In Line
// view they step the diagram zoom, keeping the scroll position
// proportional so the focus does not jump.
function lineTierForScale() {
  const ratio = lineZoom.scale / (lineZoom.fitScale || 1);
  // Tier-3 threshold below the 1.25x button step: at exactly
  // 1.25 the first "+" click could land a float hair under the
  // threshold and only scale, revealing no extra stops — one
  // click must cross a detail tier (James, 6 Dec 2026).
  return ratio < 0.62 ? 0 : ratio < 0.85 ? 1 : ratio < 1.2 ? 2
    : ratio < 1.9 ? 3 : 4;
}
function applyLineTransform() {
  const container = document.getElementById('trackLine');
  const inner = document.getElementById('trackLineInner');
  if (!container || !inner) return;
  const cw = container.clientWidth || 390;
  const ch = parseFloat(container.style.height) || container.clientHeight || 340;
  const W = parseFloat(inner.style.width) || cw;
  const H = parseFloat(inner.style.height) || ch;
  // Clamp pan generously: diagram may be dragged until only
  // ~60px remains in view, at ANY zoom (James 13:10: "I can't
  // drag the position round properly" — the old clamp
  // re-centred anything smaller than the viewport, so dragging
  // at fit scale snapped straight back).
  const clampAxis = (t, size, view) => {
    const lo = -size * lineZoom.scale + 60;
    const hi = view - 60;
    return lo > hi ? (view - size * lineZoom.scale) / 2
      : Math.max(lo, Math.min(hi, t));
  };
  lineZoom.tx = clampAxis(lineZoom.tx, W, cw);
  lineZoom.ty = clampAxis(lineZoom.ty, H, ch);
  inner.style.transform = 'translate(' + lineZoom.tx + 'px,'
    + lineZoom.ty + 'px) scale(' + lineZoom.scale + ')';
  inner.dataset.zoomScale = lineZoom.scale.toFixed(3);
  // Counter-scale text/shapes to constant screen size.
  inner.style.setProperty('--lzc',
    String((lineZoom.fitScale || 1) / lineZoom.scale));
  container.classList.toggle('line-zoomed',
    lineZoom.scale > lineZoom.fitScale * 1.05);
  updateZoomButtons();
}
// Called at the end of every line render with the focus point
// (hub / tracked train). New selection = fit; same selection
// keeps the user's scale/pan across refreshes and tier redraws.
function fitLineViewport(focusX, focusY, focusKey, maxHeight, opts) {
  initLineZoomGestures();
  const container = document.getElementById('trackLine');
  const inner = document.getElementById('trackLineInner');
  if (!container || !inner) return;
  lineFocus = {x: focusX || 0, y: focusY || 0};
  const cw = container.clientWidth || 390;
  const W = parseFloat(inner.style.width) || cw;
  const H = parseFloat(inner.style.height) || 340;
  const maxH = maxHeight || 560;
  // Train view passes a fit floor: fitting a 23-stop route
  // whole on a phone scaled labels to ~6px (Roma->Pisa,
  // James 17:21 6 Dec 2026). Below the floor the diagram
  // instead centres on the tracked train at readable size
  // and pans/zooms; zoom-out still reaches the whole route.
  const minFit = (opts && opts.minFitScale) || 0;
  lineZoom.fitScale = Math.max(minFit,
    Math.min(1, cw / W, maxH / H));
  // Height adapts to the fitted content: no huge empty area
  // below a short diagram (same screenshot).
  const viewH = Math.max(220,
    Math.min(maxH, Math.ceil(H * lineZoom.fitScale)));
  container.style.height = viewH + 'px';
  if (lineZoom.key !== focusKey) {
    lineZoom.key = focusKey;
    lineZoom.scale = lineZoom.fitScale;
    lineZoom.tx = W * lineZoom.scale <= cw
      ? (cw - W * lineZoom.scale) / 2
      : cw / 2 - lineFocus.x * lineZoom.scale;
    lineZoom.ty = H * lineZoom.scale <= viewH
      ? (viewH - H * lineZoom.scale) / 2
      : viewH / 2 - lineFocus.y * lineZoom.scale;
    diagramZoom = 0;
  }
  applyLineTransform();
}
function lineZoomFit() {
  if (trackView !== 'line') return;
  lineZoom.key = '';  // force refit on the redraw below
  diagramZoom = 0;
  renderTrackView(trackData ? trackData.tracked : null, false,
    trackData ? trackData.others || [] : []);
}
function zoomLineTo(newScale, cx, cy) {
  const container = document.getElementById('trackLine');
  if (!container) return;
  const cw = container.clientWidth || 390;
  const ch = parseFloat(container.style.height) || container.clientHeight || 340;
  if (cx == null) {
    // Buttons zoom on the hub / tracked train when it is in
    // view, else the viewport centre.
    cx = lineFocus ? lineFocus.x * lineZoom.scale + lineZoom.tx : cw / 2;
    cy = lineFocus ? lineFocus.y * lineZoom.scale + lineZoom.ty : ch / 2;
    if (cx < 0 || cx > cw) cx = cw / 2;
    if (cy < 0 || cy > ch) cy = ch / 2;
  }
  newScale = Math.max(0.45, Math.min(3.2, newScale));
  if (Math.abs(newScale - lineZoom.scale) < 0.001) return;
  const ratio = newScale / lineZoom.scale;
  lineZoom.tx = cx - (cx - lineZoom.tx) * ratio;
  lineZoom.ty = cy - (cy - lineZoom.ty) * ratio;
  lineZoom.scale = newScale;
  const tier = lineTierForScale();
  if (tier - LOD_DEFAULT_TIER !== diagramZoom) {
    diagramZoom = tier - LOD_DEFAULT_TIER;
    // Tier change redraws with more/fewer trains+labels; the
    // transform (scale/pan/focus) is preserved by fitLineViewport.
    renderTrackView(trackData ? trackData.tracked : null, false,
      trackData ? trackData.others || [] : []);
  } else {
    applyLineTransform();
  }
}
function diagramZoomStep(delta) {
  if (trackView === 'map' && trackMap) {
    if (mapZoomFocus && validLatLon(mapZoomFocus) && trackMap.setView) {
      trackMap.setView(mapZoomFocus, trackMap.getZoom() + delta,
        {animate: false});
    } else if (delta > 0) trackMap.zoomIn();
    else trackMap.zoomOut();
    return;
  }
  // Finer steps (James 12:55: 1.4x jumps too much).
  zoomLineTo(lineZoom.scale * (delta > 0 ? 1.25 : 1 / 1.25));
}
// Pan (drag) + pinch + ctrl-wheel on the line diagram.
// touch-action:none on the container (page scrolls from
// outside the diagram); drag pans at any zoom, mouse + touch.
// Pointer capture starts only once the drag threshold is
// crossed, so a tap still clicks the station/train under it;
// a real drag suppresses the trailing click.
function initLineZoomGestures() {
  const container = document.getElementById('trackLine');
  if (!container || container.dataset.zoomGestures) return;
  container.dataset.zoomGestures = '1';
  const pointers = new Map();
  let pinchDist = 0, moved = 0, captured = false;
  container.addEventListener('pointerdown', e => {
    pointers.set(e.pointerId, {x: e.clientX, y: e.clientY});
    if (pointers.size === 1) { moved = 0; captured = false; }
    if (pointers.size === 2) {
      const pts = [...pointers.values()];
      pinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    }
  });
  container.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return;
    const prev = pointers.get(e.pointerId);
    pointers.set(e.pointerId, {x: e.clientX, y: e.clientY});
    if (pointers.size === 2) {
      const pts = [...pointers.values()];
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const rect = container.getBoundingClientRect();
      if (pinchDist > 0 && dist > 0) {
        zoomLineTo(lineZoom.scale * dist / pinchDist,
          (pts[0].x + pts[1].x) / 2 - rect.left,
          (pts[0].y + pts[1].y) / 2 - rect.top);
      }
      pinchDist = dist;
      moved += 2;
      return;
    }
    const dx = e.clientX - prev.x, dy = e.clientY - prev.y;
    moved += Math.abs(dx) + Math.abs(dy);
    if (moved > 6) {
      if (!captured && container.setPointerCapture) {
        try { container.setPointerCapture(e.pointerId); } catch (err) {}
        captured = true;
      }
      e.preventDefault();
      lineZoom.tx += dx; lineZoom.ty += dy;
      applyLineTransform();
    }
  });
  const endPointer = e => {
    pointers.delete(e.pointerId);
    if (moved > 8) suppressMarkerClickUntil = Date.now() + 400;
    pinchDist = 0;
    captured = false;
  };
  container.addEventListener('pointerup', endPointer);
  container.addEventListener('pointercancel', endPointer);
  container.addEventListener('wheel', e => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const rect = container.getBoundingClientRect();
    zoomLineTo(lineZoom.scale * (e.deltaY < 0 ? 1.08 : 1 / 1.08),
      e.clientX - rect.left, e.clientY - rect.top);
  }, {passive: false});
}
// Map LOD follows Leaflet zoom relative to the zoom the current
// route/station fitted at: default fit = tier 2 (today's
// appearance), each step in reveals the next tier, each step
// out hides the least relevant. Re-renders from data on hand —
// never a refetch, never a re-fit.
function onMapZoomEnd() {
  if (!trackMap) return;
  // A zoom the user chose (pinch, buttons, setZoom): remember
  // it, so the first station-lines render does not fit over
  // it. Zoom changes from a fit/centre do not count (see
  // mapFittingZoom).
  if (!mapFittingZoom) mapUserZoomed = true;
  // Pinch / Leaflet +/- zoom around the gesture or map centre;
  // if that pushed the subject (hub / tracked train) out of
  // view, bring it back. Only when it was visible at zoom
  // start, so zooming after deliberately panning away to
  // explore is never fought.
  if (mapFocusVisibleAtZoomStart && mapZoomFocus
      && validLatLon(mapZoomFocus) && trackMap.getBounds) {
    try {
      if (!trackMap.getBounds().contains(mapZoomFocus)) {
        trackMap.panTo(mapZoomFocus, {animate: false});
      }
    } catch (e) { /* viewless map: nothing to correct */ }
  }
  mapFocusVisibleAtZoomStart = false;
  const zoom = trackMap.getZoom();
  if (mapBaseZoom == null) mapBaseZoom = zoom;
  const tier = Math.max(0, Math.min(LOD_TIERS.length - 1,
    LOD_DEFAULT_TIER + Math.round(zoom - mapBaseZoom)));
  const stepsOut = mapBaseZoom == null ? 0
    : Math.max(0, Math.round(mapBaseZoom - zoom));
  updateZoomButtons();
  if (tier === mapLodTier && stepsOut === mapLodStepsOut) return;
  clearTimeout(mapZoomTimer);
  mapZoomTimer = setTimeout(() => {
    mapLodTier = tier;
    mapLodStepsOut = stepsOut;
    if (trackView === 'map') {
      renderTrackView(trackData ? trackData.tracked : null, false,
        trackData ? trackData.others || [] : []);
      // The network overlay is NOT re-triggered by the zoom
      // re-render itself — it used to depend entirely on the
      // map moveend handler, which a zoom that lands without a
      // movestart (or a fitBounds during render) never fires.
      scheduleNetworkOverlay();
    }
    updateZoomButtons();
  }, 80);
}
// Station-LABEL LOD for Train view: zoomed out, only the
// endpoints, branch forks, the selected station and the next
// stop get labels; one step out from default labels every
// other stop. The tracked train's own stop CIRCLES are not
// LOD-filtered at all (3876 Venezia->Trieste, 6 Dec 2026: at
// fit/low zoom the map showed only the route line — no stops,
// and with the stations toggle off none at any zoom). Own
// stops are the route; LOD and the Other-stations toggle
// filter other trains/stations and labels only.
function stationLodVisible(index, count, tier, isFork, isSelected, isNext) {
  if (tier >= LOD_DEFAULT_TIER) return true;
  if (index === 0 || index === count - 1 || isFork || isSelected || isNext) {
    return true;
  }
  return tier === 1 && index % 2 === 0;
}
// Station-graph node LOD: hub, branching stations and endpoints
// always; minor through-stops far from the hub appear as you
// zoom in (their edges stay, so routes never break).
function graphNodeLodVisible(node, tier) {
  if (tier >= LOD_DEFAULT_TIER || node.isHub || node.endpoint
      || node.degree !== 2) return true;
  return node.dist <= (tier === 0 ? 3 : 5);
}
// View/mode stickiness: a pan/pinch/scroll gesture ending on a
// marker must not select it ("screen changes completely from
// Map to train route, without selecting it" — a pinch ending
// with a finger on a train triangle flipped Station -> Train).
// Map move/zoom gestures suppress marker clicks briefly after
// they end; line-diagram dots ignore clicks that travelled.
let suppressMarkerClickUntil = 0;
function guardedMarkerClick(fn) {
  return function (event) {
    if (Date.now() < suppressMarkerClickUntil) return;
    fn(event);
  };
}
// Provider-derived names/labels reach Leaflet popups and
// tooltips, whose string content is HTML: escape them so a
// station name can never inject markup. Idempotent for
// already-escaped text (label rebinds read getContent back).
function escHtml(v) {
  return String(v == null ? '' : v)
    .replace(/&(?!(amp|lt|gt|quot|#39);)/g, '&amp;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
// A permanent station label is part of the station's tap
// target, not decoration over it: tapping "Horsham" must select
// Horsham (the label was interactive:false, so the tap fell
// through to the map — James 14:26 20 Dec 2026). Interactive
// tooltip + explicit click, deduped against the marker's own
// click when Leaflet propagates the tooltip event to it.
function stationSelectClick(marker, fn) {
  let lastAt = 0;
  const select = guardedMarkerClick(() => {
    const now = Date.now();
    if (now - lastAt < 600) return;
    lastAt = now;
    fn();
  });
  marker.on('click', select);
  return select;
}
function bindStationLabelClick(marker, select) {
  const tt = marker.getTooltip && marker.getTooltip();
  if (tt && tt.options && tt.options.permanent) tt.on('click', select);
}
function addDotClick(el, fn) {
  let downX = null, downY = null, downScroll = 0;
  el.addEventListener('pointerdown', e => {
    downX = e.clientX; downY = e.clientY;
    const c = document.getElementById('trackLine');
    downScroll = c ? c.scrollLeft : 0;
  });
  el.addEventListener('click', e => {
    if (Date.now() < suppressMarkerClickUntil) return;
    const c = document.getElementById('trackLine');
    const travelled = downX == null ? 0
      : Math.hypot(e.clientX - downX, e.clientY - downY);
    const scrolled = c ? Math.abs(c.scrollLeft - downScroll) : 0;
    downX = downY = null;
    if (travelled > 8 || scrolled > 8) return;
    fn(e);
  });
}
let trackSearchStation = null;  // station context for train-number search
let trackStationSearchResults = [];  // last station-search results
let trackSearchSeq = 0;  // unified-search race guard
// Selected station, retained independently of the selected train:
// {kind: 'station', key, name, country}. The Train/Station toggle
// switches between the two selections without discarding either.
let trackSelected = null;
let stationBoardState = null;  // boards currently held for Station view
let stationToFilter = '';
let stationFromFilter = '';

function stationKeyFor(country, station) {
  // Board lookup key for a route station. Belgium boards take the
  // station NAME (iRail), the others take the station code.
  if (country === 'be') return (station.name || '').split('/')[0].trim();
  return station.code || station.name || '';
}
function clearTrackSelection() {
  trackSelected = null;
  stationBoardState = null;
  stationLines = null;
  stationLinesKey = null;
  stationLinesSignature = null;
  stationLinesSeq++;
  stationToFilter = '';
  stationFromFilter = '';
  const d = document.getElementById('trackDetails');
  d.style.display = 'none';
  d.innerHTML = '';
}
function applyTrackModeVisibility() {
  // Labels toggle: a class on the diagram, not a re-render —
  // the permanent Leaflet tooltips and line-view label divs
  // are hidden by CSS, markers/dots/triangles untouched.
  // The station heading and board table live outside
  // #trackDiagram, so their text never goes away.
  const diagram = document.getElementById('trackDiagram');
  if (diagram) diagram.classList.toggle('hide-labels', !showLabels);
  const trainBtn = document.getElementById('trainModeBtn');
  const stationBtn = document.getElementById('stationModeBtn');
  if (trainBtn) {
    trainBtn.classList.toggle('active', trackMode === 'train');
    trainBtn.setAttribute('aria-pressed', trackMode === 'train' ? 'true' : 'false');
  }
  if (stationBtn) {
    stationBtn.classList.toggle('active', trackMode === 'station');
    stationBtn.setAttribute('aria-pressed', trackMode === 'station' ? 'true' : 'false');
  }
  // The Branches toggle is Train view only (Map + Line): the
  // station graph IS branches, so it is hidden there and the
  // setting has no effect on Station view.
  const branchesWrap = document.getElementById('showBranchesWrap');
  if (branchesWrap) {
    branchesWrap.style.display = trackMode === 'train' ? '' : 'none';
  }
  // The Other trains toggle controls the diagram only. The nearby
  // list is data, so it stays visible in Train view either way.
  document.getElementById('trackNearby').style.display =
    trackMode === 'train' && trackCurrent ? 'block' : 'none';
  // The stops list belongs to Train view; it is populated (hidden)
  // by a background route load in Station view so toggling back
  // shows it at once, with no fetch and no Loading blank.
  const stopsBox = document.getElementById('trackStops');
  const stopsList = document.getElementById('stopsList');
  if (stopsBox) {
    stopsBox.style.display = trackMode === 'train' && trackCurrent
      && stopsList && stopsList.children.length ? 'block' : 'none';
  }
  document.getElementById('trackDetails').style.display =
    trackMode === 'station' && trackSelected ? 'block' : 'none';
  const hasActiveSelection = trackMode === 'train' ? !!trackCurrent : !!trackSelected;
  document.getElementById('trackDiagram').style.display =
    hasActiveSelection ? 'block' : 'none';
  if (trackMode !== 'train') {
    document.getElementById('beDisturbances').style.display = 'none';
  }
}
// Station display name, never the raw code when a name is
// known or derivable: explicit name (search pick / hash
// stationName), a cached board payload's station_name, or the
// retained station graph's hub. Reload on a station link used
// to show "S02712" as heading + search text instead of
// "Treviso C." — the hash carried only the code, Italy boards
// echo the code as station_name, and the search box was never
// updated when a name was learned.
function knownStationName(country, key, fallback) {
  if (fallback && fallback !== key) return fallback;
  if (trackSelected && trackSelected.country === country
      && trackSelected.key === key && trackSelected.name
      && trackSelected.name !== key) {
    return trackSelected.name;
  }
  const prefix = country + ':' + key + ':';
  for (const [cacheKey, entry] of boardCache) {
    const b = entry && entry.value;
    if (cacheKey.indexOf(prefix) === 0 && b && b.station_name
        && b.station_name !== key) {
      return b.station_name;
    }
  }
  const lines = stationLinesByStation.get(country + ':' + key);
  if (lines && lines.lines && lines.lines.hub
      && lines.lines.hub.name && lines.lines.hub.name !== key) {
    return lines.lines.hub.name;
  }
  // Cold deep link (no stationName, no cache): board trains'
  // routes call at this station with its real name + code, and
  // board services name it when they start/end here. Derive
  // from either rather than showing the raw code for ever.
  for (const [, entry] of boardCache) {
    const b = entry && entry.value;
    for (const s of (b && b.services) || []) {
      if (s.origin_crs === key && s.origin && s.origin !== key) {
        return s.origin;
      }
      if (s.destination_crs === key && s.destination
          && s.destination !== key) {
        return s.destination;
      }
    }
  }
  for (const [, entry] of routeCache) {
    const r = entry && entry.value;
    for (const s of (r && r.stations) || []) {
      if (s.code === key && s.name && s.name !== key) return s.name;
    }
  }
  if (lines && lines.lines) {
    const routes = (lines.lines.lines || []).map(l => l.route)
      .concat((lines.lines.trains || []).map(t => t.route));
    for (const r of routes) {
      for (const s of (r && r.stations) || []) {
        if (s.code === key && s.name && s.name !== key) return s.name;
      }
    }
  }
  return fallback || key;
}
function renderStationHeading() {
  if (trackMode !== 'station' || !trackSelected) return;
  const title = (stationBoardState && stationBoardState.titleName)
    || trackSelected.name || trackSelected.key;
  document.getElementById('trackInfo').innerHTML =
    '<h3>' + title + '</h3><p><small>Routes in and out</small></p>';
}
function selectionKeyForTrain(country, serviceId) {
  return 'train:' + country + ':' + serviceKey(serviceId);
}
function selectionKeyForStation(country, key) {
  return 'station:' + country + ':' + key;
}
function currentSelectionKey() {
  if (trackMode === 'station' && trackSelected) {
    return selectionKeyForStation(trackSelected.country,
      trackSelected.key);
  }
  if (trackCurrent) {
    return selectionKeyForTrain(trackCurrent.country,
      trackCurrent.serviceId);
  }
  if (trackSelected) {
    return selectionKeyForStation(trackSelected.country,
      trackSelected.key);
  }
  return null;
}
// A new selection (different train/station picked via search,
// board row, stop click or the toggle's next-departure) returns
// to Live unless the replay clock was set for exactly that
// selection. Silent clear, no re-anchor: the caller is about to
// load the new selection live. Hash application is exempt — a
// shared link's replay is adopted for its selection instead.
function clearReplayUnlessFor(selectionKey) {
  if (!replay || applyingHash) return;
  if (replaySelectionKey === selectionKey) return;
  clearReplayCommit();
  replayScrub = null;
  stopReplayTimer();
  replay = null;
  replaySelectionKey = null;
  updateReplayControls();
}
// Does this route call at this station? Code/name match with
// the station's own country (merged cross-border routes carry
// per-station countries).
function routeCallsAtStation(route, station) {
  if (!route || !station) return false;
  const wanted = new Set(stationMatchKeys(
    {name: station.name, code: station.key}));
  return (route.stations || []).some(s =>
    (!s.country || s.country === station.country)
    && stationMatchKeys(s).some(k => wanted.has(k)));
}
// Retained train vs current station: true = calls there (keep
// it on toggle), false = definitely unrelated (open the next
// departure instead), null = cannot tell yet (route not loaded
// and not on the station boards).
function retainedTrainCallsAtStation(station) {
  if (!trackCurrent || !station) return false;
  if (trackData && trackData.tracked
      && serviceKey(trackData.tracked.service_id)
        === serviceKey(trackCurrent.serviceId)) {
    return routeCallsAtStation(trackData.tracked, station);
  }
  const board = stationBoardState
    && stationBoardState.key === station.key
    && stationBoardState.country === station.country
    ? stationBoardState : null;
  if (board) {
    const onBoard = [board.deps, board.arrs].some(b =>
      b && (b.services || []).some(s =>
        serviceKey(s.service_id) === serviceKey(trackCurrent.serviceId)));
    if (onBoard) return true;
    if (board.deps && board.arrs) return false;
  }
  return null;
}
function showRetainedTrain() {
  if (trackData && trackData.tracked
      && serviceKey(trackData.tracked.service_id)
        === serviceKey(trackCurrent.serviceId)) {
    updateTrackInfo(trackData.tracked, replayClockMs());
    renderStopsList(trackData.tracked, replayClockMs(), false);
    renderTrackView(trackData.tracked, false, trackData.others || []);
  } else {
    document.getElementById('trackInfo').innerHTML =
      '<p>Loading train…</p>';
  }
  // Cache-aware: fresh data renders with no fetch, stale data
  // renders instantly and refreshes in the background.
  loadRoute(false);
}
// Station -> Train toggle. The retained train is kept only if
// it actually calls at the station on screen; otherwise the
// toggle opens that station's next departure. (James at
// Treviso Centrale got 17079 Venezia -> Portogruaro, retained
// from earlier browsing, search box still saying Treviso.)
async function openTrainFromStationToggle(station) {
  const startCurrentKey = trackCurrent
    ? serviceKey(trackCurrent.serviceId) : null;
  const superseded = () => trackMode !== 'train' || !trackSelected
    || trackSelected.key !== station.key
    || (trackCurrent ? serviceKey(trackCurrent.serviceId) : null)
      !== startCurrentKey;
  const calls = retainedTrainCallsAtStation(station);
  if (calls === true) { showRetainedTrain(); return; }
  if (calls === null && trackCurrent) {
    // Route not on hand yet: load it, then decide. The station
    // boards usually settle this without waiting.
    document.getElementById('trackInfo').innerHTML =
      '<p>Loading train…</p>';
    await loadRoute(false);
    if (superseded()) return;
    if (retainedTrainCallsAtStation(station) === true) return;
  }
  // Next departure from this station, from the loaded board
  // when we have it, else fetched with a clear loading message.
  let deps = stationBoardState
    && stationBoardState.key === station.key
    && stationBoardState.country === station.country
    ? stationBoardState.deps : null;
  if (!deps) {
    document.getElementById('trackInfo').innerHTML =
      '<p>Looking for next train from ' + station.name + '…</p>';
    try {
      deps = await fetchBoard(station.country, station.key,
        'departure', 30);
    } catch (e) { deps = null; }
    if (superseded()) return;
  }
  const nowS = Date.now() / 1000;
  const upcoming = ((deps && deps.services) || [])
    .filter(s => s.service_id && !s.cancelled
      && (s.scheduled_ts == null || s.scheduled_ts >= nowS - 300))
    .sort((a, b) => (a.scheduled_ts || 0) - (b.scheduled_ts || 0));
  if (!upcoming.length) {
    document.getElementById('trackInfo').innerHTML =
      '<p>No departures from ' + station.name
      + ' right now — pick a train from the Departures list.</p>';
    document.getElementById('nearbyList').innerHTML =
      '<p>No train selected yet.</p>';
    clearTrackRender();
    return;
  }
  startTracking(countryFromServiceId(upcoming[0].service_id),
    upcoming[0].service_id,
    hintFromBoardService(upcoming[0], 'departure', station.name));
}
// The two explicit views share one diagram. Train and station
// selections are retained independently, so this toggle never
// throws away the train, its nearby list, the station boards, or
// the station graph; cached data renders immediately on the way back.
function setTrackMode(mode) {
  if (mode !== 'train' && mode !== 'station') return;
  trackMode = mode;
  applyTrackModeVisibility();
  if (mode === 'station') {
    if (trackSelected) {
      showStationDetails(trackSelected.country, trackSelected.key,
        trackSelected.name);
    } else if (trackData && trackData.tracked) {
      // No station picked yet: use the tracked train's next stop
      // (or its origin before departure) so Station is useful at once.
      const r = trackData.tracked;
      const nextName = r.next_stop && r.next_stop.name;
      const st = (r.stations || []).find(x => x.name === nextName)
        || (r.stations || [])[0];
      if (st) showStationDetails(r.country, st);
    } else {
      document.getElementById('trackInfo').innerHTML =
        '<p>Search for a station — e.g. Treviso.</p>';
      clearTrackRender();
    }
  } else if (trackSelected) {
    // Keep the retained train only if it calls at this station;
    // otherwise open the station's next departure (see
    // openTrainFromStationToggle). With no retained train at
    // all this is also the useful Train view for the station.
    openTrainFromStationToggle(trackSelected);
  } else if (trackCurrent) {
    showRetainedTrain();
  } else {
    document.getElementById('trackInfo').innerHTML =
      '<p>Search for a station or train number — e.g. Treviso, or RJ 84 Venezia.</p>';
    document.getElementById('nearbyList').innerHTML =
      '<p>No train selected yet.</p>';
    clearTrackRender();
  }
  applyTrackModeVisibility();
  updateBanner();
  maybeLoadBeDisturbances();
  updateReplayControls();
  updateHash();
  if (trackView === 'map' && trackMap) {
    setTimeout(() => trackMap.invalidateSize(), 50);
  }
}
// Retained for compatibility with the old panel close action: in
// the two-view model closing Station simply returns to Train,
// keeping the station selection for the toggle.
function closeStationPanel() {
  if (trackCurrent) { setTrackMode('train'); return; }
  clearTrackSelection();
  trackMode = 'station';
  applyTrackModeVisibility();
  document.getElementById('trackInfo').innerHTML =
    '<p>Search for a station — e.g. Treviso.</p>';
  clearTrackRender();
  updateHash();
}
function setTrackView(view) {
  trackView = view;
  document.getElementById('mapViewBtn').classList.toggle('active', view === 'map');
  document.getElementById('lineViewBtn').classList.toggle('active', view === 'line');
  document.getElementById('trackMap').style.display = view === 'map' ? 'block' : 'none';
  document.getElementById('trackLine').style.display = view === 'line' ? 'block' : 'none';
  document.getElementById('trackFallback').style.display = 'none';
  applyTrackModeVisibility();
  renderTrackView(trackData ? trackData.tracked : null, false,
    trackData ? trackData.others || [] : []);
  if (view === 'map' && trackMap) {
    trackMap.invalidateSize();
    setTimeout(() => trackMap.invalidateSize(), 50);
  }
  updateHash();
}

// Remove anything drawn for a previous train (map layers, line
// view, spread note) so a failed or superseded load can never leave
// a stale train on the map.
function clearTrackRender() {
  if (trackLayerGroup) {
    trackLayerGroup.clearLayers();
    trackLayerGroup._ferryLabel = null;
  }
  const lineInner = document.getElementById('trackLineInner');
  lineInner.innerHTML = '';
  lineInner.style.transform = '';
  lineZoom.key = '';
  document.getElementById('trackSpreadNote').style.display = 'none';
  document.getElementById('trackFallback').style.display = 'none';
  clearLodHint();
}
function startTracking(countryArg, serviceIdArg, hint) {
  const serviceId = (serviceIdArg || '').trim();
  if (!serviceId) {
    trackMode = 'train';
    applyTrackModeVisibility();
    document.getElementById('trackInfo').innerHTML =
      '<p>Search for a station or train number — e.g. Treviso, or RJ 84 Venezia.</p>';
    return;
  }
  const country = countryArg || countryFromServiceId(serviceId);
  // A pick wins over every async completion already in flight:
  // late search/board/graph renders for the previous selection
  // must not repaint over this train (end-user report 6 Dec
  // 2026: picked train showed briefly, then the diagram
  // reverted to the general all-trains diagram).
  trackSearchSeq++;
  const sameTrain = trackCurrent
    && serviceKey(trackCurrent.serviceId) === serviceKey(serviceId);
  if (!sameTrain) {
    // New train: a replay clock set for another selection does
    // not carry over (see clearReplayUnlessFor).
    clearReplayUnlessFor(selectionKeyForTrain(country, serviceId));
    // The search box must not imply the shown train belongs to
    // a typed station it may not call at: it now names the
    // train. The station context for number search is retained
    // separately (trackSearchStation).
    const searchInput = document.getElementById('trackSearchInput');
    if (searchInput && document.activeElement !== searchInput) {
      searchInput.value = trackLabel(country, serviceId);
      syncTrackSearchClear();
    }
  }
  trackMode = 'train';
  trackCurrent = {country: country, serviceId: serviceId};
  if (!sameTrain) {
    // New train: the map must centre on ITS route, whatever
    // geography a retained station/hash selection left behind.
    mapFitPendingKey = country + ':' + serviceId;
    trackRouteKey = null;
    nearbySeq++;  // abandon any in-flight nearby load for the old train
    if (nearbyCtrl) nearbyCtrl.abort();  // stop it upstream too
    nearbyCtrl = null;
    nearbyInFlightKey = null;
    nearbyFailed = false;  // a new train gets a fresh nearby attempt
    trackBranches = [];
    trackBranchKey = null;
    trackBranchSourceKey = null;
    trackBranchPendingKey = null;
    trackData = null;
  }
  // The station selection, boards and station graph are deliberately
  // retained: Station view is one toggle away, exactly as left.
  document.getElementById('trackSearchResults').innerHTML = '';
  applyTrackModeVisibility();
  if (!sameTrain && !routeCacheAny(country, serviceId)) {
    clearTrackRender();
    clearStopsList();
    document.getElementById('nearbyList').innerHTML =
      '<p>Loading other trains…</p>';
    if (hint) renderOptimisticTrainHeader(hint);
    else document.getElementById('trackInfo').innerHTML =
      '<p>Loading train…</p>';
    // Stops placeholder in its own box, replaced when the route
    // lands; nearby fills independently with its label above.
    const stopsList = document.getElementById('stopsList');
    if (stopsList) {
      stopsList.innerHTML = '<p class="loading-note">Loading stops…</p>'
        + '<div class="skeleton-row"></div>'
        + '<div class="skeleton-row"></div>';
    }
    applyTrackModeVisibility();
  }
  updateReplayControls();
  updateHash();
  updateBanner();
  maybeLoadBeDisturbances(country);
  // A past date/time in the fields means replay: start paused at
  // that time instead of loading live. (Within the last minute
  // counts as "now".) A replay already running keeps its own clock.
  const pastMs = replay ? null : replayInputsMs();
  if (pastMs != null && pastMs < Date.now() - 60000) {
    applyReplay(pastMs,
      parseInt(document.getElementById('replaySpeed').value, 10) || 1, false);
  } else {
    loadRoute(true);
  }
}
function stopTracking() {
  trackCurrent = null;
  trackData = null;
  nearbySeq++;
  if (nearbyCtrl) nearbyCtrl.abort();
  nearbyCtrl = null;
  nearbyInFlightKey = null;
  nearbyFailed = false;
  trackBranches = [];
  trackBranchKey = null;
  trackBranchSourceKey = null;
  trackBranchPendingKey = null;
  clearStopsList();
  document.getElementById('nearbyList').innerHTML =
    '<p>No train selected yet.</p>';
  if (trackSelected) {
    setTrackMode('station');
  } else {
    trackMode = 'train';
    applyTrackModeVisibility();
    document.getElementById('trackInfo').innerHTML =
      '<p>Search for a station or train number — e.g. Treviso, or RJ 84 Venezia.</p>';
    clearTrackRender();
    updateHash();
    updateBanner();
  }
}
// ------------------------------------------------------- unified search
// One box for both jobs, all four countries at once — no country
// picker and no service-ID paste box (deep links still carry ids).
//   "Venezia"          -> station results -> Station view
//   "16016"            -> train-number matches at the current
//                         station context (selected station, last
//                         picked station, or the tracked train's
//                         next stop / origin)
//   "16016 Venezia"    -> station choices for that number; picking
//   "Venezia 16016"       one searches its boards (two steps total)
// Train numbers alone are ambiguous across countries and stations,
// so a bare number with no station context asks for the station in
// the same box rather than guessing.
function parseTrackSearch(raw) {
  const q = (raw || '').trim().replace(/\s+/g, ' ');
  if (!q) return {kind: 'empty', query: q};
  const tokens = q.split(' ');
  const isTrainToken = t => /^(?:[A-Za-z]{1,4})?\d{1,6}[A-Za-z]?$/.test(t)
    || /^\d[A-Za-z]\d{2}$/.test(t)  // UK headcode shape, e.g. 1A23
    || /^\d{8}$/.test(t);  // Darwin RID, e.g. 11587640 (12 Dec 2026)
  // Category prefix as its own word: "RJ 84", "EC 36 Venezia",
  // "AVE 03303", "IC 3120", "TGV 6609 Paris". Without this the
  // category word was treated as a station query and "RJ 84"
  // failed with "No station match" (live, 6 Dec 2026).
  const CATEGORIES = ['RJ', 'EC', 'NJ', 'EN', 'IC', 'ICE', 'AVE',
    'AVLO', 'AVANT', 'TGV', 'TER', 'REX', 'IR', 'RE', 'S', 'FR',
    'LYRIA', 'OUIGO', 'INTERCITES'];
  for (let i = 0; i + 1 < tokens.length; i++) {
    if (CATEGORIES.includes(tokens[i].toUpperCase())
        && /^\d{1,6}[A-Za-z]?$/.test(tokens[i + 1])) {
      const number = tokens[i].toUpperCase() + ' '
        + tokens[i + 1].toUpperCase();
      const stationQuery = tokens
        .filter((_, j) => j !== i && j !== i + 1).join(' ');
      return {kind: 'train', query: q, number: number,
              stationQuery: stationQuery};
    }
  }
  const trainIdx = tokens.findIndex(isTrainToken);
  if (trainIdx < 0) return {kind: 'station', query: q, stationQuery: q};
  const number = tokens[trainIdx].toUpperCase();
  const stationQuery = tokens.filter((_, i) => i !== trainIdx).join(' ');
  return {kind: 'train', query: q, number: number,
          stationQuery: stationQuery};
}
function currentSearchStation() {
  if (trackSelected && trackSelected.kind === 'station') {
    return {country: trackSelected.country, key: trackSelected.key,
            name: trackSelected.name};
  }
  if (trackSearchStation) return trackSearchStation;
  if (trackData && trackData.tracked) {
    const r = trackData.tracked;
    const nextName = r.next_stop && r.next_stop.name;
    const st = (r.stations || []).find(x => x.name === nextName)
      || (r.stations || [])[0];
    if (st) return {country: r.country,
                    key: stationKeyFor(r.country, st), name: st.name};
  }
  if (trackStationSearchResults.length) {
    const s = trackStationSearchResults[0];
    return {country: s.country, key: stationKeyFor(s.country, s),
            name: s.name};
  }
  return null;
}
// Station search fans out to eight countries. It used to wait
// for ALL of them (Promise.all) before showing anything, so one
// slow source — Germany's upstream can hang to its 20s timeout —
// left a blank box under "Searching…" long after Italy had
// answered (Treviso report, 6 Dec 2026). Now: each country gets
// a 4s budget, results render as they land (fast countries
// first), already-shown results never reorder under the user's
// finger (later arrivals append below), and after 2s the box
// names the countries still being checked. Final results are
// cached per query for 10 minutes.
const SEARCH_COUNTRY_TIMEOUT_MS = 4000;
const SEARCH_SLOW_NOTE_MS = 2000;
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const stationSearchCache = new Map();
registerPersistedCache(stationSearchCache, 'search', 24);
function stationSearchNorm(v) {
  // Diacritic/apostrophe-insensitive, San/Santa/Santo/Sant folded
  // to "s" so "San Dona di Piave" ranks ViaggiaTreno's
  // abbreviated "S.dona` Di Piave-jesolo" as a prefix match.
  return String(v || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim().split(' ')
    .map(w => ['san', 'santa', 'santo', 'sant'].includes(w) ? 's' : w)
    .join(' ');
}
function rankStationResults(list, q) {
  const needle = stationSearchNorm(q);
  const rank = name => {
    const n = stationSearchNorm(name);
    if (n === needle) return 0;
    if (n.indexOf(needle) === 0) return 1;
    if (n.split(' ').some(w => w.indexOf(needle) === 0)) return 2;
    // A multi-word query that appears mid-name ("St Pancras"
    // in "London St Pancras (Intl)") is a far better hit than
    // a name that merely shares a first word — without this
    // tier it ranked the same as no match at all, so a flood
    // of weak "St..." prefix matches crowded it out entirely
    // (13 Dec 2026).
    if (n.indexOf(needle) >= 0) return 3;
    return 4;
  };
  return list.map((s, i) => ({s: s, i: i, rank: rank(s.name)}))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map(({s}) => s);
}
// onProgress(shown, pendingCountries, failedCountries) fires as
// each country lands. Resolves {results, failed} when all settle
// (or time out). `shown` only ever grows by appending.
const stationSearchRefreshing = new Set();
async function fetchStationSearchResults(q, onProgress) {
  const cacheKey = q.trim().toLowerCase();
  const hit = stationSearchCache.get(cacheKey);
  if (hit && Date.now() - hit.at < SEARCH_CACHE_TTL_MS) {
    if (onProgress) onProgress(hit.results, [], hit.failed);
    return {results: hit.results, failed: hit.failed};
  }
  if (hit && Date.now() - hit.at < PERSIST_MAX_AGE_MS) {
    // Stale-while-revalidate: yesterday's answer for this query
    // renders instantly (station lists barely change), the fresh
    // fan-out updates the cache behind it for the next search.
    if (onProgress) onProgress(hit.results, [], hit.failed);
    if (!stationSearchRefreshing.has(cacheKey)) {
      stationSearchRefreshing.add(cacheKey);
      fetchStationSearchResultsUpstream(q, null)
        .catch(() => {})
        .finally(() => stationSearchRefreshing.delete(cacheKey));
    }
    return {results: hit.results, failed: hit.failed};
  }
  return fetchStationSearchResultsUpstream(q, onProgress);
}
async function fetchStationSearchResultsUpstream(q, onProgress) {
  const cacheKey = q.trim().toLowerCase();
  const sources = [
    ['uk', '/api/stations?q=', s => ({name: s.stationName, code: s.crsCode})],
    ['it', '/api/europe/stations?country=it&q=', s => ({name: s.stationName, code: s.stationId})],
    ['be', '/api/europe/stations?country=be&q=', s => ({name: s.stationName, code: s.stationId})],
    ['de', '/api/europe/stations?country=de&q=', s => ({name: s.stationName, code: s.stationId})],
    ['at', '/api/europe/stations?country=at&q=', s => ({name: s.stationName, code: s.stationId})],
    ['es', '/api/europe/stations?country=es&q=', s => ({name: s.stationName, code: s.stationId})],
    ['fr', '/api/europe/stations?country=fr&q=', s => ({name: s.stationName, code: s.stationId})],
    ['ch', '/api/europe/stations?country=ch&q=', s => ({name: s.stationName, code: s.stationId})],
  ];
  const pending = new Set(sources.map(([c]) => c));
  const failed = [];
  const shown = [];
  const seen = new Set();
  const emit = () => {
    if (onProgress) onProgress(shown.slice(), [...pending], failed.slice());
  };
  const runSources = (list, timeoutMs) => Promise.all(list.map(
    ([country, path, mapFn]) =>
    api(path + encodeURIComponent(q), timeoutMs)
      .then(r => {
        const batch = rankStationResults(
          (r.stations || []).map(mapFn)
            .map(s => ({...s, country: country})), q);
        batch.forEach(s => {
          const k = stationSearchNorm(s.name);
          if (!k || seen.has(k)) return;
          seen.add(k);
          shown.push(s);
        });
        // Keep the best 10 by match quality across ALL
        // countries, re-ranked on every landing: a slow
        // country's exact hit must displace a fast country's
        // flood of weak prefix matches (typing "St Pancras"
        // returned only Italian "St..." stations, 13 Dec 2026:
        // ViaggiaTreno's "ST" variant floods the list while
        // Huxley's "London St Pancras (Intl)" was still in
        // flight, and the old first-come cap of 10 dropped
        // it). Progressive rendering still updates on each
        // emit, now in match order.
        const ranked = rankStationResults(shown, q).slice(0, 10);
        shown.length = 0;
        shown.push(...ranked);
        const fi = failed.indexOf(country);
        if (fi >= 0) failed.splice(fi, 1);
      })
      .catch(() => {
        if (!failed.includes(country)) failed.push(country);
      })
      .finally(() => { pending.delete(country); emit(); })));
  await runSources(sources, SEARCH_COUNTRY_TIMEOUT_MS);
  // Resilience (Ancona search timed out 3x live, 6 Dec 2026):
  // a busy server can blow the 4s/country budget for every
  // country at once. If nothing landed, retry the failed
  // countries once with a longer budget, still progressive —
  // only declare a timeout after the retry also fails. One
  // slow country never blocks results already shown.
  if (!shown.length && failed.length) {
    const retry = sources.filter(([c]) => failed.includes(c));
    retry.forEach(([c]) => pending.add(c));
    emit();
    await runSources(retry, 12000);
  }
  // Never cache a total failure: Try again must really retry.
  if (shown.length || failed.length < sources.length) {
    stationSearchCache.set(cacheKey,
      {results: shown, failed: failed, at: Date.now()});
    schedulePersistCache(stationSearchCache);
  }
  while (stationSearchCache.size > 24) {
    stationSearchCache.delete(stationSearchCache.keys().next().value);
  }
  return {results: shown, failed: failed};
}
function renderSearchMessage(text) {
  const box = document.getElementById('trackSearchResults');
  box.innerHTML = '';
  const p = document.createElement('p');
  p.className = 'loading-note';
  p.textContent = text;
  box.appendChild(p);
}
// Error in the box, in plain words, with a way to retry — never
// a blank box. Timeouts are named as timeouts.
function renderSearchError(text, retryFn) {
  const box = document.getElementById('trackSearchResults');
  box.innerHTML = '';
  const p = document.createElement('p');
  p.style.color = '#c00';
  p.textContent = text;
  box.appendChild(p);
  if (retryFn) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Try again';
    btn.addEventListener('click', retryFn);
    box.appendChild(btn);
  }
}
let trackSearchDebounce = null;
// The clear × shows whenever the search field holds text,
// whether typed or set programmatically (picked station/train).
function syncTrackSearchClear() {
  const input = document.getElementById('trackSearchInput');
  const btn = document.getElementById('trackSearchClear');
  if (input && btn) btn.style.display = input.value ? '' : 'none';
}
function clearTrackSearch() {
  if (trackSearchDebounce) {
    clearTimeout(trackSearchDebounce);
    trackSearchDebounce = null;
  }
  trackSearchSeq++;  // in-flight results must not reappear
  const input = document.getElementById('trackSearchInput');
  input.value = '';
  document.getElementById('trackSearchResults').innerHTML = '';
  trackStationSearchResults = [];
  syncTrackSearchClear();
  input.focus();
}
function trackSearchInputChanged() {
  syncTrackSearchClear();
  // Typing searches, debounced: one fan-out per pause, not one
  // per keystroke. The "Looking for…" message still appears at
  // once, so the box is never blank while typing.
  const value = document.getElementById('trackSearchInput').value.trim();
  if (value.length >= 2) {
    renderSearchMessage('Looking for “' + value + '”…');
  }
  if (trackSearchDebounce) clearTimeout(trackSearchDebounce);
  trackSearchDebounce = setTimeout(() => {
    trackSearchDebounce = null;
    trackUnifiedSearch();
  }, 250);
}
async function trackUnifiedSearch() {
  if (trackSearchDebounce) {
    clearTimeout(trackSearchDebounce);
    trackSearchDebounce = null;
  }
  const input = document.getElementById('trackSearchInput');
  const box = document.getElementById('trackSearchResults');
  const parsed = parseTrackSearch(input.value);
  const seq = ++trackSearchSeq;
  if (parsed.kind === 'empty'
      || (parsed.kind === 'station' && parsed.query.length < 2)) {
    box.innerHTML = '';
    trackStationSearchResults = [];
    return;
  }
  if (parsed.kind === 'train') {
    // James, 6 Dec 2026: "The search box is for either trains
    // or station. We don't filter one against the other. If
    // the user types in a train ID then search for that train
    // without filtering on station. If searching for the
    // station, search for just that station." Train ID =>
    // direct train lookup across countries ONLY: no station
    // search, no station boards, no selected/retained station
    // context, no fallback filtering — even if extra words
    // were typed alongside the number.
    await searchTrainDirect(parsed.number, seq);
    return;
  }
  // Clear words in the box from this instant until data lands.
  renderSearchMessage('Looking for “' + parsed.stationQuery + '”…');
  const startedAt = Date.now();
  let slowTimer = null;
  const renderResults = (results, pending, failed) => {
    if (seq !== trackSearchSeq) return;
    trackStationSearchResults = results;
    box.innerHTML = '';
    if (!results.length && pending.length) {
      renderSearchMessage('Looking for “' + parsed.stationQuery + '”…');
    }
    results.forEach(s => {
      const el = document.createElement('div');
      el.textContent = parsed.kind === 'train'
        ? 'Train ' + parsed.number + ' at ' + s.name
          + ' (' + COUNTRY_NAMES[s.country] + ')'
        : s.name + ' (' + COUNTRY_NAMES[s.country] + ')';
      el.addEventListener('click', () => {
        if (parsed.kind === 'train') {
          const station = {country: s.country,
            key: stationKeyFor(s.country, s), name: s.name};
          trackSearchStation = station;
          searchTrainNumber(parsed.number, station, ++trackSearchSeq);
        } else {
          trackPickStation(s.country, s.name, s.code, s.lat, s.lon);
        }
      });
      // Prefetch what the click will need: the station boards,
      // or the wide boards train-number search reads.
      attachPrefetch(el, () => {
        const key = stationKeyFor(s.country, s);
        if (parsed.kind === 'train') {
          queuePrefetch('wideboard:' + s.country + ':' + key, () =>
            Promise.all([
              fetchBoard(s.country, key, 'departure', 50, 30),
              fetchBoard(s.country, key, 'arrival', 50, 30)]), false);
        } else {
          prefetchStationGraph(s.country, key, s.name, false);
        }
      });
      box.appendChild(el);
    });
    // Idle: the first result is the most likely click.
    if (results.length && parsed.kind === 'station') {
      const first = results[0];
      prefetchStationGraph(first.country,
        stationKeyFor(first.country, first), first.name, true);
    }
    if (pending.length && Date.now() - startedAt >= SEARCH_SLOW_NOTE_MS) {
      const note = document.createElement('div');
      note.className = 'search-status';
      note.textContent = 'Still checking '
        + pending.map(c => COUNTRY_NAMES[c]).join(', ') + '…';
      box.appendChild(note);
    }
  };
  // Re-render once the slow threshold passes even if nothing new
  // has landed, so the still-checking note appears on time.
  slowTimer = setTimeout(() => {
    if (seq === trackSearchSeq && lastSearchProgress) {
      renderResults(lastSearchProgress.results,
        lastSearchProgress.pending, lastSearchProgress.failed);
    }
  }, SEARCH_SLOW_NOTE_MS + 50);
  let lastSearchProgress = null;
  const {results, failed} = await fetchStationSearchResults(
    parsed.stationQuery, (shown, pending, failedCountries) => {
      lastSearchProgress = {results: shown, pending: pending,
        failed: failedCountries};
      renderResults(shown, pending, failedCountries);
    });
  if (slowTimer) clearTimeout(slowTimer);
  if (seq !== trackSearchSeq) return;
  trackStationSearchResults = results;
  if (!results.length) {
    if (failed.length >= 8) {
      renderSearchError('Search timed out — no data source answered. '
        + 'Check your connection and try again.',
        () => trackUnifiedSearch());
    } else {
      renderSearchMessage('No stations matching “' + parsed.stationQuery
        + '”. Try the start of the station name, e.g. “Treviso” '
        + 'or “Venezia”, or search a train number on its own, '
        + 'e.g. “RJ 84”.');
    }
    return;
  }
  renderResults(results, [], failed);
}
function submitTrackSearch(event) {
  if (event) event.preventDefault();
  trackUnifiedSearch();
}
function trackPickStation(country, name, code, lat, lon) {
  trackSearchSeq++;  // late search renders must not repaint results
  const st = {name: name, code: code, lat: lat, lon: lon};
  trackSearchStation = {country: country,
    key: stationKeyFor(country, st), name: name};
  document.getElementById('trackSearchInput').value = name;
  syncTrackSearchClear();
  document.getElementById('trackSearchResults').innerHTML = '';
  noteSuccessfulSelection();
  showStationDetails(country, st);
}
// Direct train-number search: one /api/train-search call per
// country in parallel, matches rendered as they land. No station
// search, no station boards — the providers resolve the number
// themselves (ViaggiaTreno cercaNumeroTreno, Scotty JourneyMatch,
// iRail vehicle, SNCF/Renfe GTFS indexes).
async function searchTrainDirect(number, seq) {
  const box = document.getElementById('trackSearchResults');
  const stale = () => seq != null && seq !== trackSearchSeq;
  renderSearchMessage('Looking for train ' + number + '…');
  const cat = number.split(' ').length > 1 ? number.split(' ')[0] : '';
  // An 8-digit Darwin RID is UK-only: ask the UK first, and pass
  // the board the user is looking at as a lookup hint (the server
  // fetches it only when the RID is not already in memory — the
  // result is never filtered on the station, James 6 Dec 2026).
  const isRid = /^\d{8}$/.test(number);
  const hintStation = isRid ? currentSearchStation() : null;
  const hint = hintStation && hintStation.country === 'uk'
    ? '&station=' + encodeURIComponent(hintStation.key) : '';
  const order = isRid ? ['uk', 'it', 'at', 'be', 'fr', 'es']
    : ['RJ', 'RJX', 'NJ', 'EN', 'EC'].includes(cat)
    ? ['at', 'it', 'be', 'fr', 'es']
    : cat === 'TGV' ? ['fr', 'at', 'it', 'be', 'es']
    : ['AVE', 'AVLO', 'AVANT'].includes(cat)
    ? ['es', 'fr', 'it', 'at', 'be']
    : ['it', 'at', 'be', 'fr', 'es'];
  const found = [];
  const seen = new Set();
  // Same-train detection across providers (RJ 84, IC 1588):
  // same number + compatible category + overlapping or blank
  // route = same train (used for enrichment/grouping below).
  const trainNum = s => (String(s.uid || '').match(/\d+/) || [''])[0]
    .replace(/^0+(?=\d)/, '');
  const trainCat = s => (String(s.uid || '').match(/^[A-Za-z]+/) || [''])[0]
    .toUpperCase();
  const richness = s => (s.origin ? 2 : 0) + (s.destination ? 2 : 0)
    + (s.scheduled && s.scheduled !== '00:00' ? 2 : 0)
    + (s.delay_minutes != null ? 1 : 0) + (trainCat(s) ? 1 : 0);
  const normPlace = v => String(v || '').toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  const sameTrain = (a, b) => {
    if (!trainNum(a) || trainNum(a) !== trainNum(b)) return false;
    const ca = trainCat(a), cb = trainCat(b);
    if (ca && cb && ca !== cb) return false;
    const places = s => [normPlace(s.origin), normPlace(s.destination)]
      .filter(Boolean);
    const pa = places(a), pb = places(b);
    if (!pa.length || !pb.length) return true;
    return pa.some(x => pb.some(y => x === y
      || x.includes(y) || y.includes(x)));
  };
  // Grouped by country (James, 6 Dec 2026: "1588" flooded
  // with Austria/Belgium and the Italian train was buried).
  // Cross-country same train (RJ 84, IC 1588 Reggio->Milano):
  // enrich blanks from the richer row but KEEP each country's
  // row in its own group — never dedupe a country away.
  // Dedupe merges only within the same country group.
  const fillGaps = (dst, src) => {
    // Category only from a source row for the SAME train,
    // proven by an overlapping place BEFORE any filling —
    // never from a blank route or the typed query (regional
    // 84 Laveno->Milano Cadorna must not become "RJ 84").
    const places = s => [normPlace(s.origin),
      normPlace(s.destination)].filter(Boolean);
    const overlap = places(dst).some(x => places(src).some(y =>
      x === y || x.includes(y) || y.includes(x)));
    ['origin', 'destination', 'scheduled', 'operator'].forEach(k => {
      if ((!dst[k] || dst[k] === '00:00') && src[k]
          && src[k] !== '00:00') dst[k] = src[k];
    });
    if (dst.delay_minutes == null) {
      dst.delay_minutes = src.delay_minutes;
    }
    if (!trainCat(dst) && trainCat(src) && overlap) {
      dst.uid = src.uid;
    }
  };
  const addFound = s => {
    found.forEach(f => {
      if (sameTrain(f, s)) { fillGaps(f, s); fillGaps(s, f); }
    });
    // Within-country merge only for true duplicates (same
    // time or exact route): distinct same-number trains in
    // one country (several RJ 1588 workings) stay separate.
    const idx = found.findIndex(f => f.country === s.country
      && sameTrain(f, s)
      && ((f.scheduled && f.scheduled === s.scheduled)
        || (normPlace(f.origin) === normPlace(s.origin)
          && normPlace(f.destination)
            === normPlace(s.destination)
          && normPlace(f.origin))));
    if (idx < 0) { found.push(s); return; }
    const cur = found[idx];
    const rich = richness(s) > richness(cur) ? s : cur;
    fillGaps(rich, rich === s ? cur : s);
    found[idx] = rich;
  };
  let countryFilter = 'all';
  const expanded = new Set();
  const GROUP_ORDER = ['it', 'at', 'be', 'fr', 'es', 'ch', 'uk', 'de'];
  const catWeight = s => ({RJ: 0, RJX: 0, NJ: 0, EN: 0, EC: 0,
    ICE: 0, TGV: 0, AVE: 0, IC: 1, IR: 1, FR: 1}[trainCat(s)] ?? 2);
  const rankInCountry = s => {
    const exact = (s.uid || '').toUpperCase()
      === number.toUpperCase() ? 0
      : trainNum(s) === number.split(' ').pop()
        .replace(/^0+(?=\d)/, '') ? 1 : 2;
    // Running now: departed within the last 6h (scheduled
    // origin time) ranks ahead of later/earlier trains.
    let running = 2;
    const m = /^(\d{2}):(\d{2})$/.exec(s.scheduled || '');
    if (m) {
      const now = new Date();
      const mins = (+m[1]) * 60 + (+m[2]);
      const nowMins = now.getHours() * 60 + now.getMinutes();
      running = mins <= nowMins && nowMins - mins <= 360 ? 0
        : mins > nowMins ? 1 : 2;
    }
    return [exact, running, catWeight(s), s.scheduled || '99:99'];
  };
  const render = () => {
    if (stale() || !found.length) return;
    const groups = new Map();
    found.forEach(s => {
      if (!groups.has(s.country)) groups.set(s.country, []);
      groups.get(s.country).push(s);
    });
    groups.forEach(list => list.sort((a, b) => {
      const ra = rankInCountry(a), rb = rankInCountry(b);
      for (let i = 0; i < ra.length; i++) {
        if (ra[i] < rb[i]) return -1;
        if (ra[i] > rb[i]) return 1;
      }
      return 0;
    }));
    // Category query ("RJ 84"): the group holding the
    // exact-category train ranks first (ÖBB RJ above
    // Trenitalia regional 84), then the usual country order.
    const queryCat = cat.toUpperCase();
    const groupRank = c => {
      if (!queryCat) return 1;
      return groups.get(c).some(s => trainCat(s) === queryCat)
        ? 0 : 1;
    };
    const present = GROUP_ORDER.filter(c => groups.has(c))
      .concat([...groups.keys()].filter(c => !GROUP_ORDER.includes(c)))
      .sort((a, b) => groupRank(a) - groupRank(b));
    if (countryFilter !== 'all' && !groups.has(countryFilter)) {
      countryFilter = 'all';
    }
    box.innerHTML = '';
    if (present.length > 1) {
      const chips = document.createElement('div');
      chips.className = 'search-chips';
      ['all'].concat(present).forEach(c => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'search-chip'
          + (countryFilter === c ? ' active' : '');
        chip.dataset.country = c;
        chip.textContent = c === 'all'
          ? 'All (' + found.length + ')'
          : (COUNTRY_NAMES[c] || c) + ' (' + groups.get(c).length + ')';
        chip.addEventListener('click', () => {
          countryFilter = c;
          render();
        });
        chips.appendChild(chip);
      });
      box.appendChild(chips);
    }
    present.forEach(country => {
      if (countryFilter !== 'all' && countryFilter !== country) return;
      const list = groups.get(country);
      const head = document.createElement('div');
      head.className = 'search-group-head';
      head.dataset.country = country;
      head.textContent = (COUNTRY_NAMES[country] || country)
        + ' (' + list.length + ')';
      box.appendChild(head);
      const cap = expanded.has(country) ? list.length : 5;
      list.slice(0, cap).forEach(s => {
        const el = document.createElement('div');
        el.className = 'search-train';
        el.dataset.country = country;
        el.innerHTML = '<strong></strong> ';
        el.querySelector('strong').textContent = s.uid || number;
        const route = s.origin && s.destination
          ? s.origin + ' → ' + s.destination
          : s.destination ? '→ ' + s.destination
          : s.origin ? 'from ' + s.origin : '';
        el.appendChild(document.createTextNode(
          (s.scheduled && s.scheduled !== '00:00'
            ? s.scheduled + ' ' : '') + route
          + (s.cancelled ? ' · Cancelled'
             : s.delay_minutes != null
               ? ' · ' + delayLabel(s.delay_minutes) : '')));
        el.addEventListener('click', () => trackTrain(s.service_id, null,
          hintFromBoardService(s, 'departure', s.origin || '')));
        attachPrefetch(el, () => {
          const pc = countryFromServiceId(s.service_id);
          prefetchRoute(pc, s.service_id, false);
          prefetchNearby(pc, s.service_id);
        });
        box.appendChild(el);
      });
      if (list.length > cap) {
        const more = document.createElement('div');
        more.className = 'search-more';
        more.dataset.country = country;
        more.textContent = 'Show ' + (list.length - cap)
          + ' more ' + (COUNTRY_NAMES[country] || country) + ' trains';
        more.addEventListener('click', () => {
          expanded.add(country);
          render();
        });
        box.appendChild(more);
      }
    });
  };
  await Promise.all(order.map(country =>
    api('/api/train-search?country=' + country
        + '&q=' + encodeURIComponent(number)
        + (country === 'uk' ? hint : ''), 7000)
      .then(r => {
        (r.trains || []).forEach(s => {
          if (!s.service_id || seen.has(s.service_id)) return;
          seen.add(s.service_id);
          s.country = s.country || country;
          addFound(s);
        });
        render();
      })
      .catch(() => {})));
  if (stale() || found.length) return;
  renderSearchMessage('No train ' + number + ' found today.');
}
async function searchTrainNumber(number, station, seq) {
  const box = document.getElementById('trackSearchResults');
  const country = station.country;
  // Number search looks wider than the station boards: more rows
  // and a deep recent slice, so a train that left half an hour
  // ago is still found. (3400 departed Trieste 08:58; searched
  // 09:26 it was "No train 3400" from the station-view boards
  // alone — recent slice capped at 5 and not always returned by
  // the upstream.) The wide boards are cached under their own
  // keys, so repeat searches are instant.
  const rows = 50, recent = 30;
  const lookup = (kind, r, rec) => cacheLookup(boardCache,
    boardCacheKey(country, station.key, kind, r, rec),
    BOARD_CACHE_TTL_MS);
  const wideDep = lookup('departure', rows, recent);
  const wideArr = lookup('arrival', rows, recent);
  // Instant render from whatever is already cached: the wide
  // boards if we have them, else the station-view boards
  // (rows=30, default recent) already on screen.
  const depHit = wideDep || lookup('departure', 30);
  const arrHit = wideArr || lookup('arrival', 30);
  const stale = () => seq != null && seq !== trackSearchSeq;
  const render = (deps, arrs, final) => {
    if (stale()) return true;
    const needle = number.toLowerCase();
    // "RJ 84" must also match boards whose uid is the bare number
    // (Italy "84") — and rank the category-exact uid first.
    const numPart = needle.split(' ').pop().replace(/^0+(?=\d)/, '');
    const seen = new Set();
    const matches = [];
    const add = (board, kind) => {
      (board && board.services || []).forEach(s => {
        const uid = String(s.uid || '').toLowerCase();
        const id = String(s.service_id || '').toLowerCase();
        const uidNum = uid.split(' ').pop().replace(/^0+(?=\d)/, '');
        if (uid.indexOf(needle) < 0 && id.indexOf(needle) < 0
            && uidNum !== numPart) return;
        const key = serviceKey(s.service_id);
        if (seen.has(key)) return;
        seen.add(key);
        matches.push({service: s, kind: kind,
          exact: uid === needle ? 0 : uidNum === numPart ? 1
            : uid.indexOf(needle) === 0 ? 2 : 3});
      });
    };
    add(deps, 'departure');
    add(arrs, 'arrival');
    matches.sort((a, b) => a.exact - b.exact
      || (a.kind === b.kind ? 0 : a.kind === 'departure' ? -1 : 1)
      || String(a.service.scheduled).localeCompare(String(b.service.scheduled)));
    if (!matches.length) {
      if (final) {
        renderSearchMessage('No train ' + number + ' at ' + station.name
          + ' in the current boards — it may have left earlier'
          + ' or not run today.');
      }
      return false;
    }
    box.innerHTML = '';
    matches.slice(0, 10).forEach(m => {
      const s = m.service;
      const el = document.createElement('div');
      const where = m.kind === 'departure'
        ? s.scheduled + ' → ' + s.destination
        : s.scheduled + ' from ' + s.origin;
      el.innerHTML = '<strong></strong> ';
      el.querySelector('strong').textContent = s.uid || number;
      el.appendChild(document.createTextNode(where + ' · '
        + (s.cancelled ? 'Cancelled' : delayLabel(s.delay_minutes))));
      el.addEventListener('click', () => trackTrain(s.service_id, null,
        hintFromBoardService(s, m.kind, station.name)));
      attachPrefetch(el, () => {
        prefetchRoute(countryFromServiceId(s.service_id), s.service_id,
          false);
        prefetchNearby(countryFromServiceId(s.service_id), s.service_id);
      });
      box.appendChild(el);
    });
    if (matches.length) {
      const first = matches[0].service;
      prefetchRoute(countryFromServiceId(first.service_id),
        first.service_id, true);
    }
    return true;
  };
  // Italy fallback: a train that ORIGINATED at this station has
  // a constructible service id (origin code + number + Rome
  // date), so it can be found even when the boards' recent
  // slice misses it entirely. Today first, then yesterday
  // (overnight trains); only offered if the route really calls
  // at this station.
  const bareNumber = number.split(' ').pop();
  const italyFallback = async () => {
    if (country !== 'it' || !/^S\d+$/.test(station.key)
        || !/^\d+$/.test(bareNumber)) return false;
    const midnight = startOfZonedDayMs(
      replay ? replay.atMs : Date.now(), 'Europe/Rome');
    for (const ts of [midnight, midnight - 86400000]) {
      const id = 'IT:' + station.key + ':' + bareNumber + ':' + ts;
      try {
        const r = await fetchRoute('it', id, replayAtParam());
        if (stale()) return true;
        const stop = (r.stations || []).find(s => s.code === station.key);
        if (!stop) continue;
        box.innerHTML = '';
        const el = document.createElement('div');
        el.innerHTML = '<strong></strong> ';
        el.querySelector('strong').textContent = number;
        el.appendChild(document.createTextNode(
          (stop.scheduled || r.scheduled || '') + ' → ' + r.destination
          + ' · ' + delayLabel(r.delay_minutes)));
        el.addEventListener('click', () => trackTrain(id, null,
          {uid: number, origin: r.origin, destination: r.destination,
           scheduled: stop.scheduled || r.scheduled || '',
           expected: stop.expected || '', platform: stop.platform || '',
           delay_minutes: r.delay_minutes, cancelled: !!r.cancelled,
           operator: r.operator || '', kind: 'departure',
           stationName: station.name}));
        box.appendChild(el);
        return true;
      } catch (e) { /* not that day; try the next */ }
    }
    return false;
  };
  // Austria fallback: Nightjets from Venezia do not appear in
  // ViaggiaTreno at all, but ÖBB Scotty carries them from the
  // Italian origin. For known Italian stations Scotty knows,
  // search its board for the number too.
  const AT_KNOWN_IT_STATIONS = {S02593: '8300094', S02589: '8300093'};
  const austriaFallback = async () => {
    if (country !== 'it' || !AT_KNOWN_IT_STATIONS[station.key]
        || !/^\d+$/.test(bareNumber)) return false;
    try {
      const board = await fetchBoard('at',
        AT_KNOWN_IT_STATIONS[station.key], 'departure', 50, 30);
      if (stale()) return true;
      const hit = (board.services || []).find(s =>
        String(s.uid || '').split(' ').pop() === bareNumber);
      if (!hit) return false;
      box.innerHTML = '';
      const el = document.createElement('div');
      el.innerHTML = '<strong></strong> ';
      el.querySelector('strong').textContent = hit.uid || number;
      el.appendChild(document.createTextNode(
        hit.scheduled + ' → ' + hit.destination + ' · '
        + delayLabel(hit.delay_minutes) + ' (via ÖBB)'));
      el.addEventListener('click', () => trackTrain(hit.service_id, null,
        hintFromBoardService(hit, 'departure', station.name)));
      attachPrefetch(el, () => {
        prefetchRoute(countryFromServiceId(hit.service_id),
          hit.service_id, false);
        prefetchNearby(countryFromServiceId(hit.service_id),
          hit.service_id);
      });
      box.appendChild(el);
      return true;
    } catch (e) { return false; }
  };
  const finish = async (deps, arrs) => {
    if (render(deps, arrs, false)) return;
    if (!await italyFallback() && !await austriaFallback()) {
      render(deps, arrs, true);
    }
  };
  if (!depHit && !arrHit
      || !render(depHit && depHit.value, arrHit && arrHit.value, false)) {
    renderSearchMessage('Looking for train ' + number + ' at '
      + station.name + '…');
  }
  if (wideDep && wideDep.fresh && wideArr && wideArr.fresh) {
    await finish(wideDep.value, wideArr.value);
    return;
  }
  try {
    const [deps, arrs] = await Promise.all([
      (!wideDep || !wideDep.fresh)
        ? fetchBoard(country, station.key, 'departure', rows, recent)
            .catch(() => depHit && depHit.value)
        : Promise.resolve(wideDep.value),
      (!wideArr || !wideArr.fresh)
        ? fetchBoard(country, station.key, 'arrival', rows, recent)
            .catch(() => arrHit && arrHit.value)
        : Promise.resolve(wideArr.value),
    ]);
    await finish(deps, arrs);
  } catch (e) {
    if (!depHit && !arrHit) {
      renderSearchError('Train search failed: ' + e.message,
        () => searchTrainNumber(number, station, ++trackSearchSeq));
    }
  }
}
// Backwards-compatible name for any older harness/manual call.
async function trackSearchTrain() {
  const parsed = parseTrackSearch(
    document.getElementById('trackSearchInput').value);
  if (parsed.kind === 'train') {
    return searchTrainDirect(parsed.number, ++trackSearchSeq);
  }
  return trackUnifiedSearch();
}
function setTrackToggles() {
  showOthers = document.getElementById('showOthersToggle').checked;
  showBranches = document.getElementById('showBranchesToggle').checked;
  showStations = document.getElementById('showStationsToggle').checked;
  showLabels = document.getElementById('showLabelsToggle').checked;
  applyTrackModeVisibility();
  // Re-draw from the data already loaded — no need to re-track.
  // If the others toggle was switched back on, reload the branches.
  renderTrackView(trackData ? trackData.tracked : null, false, trackData ? trackData.others || [] : []);
  if (trackMode === 'station' && showOthers && stationBoardState
      && trackSelected && (!stationLines || !stationLines.trains)) {
    // Station view: the toggle controls trains on the graph only;
    // the route network itself always stays. Board trains are
    // normally loaded with the graph, so this only fires when
    // they are missing (e.g. an earlier compute failed).
    computeStationLines(stationBoardState.country,
      stationBoardState.key, stationBoardState.titleName,
      stationBoardState.deps, stationBoardState.arrs);
  }
  if (trackMode === 'train' && showOthers && trackData && trackCurrent) {
    // No-op when the preserved branches are already this exact
    // set; otherwise assembles from the route cache first.
    loadBranches(trackData.tracked, trackData.others || [], false);
  }
  updateHash();
}
// iRail reports how busy a Belgian train is ("low"/"medium"/"high").
// Only Belgium reports it, and only when the value is present —
// anything else shows nothing.
function occupancyLabel(occ) {
  if (occ === 'low') return ' · quiet';
  if (occ === 'medium') return ' · busy';
  if (occ === 'high') return ' · very busy';
  return '';
}
// Belgian disruptions, shown only in Train view for a Belgian train.
// Best-effort and fetched once per page load, independently of route
// and board loading — it must never block or delay them. An empty
// list or a failed fetch leaves the box hidden, with no error shown.
let beDisturbancesLoaded = false;
async function loadBeDisturbances() {
  if (beDisturbancesLoaded) return;
  beDisturbancesLoaded = true;
  const box = document.getElementById('beDisturbances');
  try {
    const r = await api('/api/europe/disturbances');
    const items = (r.disturbances || []).filter(d => d.title);
    if (!items.length) return;
    document.getElementById('beDisturbancesList').innerHTML = items.map(d =>
      '<p><strong>' + d.title + '</strong>'
      + (d.description ? '<br><small>' + d.description + '</small>' : '') + '</p>').join('');
    if (trackMode === 'train' && trackCurrent
        && trackCurrent.country === 'be') box.style.display = 'block';
  } catch (e) { /* best-effort: the box stays hidden */ }
}
function maybeLoadBeDisturbances(country) {
  const c = country || (trackCurrent && trackCurrent.country);
  const box = document.getElementById('beDisturbances');
  if (trackMode !== 'train' || c !== 'be') {
    // Not Belgium any more: hide the box. It is only ever shown for
    // Belgium, and nothing else hides it — switching back to Italy
    // used to leave it visible. Switching back to Belgium re-shows
    // it from the already-fetched list below, with no second fetch.
    box.style.display = 'none';
    return;
  }
  if (beDisturbancesLoaded) {
    if (document.getElementById('beDisturbancesList').innerHTML) box.style.display = 'block';
    return;
  }
  loadBeDisturbances();
}
// One short banner, only when UK demo data is actually the data
// on screen. A retained UK selection behind an Italian/Belgian
// view does not count, and neither does having no selection: the
// disabled tabs already read as disabled without a banner saying
// so above live European data.
function updateBanner() {
  const b = document.getElementById('banner');
  if (!b) return;
  const active = document.querySelector('.pane.active');
  const pane = active ? active.id.replace('pane-', '') : '';
  let demoOnScreen = false;
  if (pane === 'track' && trackMode === 'train' && trackCurrent
      && trackCurrent.country === 'uk') {
    demoOnScreen = ukDataSource === 'demo'
      || trackCurrent.serviceId.indexOf('DEMO-') === 0
      || !!(trackData && trackData.tracked
        && trackData.tracked.source === 'demo');
  } else if (pane === 'track' && trackMode === 'station'
      && trackSelected && trackSelected.country === 'uk') {
    const deps = stationBoardState && stationBoardState.deps;
    const arrs = stationBoardState && stationBoardState.arrs;
    demoOnScreen = ukDataSource === 'demo'
      || (deps && deps.source === 'demo')
      || (arrs && arrs.source === 'demo');
  }
  b.className = 'banner demo';
  b.textContent = demoOnScreen
    ? 'DEMO MODE — UK trains are demo data, not live.' : '';
  b.style.display = demoOnScreen ? '' : 'none';
}
function polylinePointAt(polyline, progress) {
  if (!polyline.length) return null;
  if (progress <= 0) return polyline[0];
  if (progress >= 1) return polyline[polyline.length - 1];
  let total = 0;
  const lens = [];
  for (let i = 0; i < polyline.length - 1; i++) {
    const d = Math.hypot(polyline[i + 1][0] - polyline[i][0], polyline[i + 1][1] - polyline[i][1]);
    lens.push(d); total += d;
  }
  if (total === 0) return polyline[0];
  let target = progress * total;
  for (let i = 0; i < lens.length; i++) {
    if (target <= lens[i]) {
      const f = lens[i] === 0 ? 0 : target / lens[i];
      return [polyline[i][0] + (polyline[i + 1][0] - polyline[i][0]) * f,
              polyline[i][1] + (polyline[i + 1][1] - polyline[i][1]) * f];
    }
    target -= lens[i];
  }
  return polyline[polyline.length - 1];
}
function travelledPolyline(polyline, progress) {
  const pts = [];
  let total = 0;
  const lens = [];
  for (let i = 0; i < polyline.length - 1; i++) {
    const d = Math.hypot(polyline[i + 1][0] - polyline[i][0], polyline[i + 1][1] - polyline[i][1]);
    lens.push(d); total += d;
  }
  if (total === 0) return [polyline[0]];
  let walked = 0;
  pts.push(polyline[0]);
  for (let i = 0; i < lens.length; i++) {
    const end = (walked + lens[i]) / total;
    if (end <= progress) { pts.push(polyline[i + 1]); walked += lens[i]; continue; }
    const at = polylinePointAt(polyline, progress);
    if (at) pts.push(at);
    break;
  }
  return pts;
}
// Fraction of a polyline's length at the point nearest to a
// lat/lon (the travelled overlay's end). Uses the same plain
// degree-hypot length metric as travelledPolyline, so the
// fraction it returns lands travelledPolyline exactly on the
// projected point.
function fractionAlongPolyline(polyline, lat, lon) {
  if (!polyline || polyline.length < 2 || lat == null || lon == null) return null;
  const lens = [];
  let total = 0;
  for (let i = 0; i < polyline.length - 1; i++) {
    const d = Math.hypot(polyline[i + 1][0] - polyline[i][0],
      polyline[i + 1][1] - polyline[i][1]);
    lens.push(d); total += d;
  }
  if (total === 0) return 0;
  let best = null, bestD2 = Infinity;
  for (let i = 1; i < polyline.length; i++) {
    const ax = polyline[i - 1][1], ay = polyline[i - 1][0],
      bx = polyline[i][1], by = polyline[i][0];
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    let t = len2 ? ((lon - ax) * dx + (lat - ay) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + t * dx, cy = ay + t * dy;
    const d2 = (lon - cx) * (lon - cx) + (lat - cy) * (lat - cy);
    if (d2 < bestD2) { bestD2 = d2; best = {i: i, t: t}; }
  }
  if (!best) return null;
  let walked = 0;
  for (let i = 0; i < best.i - 1; i++) walked += lens[i];
  return (walked + lens[best.i - 1] * best.t) / total;
}
// ------------------------------------------------------------- replay
// The replay clock (item 6): live = wall-clock now; replay = the
// chosen date/time advancing at speed x real time. Positions are
// computed CLIENT-side from the route's calling points (the payload
// carries expected_ts/scheduled_ts per station) + the clock, so
// playing moves the train with no refetch — routes and boards are
// only re-fetched when the user picks a new date/time or a train.
function replayClockMs() { return replay ? replay.atMs : Date.now(); }
function replayAtParam() {
  return replay ? '&at=' + encodeURIComponent(new Date(replay.atMs).toISOString()) : '';
}
// Nearby time anchoring: other trains are shown as of the tracked
// train's time, not always "now". A train departing tonight gets
// tonight's nearby trains (not this morning's); a finished train
// gets the trains around its arrival; a running train gets now.
// In replay the anchor is the replay clock. Returns epoch ms, or
// null when live and running (no anchor needed). The anchor is a
// scheduled timestamp, so it is stable across refreshes and the
// server cache can key on it. Live Darwin UK is the exception:
// its boards are live-only, so a future anchor is served by the
// server as of now (see build_nearby) and othersClockMs places
// the others at now — the anchor is still sent so the server
// knows the train has not departed yet.
function nearbyAnchorMs() {
  if (replay) return replay.atMs;
  const r = trackData && trackData.tracked;
  if (!r || !r.stations || !r.stations.length) return null;
  const sts = r.stations;
  const first = sts[0].scheduled_ts;
  const last = sts[sts.length - 1].scheduled_ts;
  const now = Date.now() / 1000;
  if (first != null && now < first - 120) return first * 1000;
  if (last != null && now > last + 120) return last * 1000;
  return null;
}
function nearbyAtParam() {
  const anchor = nearbyAnchorMs();
  return anchor ? '&at=' + encodeURIComponent(new Date(anchor).toISOString()) : '';
}
// The clock other trains' dots are placed at: the anchor when
// there is one (replay clock, or departure/arrival in live mode),
// else now — so the view and the nearby list agree. Exception:
// live Darwin UK with a not-yet-departed tracked train anchors
// at its departure time, but the others the server returns are
// the trains running NOW (live boards cannot be anchored in
// the future) — placing them at the departure time would park
// them at stations or beyond their routes. Clamp a future
// anchor to now for live UK Darwin only; anchored European
// boards genuinely are as of the anchor time and keep it.
function othersClockMs() {
  if (replay) return replay.atMs;
  const anchor = nearbyAnchorMs();
  if (anchor != null && anchor > Date.now()
      && (ukDataSource === 'darwin'
        || (trackData && trackData.tracked
          && trackData.tracked.source === 'darwin'))
      && trackCurrent && trackCurrent.country === 'uk') {
    return Date.now();
  }
  return anchor != null ? anchor : Date.now();
}
// The slider/readout use the displayed train or station's timezone
// where known (an Italian train viewed from London reads in Rome
// time, matching its station times), otherwise the user's own.
const REPLAY_TIMEZONES = {uk: 'Europe/London', it: 'Europe/Rome',
  be: 'Europe/Brussels', de: 'Europe/Berlin', at: 'Europe/Vienna',
  es: 'Europe/Madrid', fr: 'Europe/Paris',
  ch: 'Europe/Zurich'};
function replayTimeZone() {
  const country = trackMode === 'station'
    ? (trackSelected && trackSelected.country)
    : (trackCurrent && trackCurrent.country)
      || (trackSelected && trackSelected.country);
  if (country && REPLAY_TIMEZONES[country]) {
    return REPLAY_TIMEZONES[country];
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch (e) { return 'UTC'; }
}
function zonedParts(ms, timeZone) {
  const parts = {};
  new Intl.DateTimeFormat('en-GB', {timeZone: timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23'}).formatToParts(new Date(ms)).forEach(p => {
    if (p.type !== 'literal') parts[p.type] = parseInt(p.value, 10);
  });
  parts.hour = parts.hour % 24;
  return parts;
}
function timeZoneOffsetMs(ms, timeZone) {
  const p = zonedParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day,
    p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}
function zonedDateTimeToMs(year, month, day, hour, minute, second,
                           timeZone) {
  const guess = Date.UTC(year, month - 1, day,
    hour || 0, minute || 0, second || 0);
  let ms = guess - timeZoneOffsetMs(guess, timeZone);
  // Re-check at the candidate instant for DST transition days.
  ms = guess - timeZoneOffsetMs(ms, timeZone);
  return ms;
}
function startOfZonedDayMs(ms, timeZone) {
  const p = zonedParts(ms, timeZone);
  return zonedDateTimeToMs(p.year, p.month, p.day, 0, 0, 0, timeZone);
}
function sameZonedDay(aMs, bMs, timeZone) {
  const a = zonedParts(aMs, timeZone);
  const b = zonedParts(bMs, timeZone);
  return a.year === b.year && a.month === b.month && a.day === b.day;
}
function formatZonedTime(ms, timeZone, withSeconds) {
  const p = zonedParts(ms, timeZone);
  const pad = n => String(n).padStart(2, '0');
  return pad(p.hour) + ':' + pad(p.minute)
    + (withSeconds ? ':' + pad(p.second) : '');
}
function formatZonedDate(ms, timeZone) {
  return new Intl.DateTimeFormat('en-GB', {timeZone: timeZone,
    day: 'numeric', month: 'short', year: 'numeric'})
    .format(new Date(ms));
}
function selectedReplaySpeed() {
  const el = document.getElementById('replaySpeed');
  const speed = el ? parseInt(el.value, 10) : 1;
  return [1, 5, 15, 60].indexOf(speed) >= 0 ? speed : 1;
}
// What the date field holds, as a timestamp (null when no date
// is set). Jump-to is ONE date box (James, 12 Dec 2026: two
// boxes looked like a range, and the time box was redundant):
// the time of day comes from the clock already on screen — the
// replay clock when scrubbing, otherwise now — so picking a
// date jumps to that date at the current time of day, and the
// slider sets the time within the day. Read in the same
// timezone as the slider/readout.
function replayInputsMs() {
  const dateEl = document.getElementById('replayDate');
  const date = dateEl ? dateEl.value : '';
  if (!date) return null;
  const d = date.split('-').map(Number);
  if (d.length !== 3 || d.some(isNaN)) return null;
  const clockMs = replay ? replay.atMs : Date.now();
  const t = zonedParts(clockMs, replayTimeZone());
  return zonedDateTimeToMs(d[0], d[1], d[2], t.hour, t.minute,
    t.second, replayTimeZone());
}
// Replay is today-only: live Darwin/boards have no historical
// data, so a past date cannot be replayed. Show that plainly
// in the replay panel instead of silently doing nothing.
function showReplayDateNote() {
  const el = document.getElementById('replayDateNote');
  if (!el) return;
  el.textContent = 'Replay is for today only — past dates aren\u2019t available.';
  el.style.display = '';
}
function hideReplayDateNote() {
  const el = document.getElementById('replayDateNote');
  if (el) el.style.display = 'none';
}
function syncReplayInputs(ms) {
  const dateEl = document.getElementById('replayDate');
  if (!dateEl) return;
  // Never overwrite a precise jump the user is typing.
  if (document.activeElement === dateEl) return;
  const p = zonedParts(ms, replayTimeZone());
  const pad = n => String(n).padStart(2, '0');
  dateEl.value = p.year + '-' + pad(p.month) + '-' + pad(p.day);
}
// Position of a train at a clock time, mirroring the server's
// interpolation (route.py): at a station within 2 minutes of its
// expected time, else interpolated in time between the last passed
// stop and the next one. Returns the server position shape.
function positionAt(route, clockMs) {
  const sts = route.stations || [];
  if (!sts.length) return null;
  const clock = clockMs / 1000;
  const exp = s => (s.expected_ts != null ? s.expected_ts : s.scheduled_ts);
  // Unmapped stops (lat/lon null) are real calling points with
  // no invented position: coordinates come from the nearest
  // mapped stop, names/status from the stop itself.
  const coords = idx => {
    const s = sts[idx];
    if (s.lat != null && s.lon != null) return [s.lat, s.lon];
    for (let dist = 1; dist < sts.length; dist++) {
      for (const j of [idx - dist, idx + dist]) {
        if (j >= 0 && j < sts.length
            && sts[j].lat != null && sts[j].lon != null) {
          return [sts[j].lat, sts[j].lon];
        }
      }
    }
    return [null, null];
  };
  let nextIdx = -1;
  for (let i = 0; i < sts.length; i++) {
    const e = exp(sts[i]);
    if (e == null || e > clock - 120) { nextIdx = i; break; }
  }
  const n = sts.length;
  if (nextIdx === -1) {
    const s = sts[n - 1];
    const c = coords(n - 1);
    return {lat: c[0], lon: c[1], source: 'estimated', between: null,
      at_station: s.name, progress: 1, status: 'arrived'};
  }
  const nxt = sts[nextIdx];
  const t1 = exp(nxt);
  if (nextIdx === 0) {
    // Before departure, including inside the at-station window
    // around the origin time: never "running", never
    // "Next stop: <origin>".
    const c = coords(0);
    return {lat: c[0], lon: c[1], source: 'estimated', between: null,
      at_station: nxt.name, progress: 0, status: 'not yet departed'};
  }
  if (t1 != null && Math.abs(clock - t1) <= 120) {
    const c = coords(nextIdx);
    return {lat: c[0], lon: c[1], source: 'estimated', between: null,
      at_station: nxt.name, progress: n > 1 ? nextIdx / (n - 1) : 1, status: 'running'};
  }
  const prev = sts[nextIdx - 1];
  const t0 = exp(prev);
  let frac = 0.5;
  if (t0 != null && t1 != null && t1 > t0) frac = Math.max(0, Math.min(1, (clock - t0) / (t1 - t0)));
  const pc = coords(nextIdx - 1);
  const nc = coords(nextIdx);
  // Along the drawn corridor geometry, not the straight
  // station-to-station chord: the map line bends through
  // corridor hubs, and the triangle must sit ON it (arrows
  // all over the place, James 14:20).
  let lat = pc[0], lon = pc[1];
  if (pc[0] != null && nc[0] != null) {
    let hubs = [];
    try { hubs = corridorHubPoints(pc, nc); } catch (e) { hubs = []; }
    const seg = [pc].concat(hubs, [nc]);
    const at = polylinePointAt(seg, frac);
    if (at) { lat = at[0]; lon = at[1]; }
  }
  return {lat: lat, lon: lon, source: 'estimated',
    between: [prev.name, nxt.name], at_station: null,
    progress: n > 1 ? ((nextIdx - 1) + frac) / (n - 1) : 0, status: 'running'};
}
// The position to DISPLAY for a route: live mode uses the server's
// position (live for Belgium, estimated otherwise); replay always
// interpolates from the timetable at the replay clock — even for
// Belgium, whose live position is only true right now.
function displayPosition(route) {
  if (replay) {
    const p = positionAt(route, replay.atMs);
    return p || route.position;
  }
  const pos = route.position;
  if (pos && pos.source === 'estimated' && pos.between) {
    const along = positionAt(route, Date.now());
    if (along && validLatLon([along.lat, along.lon])) return along;
  }
  if (pos && validLatLon([pos.lat, pos.lon])) return pos;
  // No usable server position (missing, or lat/lon null for an
  // unmapped stretch): derive from the timetable at the live
  // clock, exactly as the header does for anchored payloads.
  // The tracked triangle must never silently vanish while the
  // header says "between X and Y" (3876, 6 Dec 2026).
  return positionAt(route, Date.now()) || pos;
}
function replayReadoutText(nowMs, timeZone) {
  if (!replay) {
    return 'Live · ' + formatZonedTime(nowMs, timeZone, true);
  }
  const datePart = sameZonedDay(replay.atMs, nowMs, timeZone)
    ? '' : formatZonedDate(replay.atMs, timeZone) + ' ';
  const state = replayScrub ? 'scrubbing'
    : replay.playing ? 'playing' : 'paused';
  return 'Replay · ' + datePart
    + formatZonedTime(replay.atMs, timeZone, true)
    + ' · ' + replay.speed + '× · ' + state;
}
function updateReplayControls() {
  const btn = document.getElementById('replayPlayBtn');
  const clockEl = document.getElementById('replayClock');
  const slider = document.getElementById('replaySlider');
  if (!btn || !clockEl || !slider) return;
  const nowMs = Date.now();
  const timeZone = replayTimeZone();
  const startMs = startOfZonedDayMs(nowMs, timeZone);
  const min = Math.floor(startMs / 1000);
  let max = Math.floor(nowMs / 1000);
  if (max <= min) max = min + 60;
  slider.min = String(min);
  slider.max = String(max);
  // One-second resolution keeps the right-hand end exactly at
  // now; keyboard steps are customised to 1/10 minutes below.
  slider.step = '1';
  if (!replayScrub) {
    const value = replay
      ? Math.max(min, Math.min(Math.floor(replay.atMs / 1000), max))
      : max;
    slider.value = String(value);
  }
  const readout = replayReadoutText(nowMs, timeZone);
  clockEl.textContent = readout;
  // Replay active must be unmissable in both views: the whole
  // panel (always rendered above the diagram) is highlighted,
  // not just the readout wording.
  const panel = document.querySelector('.replay-panel');
  if (panel) panel.classList.toggle('replay-active', !!replay);
  slider.setAttribute('aria-valuetext', readout);
  slider.dataset.mode = replayScrub ? 'scrubbing'
    : replay ? 'replay' : 'live';
  const dayEl = document.getElementById('replayDayLabel');
  if (dayEl) {
    dayEl.textContent = replay
        && !sameZonedDay(replay.atMs, nowMs, timeZone)
      ? formatZonedDate(replay.atMs, timeZone) + ' · ' + timeZone
        + ' · slider: today'
      : 'Today · ' + timeZone;
  }
  const startEl = document.getElementById('replayStartLabel');
  if (startEl) startEl.textContent = formatZonedTime(startMs, timeZone, false);
  // The slider spans the day so far: midnight to now, never
  // beyond now (James, 12 Dec 2026). The end label is the
  // literal word "Now" — the max is recomputed every tick, so
  // the label must say what the bound actually is.
  const endEl = document.getElementById('replayEndLabel');
  if (endEl) endEl.textContent = 'Now';
  btn.textContent = !replay || replay.playing ? 'Pause' : 'Play';
  btn.setAttribute('aria-label', !replay
    ? 'Pause live time' : replay.playing ? 'Pause replay' : 'Play replay');
  const liveBtn = document.getElementById('replayLiveBtn');
  if (liveBtn) {
    liveBtn.classList.toggle('active', !replay);
    liveBtn.setAttribute('aria-pressed', !replay ? 'true' : 'false');
  }
  if (replay) {
    document.getElementById('replaySpeed').value = String(replay.speed);
  }
  // The single Jump-to date box always shows the selected date:
  // today in Live mode, the replay date while replaying (James,
  // 12 Dec 2026). syncReplayInputs skips the box while the user
  // is typing in it.
  syncReplayInputs(replay ? replay.atMs : nowMs);
}
function stopReplayTimer() {
  if (replay && replay.timer) { clearInterval(replay.timer); replay.timer = null; }
}
function clearReplayCommit() {
  if (replayCommitTimer) {
    clearTimeout(replayCommitTimer);
    replayCommitTimer = null;
  }
}
function reanchorActiveView() {
  // Cache-aware in both views: fresh data renders with no fetch,
  // stale data stays on screen while it refreshes behind it.
  if (trackMode === 'station' && trackSelected) {
    showStationDetails(trackSelected.country, trackSelected.key,
      trackSelected.name);
  } else if (trackCurrent) {
    loadRoute(true);
  }
}
function refreshLivePositionsFromData() {
  // On catching up to now, move markers to live positions from
  // payloads already on hand before any background re-anchor.
  if (trackMode === 'station') {
    if (stationLines) renderTrackView(null, false, []);
  } else if (trackData && trackData.tracked) {
    updateTrackInfo(trackData.tracked, Date.now());
    renderStopsList(trackData.tracked, Date.now(), false);
    renderTrackView(trackData.tracked, false, trackData.others || []);
  }
}
// Live Train view, once a second: advance the header, stops
// and markers from the clock (see refreshPositions). Cheap:
// updateTrackInfo rewrites one small element and
// renderStopsList only flips row states when the rows exist —
// the replay tick already does this every second at 1x.
function tickLiveTrack() {
  if (replay || trackMode !== 'train'
      || !trackData || !trackData.tracked) return;
  refreshPositions();
}
function replayTick() {
  if (!replay || !replay.playing || replayScrub) return;
  replay.atMs += 1000 * replay.speed;
  if (replay.atMs >= Date.now()) {
    goLive();
    return;
  }
  updateReplayControls();
  refreshPositions();
  // Keep shared links reasonably current while playing without
  // rewriting the hash every second.
  replay.hashTicks = (replay.hashTicks || 0) + 1;
  if (replay.hashTicks % 5 === 0) updateHash();
}
function refreshPositions() {
  // Positions advance from the clock, in replay AND in live:
  // the map/line markers, the header and the stops list must
  // keep moving between payload arrivals. In live the header
  // used to show only the server position, frozen at fetch
  // time, so it sat at "London Victoria · Updated 14:58:32"
  // for ~17 minutes while 11597350 was running (12 Dec 2026)
  // — nothing re-rendered it between polls. In replay the
  // clock is replay.atMs; in live it is now.
  const clock = replay ? replay.atMs : Date.now();
  trackMapTrainMarkers.forEach(m => {
    const p = positionAt(m.route, clock);
    if (!p || p.lat == null || p.lon == null || !m.marker) return;
    // The spread offset is fixed at draw time: as the train
    // advances around a bend it carries the marker off the
    // line (11597348 0.99km off live, 12 Dec 2026). Re-snap
    // onto the route every tick so the triangle stays on it.
    const latLng = snapDisplayToRoute(
      [p.lat + m.spread[0], p.lon + m.spread[1]],
      m.route, m.route.country);
    if (m.marker.setLatLng) m.marker.setLatLng(latLng);
    if (m.marker.setIcon) m.marker.setIcon(mapTrainIcon(m.route,
      p.progress, m.isTracked, p.status === 'not yet departed'));
  });
  trackLineTrainDots.forEach(d => {
    if (!d.place) return;
    const p = d.place(clock);
    if (!p) return;
    d.el.style.left = p.x + 'px';
    d.el.style.top = p.y + 'px';
    // Rotate with the segment now being travelled (main line ->
    // diagonal connector -> branch, and the reverse). The number
    // label below is a separate element and stays upright.
    setTrainMarkerAngle(d.el, p.angleDeg, d.dirSign || 1);
    // Explicit label box (see planStationLabels): left is the
    // box edge, clamped inside the diagram at the ends — and
    // inside the visible viewport on the tick, when the
    // transform is current (see clampTrainLabelLeft).
    if (d.labelEl) {
      d.labelEl.style.left = clampTrainLabelLeft(p.x + (p.labelDx || 0),
        (d.labelWidth || 56) * lineZoomLzc(), d.width, p.x) + 'px';
      d.labelEl.style.top = (p.y + p.labelDy) + 'px';
    }
  });
  // Line train labels drift onto numbered dots (see
  // updateLineTrainLabelOverlap); map labels drift onto each
  // other (see updateTrainLabelOverlap): re-check them on every
  // position tick, not only at render time.
  updateLineTrainLabelOverlap();
  updateTrainLabelOverlap();
  const updStations = (list, isLine) => {
    const clockS = clock / 1000;
    // Next stop = first numbered (own-route) stop not yet passed,
    // in calling order — its marker gets the blue highlight, on
    // the map and the line alike, matching the Stops table row.
    // Other markers (branches, graph nodes, hub) have no number
    // and are never the next stop.
    const nextRec = list.filter(s => s.stopNumber != null).find(s => {
      const e = s.expectedTs;
      return !(e != null && e <= clockS - 120);
    });
    list.forEach(s => {
      const e = s.expectedTs;
      const passed = e != null && e <= clockS - 120;
      const isNext = s === nextRec;
      if (passed === s.passedShown && isNext === s.nextShown) return;
      s.passedShown = passed;
      s.nextShown = isNext;
      if (isLine) {
        s.el.className = 'line-dot ' + stationMarkerClass(
          {passed: passed}, s.isSel, s.isHub)
          + (s.small ? ' line-station-small' : '')
          + (s.numbered ? ' station-numbered' : '')
          + (isNext ? ' line-station-next' : '');
      } else if (s.marker && s.marker.setIcon) {
        s.marker.setIcon(mapStationIcon({passed: passed},
          s.isSel, s.isHub, s.small, s.stopNumber, isNext));
      }
    });
  };
  updStations(trackLineStationDots, true);
  updStations(trackMapStationMarkers, false);
  if (trackData) {
    updateTrackInfo(trackData.tracked, clock);
    // Passed/next in the stops list follow the replay clock.
    renderStopsList(trackData.tracked, clock, false);
  }
}
function setReplaySpeed() {
  if (replay) {
    replay.speed = selectedReplaySpeed();
    updateReplayControls();
    // Mid-scrub, the hash waits for the scrub commit on release.
    if (!replayScrub) updateHash();
  }
}
function applyReplay(atMs, speed, playing, opts) {
  opts = opts || {};
  clearReplayCommit();
  replayScrub = null;
  stopReplayTimer();
  if (!opts.forceReplay && atMs <= Date.now()
      && atMs >= Date.now() - 1500) {
    goLive();
    return;
  }
  replay = {atMs: atMs, speed: speed || selectedReplaySpeed(),
    playing: !!playing, timer: null, hashTicks: 0};
  // This clock belongs to the selection on screen now.
  replaySelectionKey = currentSelectionKey();
  document.getElementById('replaySpeed').value = String(replay.speed);
  syncReplayInputs(atMs);
  if (playing) replay.timer = setInterval(replayTick, 1000);
  updateReplayControls();
  refreshPositions();
  updateHash();
  reanchorActiveView();
}
function toggleReplayPlay() {
  if (replayScrub) {
    // Play/Pause pressed mid-scrub commits the scrub first.
    const scrub = replayScrub;
    clearReplayCommit();
    replayScrub = null;
    if (!replay || scrub.atEnd || replay.atMs >= Date.now() - 1500) {
      goLive();
      return;
    }
    replay.playing = !scrub.wasPlaying;
    if (replay.playing) replay.timer = setInterval(replayTick, 1000);
    updateReplayControls();
    updateHash();
    reanchorActiveView();
    return;
  }
  if (replay && replay.playing) {
    replay.playing = false;
    stopReplayTimer();
    updateReplayControls();
    updateHash();
    return;
  }
  if (replay) {
    replay.playing = true;
    replay.timer = setInterval(replayTick, 1000);
    updateReplayControls();
    updateHash();
    return;
  }
  const inputMs = replayInputsMs();
  if (inputMs != null && Math.abs(inputMs - Date.now()) > 1500) {
    applyReplay(inputMs, selectedReplaySpeed(), true);
    return;
  }
  // Pause in live mode freezes the displayed moment; Play then
  // resumes from there and catches up at the selected speed.
  applyReplay(Date.now(), selectedReplaySpeed(), false,
    {forceReplay: true});
}
function goLive() {
  clearReplayCommit();
  replayScrub = null;
  stopReplayTimer();
  replay = null;
  replaySelectionKey = null;
  hideReplayDateNote();
  updateReplayControls();
  refreshLivePositionsFromData();
  updateHash();
  reanchorActiveView();
}
// Changing the date field is a precise jump: it re-seeks an
// active replay (preserving play state) or enters replay paused
// at that moment. Positions move immediately; nearby/boards then
// re-anchor cache-aware in the background. Replay is today-only
// (live boards have no historical data): a past date shows a
// plain note and leaves the view alone, instead of silently
// doing nothing.
function replaySeek() {
  hideReplayDateNote();
  const atMs = replayInputsMs();
  if (atMs == null) return;
  if (atMs < startOfZonedDayMs(Date.now(), replayTimeZone())) {
    showReplayDateNote();
    syncReplayInputs(Date.now());
    return;
  }
  applyReplay(atMs, replay ? replay.speed : selectedReplaySpeed(),
    replay ? replay.playing : false);
}
// Slider scrubbing: input events are local-only. The replay clock
// and every marker/stop state follow the thumb from payloads on
// hand, with no fetch and no hash write while dragging. Release
// (change, debounced for keyboard repeats) commits once: hash +
// cache-aware re-anchor, restoring the prior play state. Scrubbing
// from live therefore stays paused on release; scrubbing while
// playing resumes playing.
function replaySliderInput() {
  const slider = document.getElementById('replaySlider');
  if (!slider) return;
  if (!replayScrub) {
    replayScrub = {wasPlaying: !!(replay && replay.playing),
      atEnd: false};
  }
  clearReplayCommit();
  stopReplayTimer();
  const nowMs = Date.now();
  const valueMs = Number(slider.value) * 1000;
  replayScrub.atEnd = Number(slider.value) >= Number(slider.max) - 1;
  if (!replay) replaySelectionKey = currentSelectionKey();
  replay = {atMs: Math.min(valueMs, nowMs),
    speed: replay ? replay.speed : selectedReplaySpeed(),
    playing: false, timer: null, hashTicks: 0};
  syncReplayInputs(replay.atMs);
  updateReplayControls();
  refreshPositions();
}
function commitReplayScrub() {
  clearReplayCommit();
  if (!replayScrub) return;
  const scrub = replayScrub;
  replayScrub = null;
  if (!replay || scrub.atEnd || replay.atMs >= Date.now() - 1500) {
    goLive();
    return;
  }
  replay.playing = scrub.wasPlaying;
  if (replay.playing) replay.timer = setInterval(replayTick, 1000);
  updateReplayControls();
  updateHash();
  reanchorActiveView();
}
function scheduleReplayCommit() {
  clearReplayCommit();
  replayCommitTimer = setTimeout(commitReplayScrub, 350);
}
function replaySliderChange() {
  if (!replayScrub) replaySliderInput();
  scheduleReplayCommit();
}
function replaySliderKeydown(event) {
  const slider = event.currentTarget;
  let value = Number(slider.value);
  const min = Number(slider.min);
  const max = Number(slider.max);
  if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
    value -= event.shiftKey ? 600 : 60;
  } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
    value += event.shiftKey ? 600 : 60;
  } else if (event.key === 'PageDown') {
    value -= event.shiftKey ? 3600 : 600;
  } else if (event.key === 'PageUp') {
    value += event.shiftKey ? 3600 : 600;
  } else if (event.key === 'Home') {
    value = min;
  } else if (event.key === 'End') {
    value = max;
  } else {
    return;
  }
  event.preventDefault();
  slider.value = String(Math.max(min, Math.min(value, max)));
  replaySliderInput();
  scheduleReplayCommit();
}
function nearbyRow(o) {
  const status = o.cancelled ? 'Cancelled' : delayLabel(o.delay_minutes);
  const next = o.next_stop ? ' · Next: <strong>' + o.next_stop.name + '</strong> ' + expectedTime(o.next_stop) : '';
  const reverse = o.direction === 'reverse';
  const match = (o.match === 'nearby' ? 'nearby' : 'same route')
    + (reverse ? ' · opposite direction' : '');
  return '<div class="nearby-row" data-service-id="'
    + String(o.service_id).replace(/"/g, '&quot;') + '">'
    + '<span class="nearby-train-icon train-marker train-triangle '
    + (reverse ? 'train-direction-left' : 'train-direction-right')
    + '" data-marker="train" data-direction="' + (reverse ? 'left' : 'right')
    + '" aria-hidden="true">'
    + trainTriangleSvg(false) + '</span>'
    + '<strong>' + o.label + '</strong> ' + o.scheduled + ' → ' + o.destination
    + ' · ' + status + ' · ' + match + next + '</div>';
}
function renderNearbyList(others) {
  // Never the tracked train itself, never a duplicate — even if
  // the payload (or a previous train's list) contains it.
  others = sanitizeOthers(others,
    trackData && trackData.tracked ? trackData.tracked.service_id : null);
  const box = document.getElementById('nearbyList');
  if (!others || !others.length) {
    box.innerHTML = '<p>No other trains on this route right now.</p>';
    return;
  }
  box.innerHTML = others.map(o => nearbyRow(o)).join('');
  const byId = {};
  others.forEach(o => { byId[o.service_id] = o; });
  box.querySelectorAll('.nearby-row').forEach(row => {
    const o = byId[row.dataset.serviceId];
    if (!o) return;
    const country = o.country || countryFromServiceId(o.service_id);
    row.addEventListener('click', () => trackTrain(o.service_id, null,
      {uid: o.label || o.uid || '', origin: o.origin || '',
       destination: o.destination || '', scheduled: o.scheduled || '',
       expected: expectedTime(o), platform: '',
       delay_minutes: o.delay_minutes, cancelled: !!o.cancelled,
       operator: o.operator || '', kind: 'departure',
       stationName: ''}));
    attachPrefetch(row, () => {
      prefetchRoute(country, o.service_id, false);
      prefetchNearby(country, o.service_id);
    });
  });
}
// "Other trains nearby" failed to load: settle on this message with a
// manual retry instead of letting the 30s refresh restart the load
// (see nearbyFailed). The button is wired with addEventListener —
// never an inline onclick: this dashboard is a Python string and
// Python eats a layer of backslashes, which has already broken an
// inline handler once.
function renderNearbyUnavailable() {
  const box = document.getElementById('nearbyList');
  box.innerHTML = '<p>Other trains unavailable right now. <button id="nearbyRetryBtn" type="button">Try again</button></p>';
  const btn = document.getElementById('nearbyRetryBtn');
  if (btn) btn.addEventListener('click', () => {
    if (!trackCurrent) return;
    if (nearbyInFlightKey) return;  // a load is already running
    nearbyFailed = false;  // manual retry clears the failure latch
    box.innerHTML = '<p>Loading other trains…</p>';
    loadNearby(trackCurrent.country + ':' + trackCurrent.serviceId, true);
  });
}
// The train info line, from the route + a clock (live now, or the
// replay clock). Short on purpose: position, status, next stop, and
// one small line saying whether the position is live or estimated.
function nextStopAt(route, clockMs) {
  const sts = route.stations || [];
  const clock = clockMs / 1000;
  for (const s of sts) {
    const e = s.expected_ts != null ? s.expected_ts : s.scheduled_ts;
    if (e == null || e > clock - 120) return {name: s.name, scheduled: s.scheduled, expected: s.expected};
  }
  return null;
}
// Progress along the leg the train is currently travelling, from
// the timetable at the clock (same interpolation as positionAt):
// fraction of the leg done and whole minutes left to the next
// stop. The header otherwise reads identically for a whole leg
// ("between A and B · Next stop: B 15:56") — on a 16-minute leg
// a user watching for two minutes sees nothing change, even
// though the 1 s tick is firing and the map triangle moves
// (11608182 Victoria -> Ramsgate, 12 Dec 2026: "Updated" also
// stayed at 15:41:45, which is expected — that is the data fetch
// time, and the poll backs off 60->240 s while the delay/status
// signature is unchanged, so it need not move for ~3 minutes).
// Shown only for estimated positions, never as live GPS.
function legProgressAt(route, clockMs) {
  const sts = route.stations || [];
  if (sts.length < 2) return null;
  const clock = clockMs / 1000;
  const exp = s => (s.expected_ts != null ? s.expected_ts : s.scheduled_ts);
  let nextIdx = -1;
  for (let i = 0; i < sts.length; i++) {
    const e = exp(sts[i]);
    if (e == null || e > clock - 120) { nextIdx = i; break; }
  }
  if (nextIdx <= 0) return null;  // not yet departed, or at a stop
  const t0 = exp(sts[nextIdx - 1]), t1 = exp(sts[nextIdx]);
  if (t0 == null || t1 == null || t1 <= t0) return null;
  if (clock <= t0 || clock >= t1) return null;
  return {frac: (clock - t0) / (t1 - t0),
    minsLeft: Math.max(0, Math.ceil((t1 - clock) / 60))};
}
function updateTrackInfo(r, clockMs) {
  if (trackMode !== 'train') return;  // station heading owns the line
  const info = document.getElementById('trackInfo');
  // A refresh-failure notice lives INSIDE #trackInfo (appended
  // by loadRoute's catch). This function rebuilds that element,
  // and the 1 s live tick calls it every second — without
  // preserving the notice it would vanish within a second of
  // appearing. Keep it while refreshes are still failing; a
  // successful load resets routeRefreshFailures to 0, and the
  // next rebuild then drops it, as before.
  const prevNotice = document.getElementById('trackRefreshError');
  // A payload built for another anchor (replay clock, departure)
  // can be on screen briefly in Live while the live payload
  // fetches behind it. Its position/status/next_stop/generated_at
  // are as of that anchor, so derive position/status/next from
  // the clock — exactly as in replay — and never present its
  // generated_at as the live "Updated" time.
  const anchoredPayload = !replay && ((r._anchorBucket
      && r._anchorBucket !== 'live')
    // A payload describing a future moment (nearby anchored to
    // tonight's departure) is not live data, whatever bucket
    // it arrived under: derive from the clock and never show
    // its generated_at as "Updated" (17079: Updated 23:09:00
    // at 11:24).
    || (r.as_of_ts != null && r.as_of_ts > Date.now() / 1000 + 120));
  const byClock = replay || anchoredPayload;
  // Live mode, estimated server position: derive it from the
  // clock, exactly as the map triangle already does
  // (displayPosition). The server position is frozen at fetch
  // time, so using it here left the header saying "at London
  // Victoria" minutes after departure (11597350, 12 Dec 2026).
  // A genuinely live position (Belgium) still uses the server's.
  const liveSource = r.position && r.position.source === 'live';
  const clockPos = byClock || !liveSource;
  const pos = clockPos ? (positionAt(r, clockMs) || r.position) : r.position;
  if (!pos) return;
  let status = clockPos ? pos.status : r.status;
  // Defensive, for payloads built before the origin-window fix:
  // at the origin with the origin as next stop is not "running".
  const firstStop = (r.stations || [])[0];
  if (status === 'running' && firstStop
      && pos.at_station === firstStop.name
      && r.next_stop && r.next_stop.name === firstStop.name) {
    status = 'not yet departed';
  }
  const livePos = !clockPos && liveSource;
  // "Updated" follows the clock on screen: in replay that is the
  // replay clock (which advances every tick), not the moment the
  // route was fetched — otherwise it freezes at the replay start.
  const updated = replay
    ? formatZonedTime(clockMs, replayTimeZone(), true)
    : anchoredPayload ? ''
    : (r.generated_at || '').slice(11, 19) || '';
  // "Updated" is when the DATA was last fetched — the position
  // above is clock-derived, so it moves even while the data
  // ages. If the data is older than 5 minutes in live mode
  // (past the 240 s poll backoff), say so plainly instead of
  // letting a stale time look fresh.
  let staleNote = '';
  if (!replay && !anchoredPayload && r.generated_at) {
    const genMs = Date.parse(r.generated_at);
    if (!Number.isNaN(genMs) && Date.now() - genMs > 300000) {
      staleNote = ' · waiting for an update';
    }
  }
  // Darwin details rebuilt from the last board row that listed
  // the train (it has dropped off its origin board, so no fresh
  // delay/expected times exist): the payload was built just now
  // and "Updated" is honest, but the TIMES are as of the last
  // board row — say so, with that row's time, instead of
  // letting the fresh "Updated" pose as live data (11600218
  // Victoria -> Littlehampton, 12 Dec 2026).
  if (!replay && !anchoredPayload && r.details_stale) {
    const asOf = (r.details_as_of || '').slice(11, 16);
    staleNote = ' · live updates unavailable — times as of '
      + (asOf || updated || '');
  }
  const delayPart = (anchoredPayload || r.delay_minutes == null) ? ''
    : ' · ' + delayLabel(r.delay_minutes);
  let head, middle;
  if (status === 'not yet departed') {
    // "Departs <origin> <time>", not "Next stop: <origin>".
    const first = (r.stations || [])[0] || {};
    const depTime = expectedTime(first) || expectedTime(r) || r.scheduled || '';
    head = 'Train is at ' + r.origin;
    middle = ' · Departs <strong>' + r.origin + '</strong> ' + depTime + delayPart;
  } else {
    const at = pos.at_station ? ('at ' + pos.at_station)
      : pos.between ? ('between ' + pos.between[0] + ' and ' + pos.between[1]) : '';
    const next = clockPos ? nextStopAt(r, clockMs) : r.next_stop;
    head = 'Train is ' + at;
    middle = ' · ' + status + delayPart
      + (next ? ' · Next stop: <strong>' + next.name + '</strong> ' + expectedTime(next)
              : ' · No further stops');
    // Visible progress along the current leg, advancing every
    // second with the tick: without it the header is word-identical
    // for the whole leg. Estimated from the timetable, not GPS.
    if (clockPos && pos.between) {
      const leg = legProgressAt(r, clockMs);
      if (leg) {
        const pct = Math.round(leg.frac * 100);
        middle += ' · about ' + pct + '% of the way there'
          + (leg.minsLeft > 0 ? ' · ~' + leg.minsLeft + ' min to go' : '');
      }
    }
  }
  info.innerHTML = '<h3>' + r.origin + ' → ' + r.destination + ' (' + r.operator + ')</h3>'
    + '<p><strong>' + head + '</strong>' + middle
    + '</p><p><small>' + (livePos ? 'Live position' : 'Estimated position')
    + (updated ? ' · Updated ' + updated : '') + staleNote
    + (r.unmapped_stops
      ? ' · ' + r.unmapped_stops + ' stop'
        + (r.unmapped_stops === 1 ? '' : 's')
        + ' not shown on the map' : '') + '</small></p>';
  if (prevNotice && routeRefreshFailures > 0) info.appendChild(prevNotice);
}
// ---------------------------------------------------------- stops list
// The tracked train's calling points, in Train view below the
// diagram: every stop in order with scheduled/expected times,
// platform where known, and the delay wording shown once (plus
// Belgium occupancy where reported). Everything comes from the
// route payload already on hand — no extra fetch — so a cached
// train renders its stops instantly and a refresh replaces them
// in place, never blanking to "Loading…" over data we have.
// Passed stops are faded, the next stop is highlighted, and
// clicking a row opens that station in Station view, exactly
// like clicking its circle on the diagram.
function clearStopsList() {
  const list = document.getElementById('stopsList');
  if (list) { list.innerHTML = ''; delete list.dataset.serviceKey; }
  const box = document.getElementById('trackStops');
  if (box) box.style.display = 'none';
}
// Per-stop delay in minutes: the payload's own figure when a
// provider supplies one, else expected minus scheduled from the
// timestamps (mirrors route.py _delay_for), else the clock
// strings with midnight wrap.
function stopDelayMinutes(s) {
  if (typeof s.delay_minutes === 'number') return s.delay_minutes;
  if (s.expected_ts != null && s.scheduled_ts != null) {
    return Math.round((s.expected_ts - s.scheduled_ts) / 60);
  }
  const mins = v => {
    if (!isClockTime(v)) return null;
    return parseInt(v.slice(0, 2), 10) * 60 + parseInt(v.slice(3, 5), 10);
  };
  const sched = mins(s.scheduled);
  const exp = mins(expectedTime(s));
  if (sched == null || exp == null) return null;
  let diff = exp - sched;
  if (diff < -720) diff += 1440;
  if (diff > 720) diff -= 1440;
  return diff;
}
// Passed/next per stop at a clock (live now, or the replay
// clock). Live merges the provider's passed flag with the
// timestamps (a cached payload ages gracefully between
// refreshes); replay follows the replay clock alone, so ticks
// and seeks move the highlight with no refetch. Next is the
// first stop not yet passed, mirroring the server and
// positionAt's 2-minute at-station window.
function stopStates(r, clockMs) {
  const clockS = clockMs / 1000;
  let nextFound = false;
  return (r.stations || []).map(s => {
    const e = s.expected_ts != null ? s.expected_ts : s.scheduled_ts;
    let passed;
    if (replay && e != null) passed = e <= clockS - 120;
    else passed = !!s.passed || (e != null && e <= clockS - 120);
    const isNext = !passed && !nextFound;
    if (isNext) nextFound = true;
    return {passed: passed, isNext: isNext};
  });
}
function stopTagText(index, count, state) {
  const parts = [];
  if (index === 0) parts.push('Origin');
  if (index === count - 1 && count > 1) parts.push('Destination');
  if (state.isNext) parts.push('Next stop');
  return parts.join(' · ');
}
// Passed/next classes and tags only — used on replay ticks so
// the rows (and any click in flight on them) are never rebuilt
// once a second.
function updateStopRowStates(r, clockMs) {
  const list = document.getElementById('stopsList');
  if (!list) return;
  const states = stopStates(r, clockMs);
  const rows = list.querySelectorAll('.stop-row');
  rows.forEach((row, i) => {
    if (i >= states.length) return;
    row.classList.toggle('stop-passed', states[i].passed);
    row.classList.toggle('stop-next', states[i].isNext);
    const tag = row.querySelector('.stop-tag');
    if (tag) {
      const text = stopTagText(i, states.length, states[i]);
      tag.textContent = text;
      tag.style.display = text ? '' : 'none';
    }
  });
}
function renderStopsList(r, clockMs, rebuild) {
  const list = document.getElementById('stopsList');
  if (!list) return;
  if (!r || !(r.stations || []).length) { clearStopsList(); return; }
  const key = serviceKey(r.service_id);
  if (!rebuild && list.dataset.serviceKey === key
      && list.querySelectorAll('.stop-row').length === r.stations.length) {
    updateStopRowStates(r, clockMs);
    applyTrackModeVisibility();
    return;
  }
  const states = stopStates(r, clockMs);
  const table = document.createElement('table');
  table.className = 'stops-table';
  const cols = document.createElement('colgroup');
  ['stops-col-num', 'stops-col-stop', 'stops-col-time', 'stops-col-time',
   'stops-col-platform', 'stops-col-status'].forEach(cls => {
    const col = document.createElement('col');
    col.className = cls;
    cols.appendChild(col);
  });
  table.appendChild(cols);
  const head = document.createElement('tr');
  ['#', 'Stop', 'Sched.', 'Exp.', 'Plat.', 'Status'].forEach(h => {
    const th = document.createElement('th');
    th.textContent = h;
    head.appendChild(th);
  });
  table.appendChild(head);
  r.stations.forEach((s, i) => {
    const row = document.createElement('tr');
    row.className = 'stop-row'
      + (states[i].passed ? ' stop-passed' : '')
      + (states[i].isNext ? ' stop-next' : '')
      + (i === 0 ? ' stop-origin' : '')
      + (i === r.stations.length - 1 && r.stations.length > 1
        ? ' stop-destination' : '');
    row.dataset.index = String(i);
    row.dataset.name = s.name || '';
    row.title = 'Show ' + (s.name || 'station') + ' in Station view';
    // "#" column: the stop's number in calling order, matching
    // the number inside its marker on the map and line diagrams
    // (James, 12 Dec 2026). Fixed by calling order — it never
    // renumbers as the train moves along the route.
    const numCell = document.createElement('td');
    numCell.className = 'stop-num';
    numCell.textContent = String(i + 1);
    row.appendChild(numCell);
    const nameCell = document.createElement('td');
    const nameSpan = document.createElement('span');
    nameSpan.className = 'stop-name';
    nameSpan.textContent = s.name || '';
    nameCell.appendChild(nameSpan);
    const tag = document.createElement('span');
    tag.className = 'stop-tag';
    const tagText = stopTagText(i, r.stations.length, states[i]);
    tag.textContent = tagText;
    tag.style.display = tagText ? '' : 'none';
    nameCell.appendChild(tag);
    row.appendChild(nameCell);
    const schedCell = document.createElement('td');
    schedCell.textContent = s.scheduled || '—';
    row.appendChild(schedCell);
    const expCell = document.createElement('td');
    expCell.className = delayClass(
      {cancelled: s.cancelled, delay_minutes: stopDelayMinutes(s)});
    expCell.textContent = expectedTime(s) || '—';
    row.appendChild(expCell);
    const platCell = document.createElement('td');
    platCell.textContent = s.platform || '—';
    row.appendChild(platCell);
    const statusCell = document.createElement('td');
    statusCell.className = expCell.className;
    statusCell.textContent = s.cancelled ? 'Cancelled'
      : delayLabel(stopDelayMinutes(s)) + occupancyLabel(s.occupancy);
    row.appendChild(statusCell);
    // Same as clicking the station's circle: Station view for
    // that station, train retained for the toggle back.
    row.addEventListener('click', () => showStationDetails(r.country, s));
    attachPrefetch(row, () => prefetchStationGraph(
      s.country && HASH_COUNTRIES.indexOf(s.country) >= 0
        ? s.country : r.country,
      stationKeyFor(s.country || r.country, s), s.name, false));
    table.appendChild(row);
  });
  list.innerHTML = '';
  list.appendChild(table);
  list.dataset.serviceKey = key;
  applyTrackModeVisibility();
}
// Render a route payload (from cache or fresh fetch) and kick off
// the other-trains load. Other trains already on hand — from the
// previous refresh of this train, or the nearby cache when
// switching back to it — are shown at once and stay up while any
// background refresh runs: the list is never blanked to "Loading…"
// over data we already have.
function renderLoadedRoute(r, fit, myKey) {
  if (!trackCurrent
      || serviceKey(trackCurrent.serviceId) !== serviceKey(r.service_id)) {
    return;  // superseded selection: never repaint over the pick
  }
  if (trackMode === 'train') updateTrackInfo(r, replayClockMs());
  // Stops come from this same payload: render them with the
  // route, from cache or fresh fetch alike, no extra request.
  renderStopsList(r, replayClockMs(), true);
  updateBanner();
  const sameTrain = trackData && trackData.tracked
    && serviceKey(trackData.tracked.service_id) === serviceKey(r.service_id);
  trackData = {tracked: r, others: sameTrain ? (trackData.others || []) : []};
  // Anchor is derivable now the tracked route is known.
  const nearbyHit = cacheLookup(nearbyCache,
    nearbyCacheKey(r.country, trackCurrent.serviceId), NEARBY_CACHE_TTL_MS);
  if (!trackData.others.length && nearbyHit) {
    trackData.others = nearbyHit.value.others || [];
  }
  const others = sanitizeOthers(trackData.others, r.service_id);
  trackData.others = others;
  if (others.length && trackMode === 'train') renderNearbyList(others);
  // Only write "Loading…" when a nearby fetch is about to start
  // and nothing is on hand: a refresh while one is already in
  // flight must leave the section alone, a refresh after a nearby
  // FAILURE must leave the settled "unavailable" message (with its
  // Try again button) alone — rewriting it to "Loading…" without
  // starting a load is exactly the oscillation that made the
  // section look stuck for ever — and a cached list (even an empty
  // one) is applied by loadNearby without a fetch.
  else if (trackMode === 'train' && !nearbyHit
      && nearbyInFlightKey !== myKey && !nearbyFailed) {
    document.getElementById('nearbyList').innerHTML = '<p>Loading other trains…</p>';
  }
  // Fit the map bounds only the first time a route loads (when the
  // tracked service changes). Refreshes of the same train, view
  // switches and dot clicks never re-fit — the user's pan/zoom is
  // respected afterwards. (trackRouteKey itself is only recorded
  // by renderTrackMap when it actually fits, so a route first
  // loaded in line view still counts as never fitted.)
  const doFit = fit && trackRouteKey !== myKey;
  renderTrackView(r, doFit, others);
  if (replay) refreshPositions();  // fades/dots by the replay clock
  if (others.length) loadBranches(r, others, false);
  // A station retained from a deep link may only be known by key;
  // enrich its name from this route without switching views. The
  // old behaviour opened a station panel beside the train; now
  // Station view is explicit and one toggle away.
  if (trackSelected && trackSelected.country === r.country) {
    const st = (r.stations || []).find(x =>
      stationKeyFor(r.country, x) === trackSelected.key
      || x.code === trackSelected.key || x.name === trackSelected.key);
    if (st && trackSelected.name === trackSelected.key) {
      trackSelected.name = st.name;
      trackSearchStation = {country: r.country,
        key: trackSelected.key, name: st.name};
      if (trackMode === 'station') renderStationHeading();
    }
  }
  updateHash();
  maybeLoadNearby(myKey);
}
// Other trains, in the background: this must never touch the
// route, its info line, or the route error. But only start one if
// none is already in flight for this train — a 30s refresh
// starting a second load would bump the sequence and discard the
// first load's reply when it lands, so with a ~22-35s Italy
// nearby call the section never resolves — and never auto-restart
// after a failure (nearbyFailed): the load would abort again at
// 45s and the section would flip between "Loading…" and
// "unavailable" for ever. A fresh cached list still applies after
// a failure (it is a previous SUCCESS, just not this attempt's).
const nearbyLastLoadAt = new Map();
function maybeLoadNearby(myKey) {
  if (nearbyInFlightKey === myKey) return;
  // Adaptive polling: nearby is expensive and changes slowly —
  // revalidate at most every NEARBY_POLL_MS (4min); the cached
  // list stays on screen meanwhile. First load always runs.
  const lastNearby = nearbyLastLoadAt.get(myKey) || 0;
  if (lastNearby && Date.now() - lastNearby < NEARBY_POLL_MS
      && cacheLookup(nearbyCache,
        nearbyCacheKey(trackCurrent.country, trackCurrent.serviceId),
        NEARBY_POLL_MS)) return;
  if (nearbyFailed) {
    const hit = cacheLookup(nearbyCache,
      nearbyCacheKey(trackCurrent.country, trackCurrent.serviceId),
      NEARBY_CACHE_TTL_MS);
    if (!hit || !hit.fresh) return;
  }
  loadNearby(myKey);
}
async function loadRoute(fit, force) {
  if (!trackCurrent) return;
  // If the user tracks a different train (or stops) while this fetch
  // is still in flight, this response is stale: discard it instead
  // of letting it overwrite the current train or re-fit the map.
  const myKey = trackCurrent.country + ':' + trackCurrent.serviceId;
  const info = document.getElementById('trackInfo');
  // Cache first: a train just seen as a branch, or tracked a
  // moment ago, renders instantly with no fetch while fresh FOR
  // THIS ANCHOR (live, or the replay minute), and renders
  // instantly + refreshes in the background while stale. A
  // payload built for a different anchor (returning to Live with
  // only the replay payload on hand, scrubbing to a new minute)
  // also renders instantly — positions/stop states recompute
  // from the clock — but always fetches the exact-anchor payload
  // behind it, so Live never settles on replay data. Only a
  // train with nothing cached waits on the network.
  const atParam = replayAtParam();
  const cached = cacheLookup(routeCache,
    routeCacheKey(trackCurrent.country, trackCurrent.serviceId, atParam),
    ROUTE_CACHE_TTL_MS)
    || routeCacheAny(trackCurrent.country, trackCurrent.serviceId);
  if (cached) {
    renderLoadedRoute(cached.value, fit, myKey);
    // Fresh cache normally means no fetch. The 30s refresh tick
    // forces one anyway: the server answers from its own
    // stale-while-revalidate cache instantly and refreshes
    // behind it, so the page never drifts a full TTL behind.
    if (cached.fresh && !cached.value._slim && !force) return;
  }
  // Refreshing over a train already on screen: keep it visible,
  // say "Updating…" instead of blanking.
  const refreshing = !!cached;
  if (refreshing) setUpdating(1);
  try {
    // Route FIRST, on its own: /api/route is the only thing the map
    // needs, and it must never wait for the other trains. Nearby
    // loads afterwards, in the background (loadNearby below).
    // Refresh over stale data on screen: cap at 12s — the
    // server SWR cache should answer instantly; a slow
    // upstream must not block the refresh cycle for 25s
    // (9584 at Roma, James 12:21). Initial load keeps 25s.
    const r = await fetchRoute(trackCurrent.country,
      trackCurrent.serviceId, atParam, refreshing ? 12000 : 25000);
    if (!trackCurrent || trackCurrent.country + ':' + trackCurrent.serviceId !== myKey) return;
    routeRefreshFailures = 0;
    notePollData(routePollSignature(r));
    renderLoadedRoute(r, fit, myKey);
    if (refreshing) setUpdating(-1);
  } catch (e) {
    if (refreshing) setUpdating(-1);
    if (!trackCurrent || trackCurrent.country + ':' + trackCurrent.serviceId !== myKey) return;
    // A failed REFRESH must not wipe the train: if a route for this
    // same service is already on screen (including a stale cached
    // one just rendered), keep it — and the other trains and the
    // details panel — and say so in the info line instead of
    // clearing the whole view for one slow cycle (a single 25s
    // timeout used to blank the map and the line diagram until the
    // next refresh recovered). The notice is one <p> re-used across
    // failures; the next successful load rebuilds the info line,
    // which removes it. Only an INITIAL load failure (no previous
    // train) wipes the render and shows the error on its own — and
    // even then the details panel is not cleared: a station panel
    // the user opened must survive a route-load failure, which used
    // to make it vanish with no error.
    const prev = (trackData && trackData.tracked
      && serviceKey(trackData.tracked.service_id)
        === serviceKey(trackCurrent.serviceId))
      ? trackData : null;
    if (prev) {
      if (trackMode !== 'train') return;
      // Single slow cycle over stale data is not an alarm:
      // amber "Updating… last update HH:MM", background retry
      // on the normal 30s tick (server SWR + backoff). Only
      // repeated failures (>=3) get a plain message. No red.
      routeRefreshFailures++;
      let notice = document.getElementById('trackRefreshError');
      if (!notice) {
        notice = document.createElement('p');
        notice.id = 'trackRefreshError';
        info.appendChild(notice);
      }
      notice.style.color = '#92400e';
      const gen = prev.tracked.generated_at || '';
      const hm = /(\d{2}:\d{2})/.exec(gen);
      notice.textContent = routeRefreshFailures >= 3
        ? 'Could not refresh — showing last update'
          + (hm ? ' ' + hm[1] : '') + '. Retrying automatically.'
        : 'Updating… last update' + (hm ? ' ' + hm[1] : '');
      return;
    }
    trackData = null;
    clearStopsList();
    if (trackMode === 'train') {
      clearTrackRender();
      info.innerHTML = '';
      const p = document.createElement('p');
      p.style.color = '#c00';
      p.textContent = 'Could not load this train: ' + e.message;
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = 'Try again';
      retry.addEventListener('click', () => loadRoute(true));
      info.appendChild(p);
      info.appendChild(retry);
      renderNearbyList([]);
    }
  }
}
// Put an other-trains list (fresh fetch or cache) on screen:
// list first, then branches. Returns false when rendering failed
// (the failure latch is set and "unavailable" is shown).
function applyNearby(others, note, myKey) {
  if (!trackCurrent) return false;
  if (myKey && trackCurrent.country + ':' + trackCurrent.serviceId
      !== myKey) return false;
  const box = document.getElementById('nearbyList');
  // Drop anything unusable before rendering: a null or
  // position-less summary would throw inside nearbyRow /
  // renderLineView and leave the section on "Loading…" — and it
  // must never reach trackData. sanitizeOthers also drops the
  // tracked train itself (Italy id aliases included) and
  // duplicates.
  others = sanitizeOthers(others || [], trackCurrent.serviceId);
  // Render FIRST, remember second: if rendering throws, the
  // section shows "unavailable" instead of staying on "Loading…"
  // with a half-remembered list that then breaks every later
  // render (view switches, station-panel re-renders). A render
  // failure latches nearbyFailed just like a fetch failure, so
  // the refresh does not restart the load and re-throw for ever.
  try {
    renderNearbyList(others);
  } catch (renderErr) {
    nearbyFailed = true;
    renderNearbyUnavailable();
    return false;
  }
  nearbyFailed = false;  // this load succeeded: refreshes may re-run it
  if (trackData) {
    trackData.others = others;
    // The list is already on screen; a map/line render failure
    // must not take it down with it.
    try { renderTrackView(trackData.tracked, false, others); } catch (e) { /* list stays */ }
    loadBranches(trackData.tracked, others, true);
  }
  // Replay for a country with no historical boards: say so once,
  // under the list, instead of pretending the list is complete.
  if (note) box.innerHTML += '<p><small>' + note + '</small></p>';
  return true;
}
let nearbyTotalOthers = 0;
async function loadNearby(myKey, force) {
  // Other trains load after the route is already on screen, and
  // independently of it. A slow or failing nearby call only affects
  // its own "Other trains nearby" section: that section shows a
  // plain message, and the tracked train, route line, station circles
  // and station panel all keep working.
  const cacheKey = nearbyCacheKey(trackCurrent.country, trackCurrent.serviceId);
  const cached = cacheLookup(nearbyCache, cacheKey, NEARBY_CACHE_TTL_MS);
  if (cached && cached.fresh && !force) {
    // Switching back to a train, or a refresh within the TTL:
    // the list is already on hand — apply it, fetch nothing.
    nearbyTotalOthers = cached.value.totalOthers || 0;
    applyNearby(cached.value.others, cached.value.note, myKey);
    return;
  }
  // Stale-while-revalidate: a stale list (revisit, reload from
  // sessionStorage) goes on screen now and refreshes behind
  // "Updating…" instead of leaving the section on "Loading…".
  const refreshingStale = !!(cached && !cached.fresh);
  if (refreshingStale) {
    nearbyTotalOthers = cached.value.totalOthers || 0;
    applyNearby(cached.value.others, cached.value.note, myKey);
    setUpdating(1);
  }
  const seq = ++nearbySeq;
  nearbyInFlightKey = myKey;
  nearbyLastLoadAt.set(myKey, Date.now());
  let myCtrl = null;
  try {
    // Anchored to the tracked train's time (replay clock, or its
    // departure/arrival when it is not currently running) so the
    // list shows the trains around it, not this morning's.
    const atParam = nearbyAtParam();
    const data = await api('/api/nearby?country=' + trackCurrent.country
      + '&serviceId=' + encodeURIComponent(trackCurrent.serviceId) + atParam, 15000,
      c => { myCtrl = c; nearbyCtrl = c; });
    if (!trackCurrent || trackCurrent.country + ':' + trackCurrent.serviceId !== myKey) return;
    if (seq !== nearbySeq) return;  // superseded by a newer nearby load
    const others = sanitizeOthers(data.others || [], trackCurrent.serviceId);
    nearbyTotalOthers = data.total_others || others.length;
    cacheStore(nearbyCache, cacheKey,
      {others: others, note: data.note || null,
       totalOthers: nearbyTotalOthers}, 24);
    // The nearby payload also carries the tracked route and (via
    // the server cache) the others' routes were built — remember
    // the tracked route payload too, it is already paid for.
    // Under THIS anchor's bucket: an anchored tracked payload
    // (replay clock, departure) must never overwrite the live
    // entry, or returning to Live renders replay data as live.
    if (data.tracked && data.tracked.stations) {
      data.tracked._anchorBucket = routeAnchorBucket(atParam);
      cacheStore(routeCache,
        routeCacheKey(trackCurrent.country, trackCurrent.serviceId, atParam),
        data.tracked, 48);
    }
    applyNearby(others, data.note, myKey);
    if (data.partial) {
      // Server returned a fast partial list and is enriching
      // behind the scenes — revalidate shortly for the full one.
      setTimeout(() => {
        if (trackCurrent
            && trackCurrent.country + ':' + trackCurrent.serviceId === myKey
            && nearbyInFlightKey !== myKey) {
          loadNearby(myKey, true);
        }
      }, 6000);
    }
  } catch (e) {
    if (!trackCurrent || trackCurrent.country + ':' + trackCurrent.serviceId !== myKey) return;
    if (seq !== nearbySeq) return;
    // Only replace the list if it never loaded any others: a failed
    // refresh must not wipe the trains already shown. When the list
    // IS replaced, latch nearbyFailed so the next refresh does not
    // auto-restart the load (see the flag's comment): the section
    // settles on "unavailable" with a manual Try again. A failed
    // refresh when others are already shown leaves the latch alone
    // — the old list stays up and the next refresh may retry, which
    // cannot produce the "Loading…" oscillation (the list is never
    // rewritten to "Loading…" while others are shown).
    if (!trackData || !(trackData.others || []).length) {
      nearbyFailed = true;
      renderNearbyUnavailable();
    }
  } finally {
    if (refreshingStale) setUpdating(-1);
    // Only clear what is still ours: a newer load for another
    // train may have taken over while this one was settling.
    if (nearbyInFlightKey === myKey) nearbyInFlightKey = null;
    if (myCtrl && nearbyCtrl === myCtrl) nearbyCtrl = null;
  }
}
// Other trains' full routes: classification (same route / branch /
// no shared station) needs each train's calling points, so they
// are loaded for up to 12 nearby trains (the LOD superset —
// zooming in reveals the extras with no refetch). Branch lines
// drawn are capped by zoom tier (5 at the default tier; see
// classifyFetched); loading all 12 means same-route trains
// beyond the branch cap still get their dot on the main line. Routes come from the client route cache when fresh —
// they were usually just on screen as branches of the previous
// train, or fetched a refresh ago — assembled synchronously so
// branches appear in the same tick as the main line; only
// missing/stale routes are fetched (in parallel, server-cached),
// and branches arrive as they load. The main line is already on
// screen — a slow branch never blocks it.
// `force` re-evaluates even when branches for this train are
// already loaded (a nearby refresh); it still respects the route
// cache, so a refresh within the TTL fetches nothing. Otherwise a
// repeat call for the same train at the same anchor is a no-op.
const BRANCH_COLORS = ['#2563eb', '#3b82f6', '#60a5fa', '#93c5fd', '#bfdbfe',
  '#1d4ed8', '#38bdf8', '#a5c8f5'];
const HUB_COLORS = ['#0b2a6b', '#1d4ed8', '#3b82f6', '#60a5fa', '#93c5fd', '#bfdbfe'];
async function loadBranches(tracked, others, force) {
  const myKey = tracked.country + ':' + tracked.service_id;
  // The anchor is part of the key: when the tracked train starts
  // running (anchor drops away) or a replay seeks, the branch SET
  // belongs to a different moment. (The route payloads themselves
  // are cached per train; positions are recomputed by clock.)
  const anchor = nearbyAnchorMs();
  const branchKey = myKey + '@' + (replay ? 'replay'
    : anchor ? String(Math.round(anchor / 1000)) : 'live');
  const list = sanitizeOthers(others || [], tracked.service_id).slice(0, 12);
  const sourceKey = branchKey + '|' + list.map(o =>
    serviceKey(o.service_id)).join(',');
  if (!showOthers) {
    // Diagram-only toggle: remember what would be drawn, but do
    // not discard branches already loaded. Turning it back on
    // then restores them in the same tick with no refetch. If a
    // refresh changes the set while off, pending != source tells
    // the toggle-on path to assemble the new set from cache.
    trackBranchPendingKey = sourceKey;
    return;
  }
  if (!force && trackBranchKey === branchKey
      && trackBranchSourceKey === sourceKey && trackBranches.length) {
    trackBranchPendingKey = null;
    return;
  }
  if (!list.length) {
    trackBranches = [];
    trackBranchKey = branchKey;
    trackBranchSourceKey = sourceKey;
    trackBranchPendingKey = null;
    return;
  }
  const stillCurrent = () => trackCurrent
    && serviceKey(trackCurrent.serviceId) === serviceKey(tracked.service_id);
  // Synchronous phase: every route already cached (fresh or stale)
  // is drawn at once — switching back to a train shows its
  // branches in the same tick, no fetch, no flicker. Fresh means
  // fresh FOR THIS ANCHOR; a payload from another anchor still
  // draws instantly (positions recompute by clock) but the
  // exact-anchor route fetches behind it.
  const branchAtParam = nearbyAtParam();
  const assembled = list.map(o => {
    const hit = cacheLookup(routeCache,
      routeCacheKey(tracked.country, o.service_id, branchAtParam),
      ROUTE_CACHE_TTL_MS)
      || routeCacheAny(tracked.country, o.service_id);
    return hit ? {route: hit.value, match: o.match, label: o.label,
                  fresh: hit.fresh} : null;
  });
  if (assembled.some(Boolean)) {
    trackBranches = assembled.filter(Boolean);
    trackBranchKey = branchKey;
    trackBranchSourceKey = sourceKey;
    trackBranchPendingKey = null;
    if (trackData && stillCurrent()) {
      renderTrackView(trackData.tracked, false, trackData.others || []);
    }
  }
  const needFetch = list.filter((o, i) => !assembled[i] || !assembled[i].fresh);
  if (!needFetch.length) {
    trackBranchKey = branchKey;
    trackBranchSourceKey = sourceKey;
    trackBranchPendingKey = null;
    return;
  }
  const results = await Promise.allSettled(needFetch.map(o =>
    fetchRoute(o.country || countryFromServiceId(o.service_id)
        || tracked.country, o.service_id, branchAtParam)));
  if (!stillCurrent()) return;
  const fetchedByKey = {};
  results.forEach((res, i) => {
    if (res.status === 'fulfilled' && res.value && res.value.stations) {
      fetchedByKey[serviceKey(needFetch[i].service_id)] = res.value;
    }
  });
  trackBranches = list.map((o, i) => {
    const route = fetchedByKey[serviceKey(o.service_id)]
      || (assembled[i] && assembled[i].route);
    return route ? {route: route, match: o.match, label: o.label} : null;
  }).filter(Boolean);
  trackBranchKey = branchKey;
  trackBranchSourceKey = sourceKey;
  trackBranchPendingKey = null;
  if (trackData) renderTrackView(trackData.tracked, false, trackData.others || []);
}
// ------------------------------------------------- station graph
// James's model for Station view, the same as Train view: ONE
// network graph, not a stack of parallel route rows. Routes
// through the hub share stations and segments — those are drawn
// once — and branch/fork where they diverge, merging where they
// join. Trains from the station's boards sit on the graph as
// orange triangles.
//
// Layout (line view): hub-centred geographic schematic, north
// up. Each kept station sits at a distance-compressed version
// of its real position relative to the hub (axis-wise tanh
// compression, so Torino/Milano/Venezia are above Roma and
// Napoli/Reggio below, east/west by longitude), then a small
// deterministic de-overlap pass separates clustered dots. The
// old BFS-layer layout (x = hops east/west, y = leaf order)
// scrambled geography — Firenze below Torino, Napoli above
// Roma — and read as clutter (James, Roma Termini screenshot
// 6 Dec 2026). Positions are pinned per hub+tier once placed,
// so progressive chunks and board refreshes never reshuffle
// existing nodes (Milano stability). Minor intermediate stops
// on long chains are pruned by tier cap (hub, endpoints,
// branching and busy/near stops first) so the graph fits a
// phone; a pruned stop's trains still interpolate along the
// compressed edge. Default tier labels only the hub, major
// endpoints and near-hub branches, collision-free; quiet
// edges fade; zooming in reveals more nodes/labels/trains.
const STATION_GRAPH_MAX_NODES = 28;
// LOD superset fetched once: 18 board trains + 8 representative
// routes. The default zoom tier draws 12 trains / 6 routes (the
// pre-LOD appearance); zooming in reveals the rest from cache.
const STATION_BOARD_TRAINS = 18;
const STATION_REP_ROUTES = 8;
function buildStationGraph(hub, lines, trains, maxNodes, tier) {
  const nodes = [];
  const alias = new Map();  // stationMatchKeys -> node id
  const nodeFor = station => {
    let node = null;
    for (const k of stationMatchKeys(station)) {
      if (alias.has(k)) { node = nodes[alias.get(k)]; break; }
    }
    if (!node) {
      node = {id: nodes.length, name: station.name || '',
        code: station.code || '', lat: station.lat, lon: station.lon,
        endpoint: false, isHub: false, degree: 0, traffic: 0,
        dist: Infinity, sx: 0, sy: 0};
      nodes.push(node);
    }
    stationMatchKeys(station).forEach(k => alias.set(k, node.id));
    if (!node.code && station.code) node.code = station.code;
    if (node.lat == null && station.lat != null) {
      node.lat = station.lat; node.lon = station.lon;
    }
    if (node.lat == null && typeof dotCoordsForStation === 'function') {
      // Unmapped in payload but seeded in dots (Melito, Bova,
      // Locri...): without this the Reggio south/east edges
      // vanished and only a dashed fan/chord showed.
      const dc = dotCoordsForStation(station, hub.country);
      if (dc) { node.lat = dc[0]; node.lon = dc[1]; }
    }
    if ((station.name || '').length > (node.name || '').length) {
      node.name = station.name;
    }
    return node;
  };
  const routeInputs = [];
  (lines || []).forEach(line => routeInputs.push(
    {route: line.route, count: line.count || 1, rep: true}));
  (trains || []).forEach(t => routeInputs.push(
    {route: t.route, count: 0, rep: false}));
  const seqFor = route => {
    const seq = [];
    (route.stations || []).forEach(s => {
      const node = nodeFor(s);
      if (!seq.length || seq[seq.length - 1].node.id !== node.id) {
        seq.push({node: node, station: s});
      }
    });
    return seq;
  };
  const seqs = routeInputs.map(input => ({...input, seq: seqFor(input.route)}));
  seqs.forEach(({route, seq, rep}) => {
    seq.forEach((x, i) => {
      x.node.dests = x.node.dests || new Set();
      x.node.dests.add(route.destination);
      x.node.dests.add(route.origin);
      // Bend nodes: a degree-2 stop where the corridor turns
      // (Foggia on Lecce->Roma, deviation 0.34deg from the
      // Bari-Benevento chord) is a real waypoint — pruning it
      // drew the northern V-bend straight Bari->Roma and its
      // label floated with no dot (Lecce leftovers).
      if (i > 0 && i < seq.length - 1) {
        const a = seq[i - 1].station, b = x.station,
          c = seq[i + 1].station;
        if (a.lat != null && b.lat != null && c.lat != null) {
          const dLat = c.lat - a.lat, dLon = c.lon - a.lon;
          const len2 = dLat * dLat + dLon * dLon || 1e-9;
          const t = ((b.lat - a.lat) * dLat
            + (b.lon - a.lon) * dLon) / len2;
          const dev = Math.hypot(b.lat - (a.lat + t * dLat),
            b.lon - (a.lon + t * dLon));
          x.node.bend = Math.max(x.node.bend || 0, dev);
        }
      }
    });
    if (rep && seq.length) {
      seq[0].node.endpoint = true;
      seq[seq.length - 1].node.endpoint = true;
    }
  });
  // The hub node: match by code/name exactly as the old hub rows
  // did, else by board key (Belgium boards take the name).
  let hubNode = null;
  for (const k of stationMatchKeys({name: hub.name, code: hub.key})) {
    if (alias.has(k)) { hubNode = nodes[alias.get(k)]; break; }
  }
  if (!hubNode) {
    hubNode = nodes.find(n =>
      stationKeyFor(hub.country, n) === hub.key) || null;
  }
  if (!hubNode) {
    hubNode = nodeFor({name: hub.name, code: hub.key});
  }
  if (hubNode.lat == null) {
    // "Venezia S. Lucia" (search) vs "Venezia S.lucia" (route):
    // a hub node with no coordinates silently broke the
    // hub-centred map fit and let far termini dictate zoom.
    const norm = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    for (const {seq} of seqs) {
      const hit = seq.find(x => x.station.lat != null
        && (x.station.code === hub.key
          || norm(x.station.name) === norm(hub.name)));
      if (hit) {
        hubNode.lat = hit.station.lat;
        hubNode.lon = hit.station.lon;
        if (!hubNode.code && hit.station.code) {
          hubNode.code = hit.station.code;
        }
        break;
      }
    }
  }
  hubNode.isHub = true;
  hubNode.name = hub.name || hubNode.name;
  if (!hubNode.code && hub.key) hubNode.code = hub.key;

  // Full graph edges (for degree / distance / pruning decisions).
  const fullEdges = new Map();
  const edgeKey = (a, b) => a < b ? a + '-' + b : b + '-' + a;
  seqs.forEach(({route, seq, count, rep}) => {
    const seen = new Set();
    for (let i = 1; i < seq.length; i++) {
      const a = seq[i - 1].node.id, b = seq[i].node.id;
      const k = edgeKey(a, b);
      if (seen.has(k)) continue;
      seen.add(k);
      let e = fullEdges.get(k);
      if (!e) {
        e = {a: Math.min(a, b), b: Math.max(a, b),
             repCount: 0, trainCount: 0, routes: new Set()};
        fullEdges.set(k, e);
      }
      if (rep) e.repCount += count; else e.trainCount += 1;
      e.routes.add(route.origin + ' → ' + route.destination);
    }
  });
  const adjacency = new Map(nodes.map(n => [n.id, []]));
  fullEdges.forEach(e => {
    adjacency.get(e.a).push(e.b);
    adjacency.get(e.b).push(e.a);
    const traffic = e.repCount || 1;
    nodes[e.a].traffic += traffic;
    nodes[e.b].traffic += traffic;
  });
  nodes.forEach(n => { n.degree = adjacency.get(n.id).length; });
  // BFS distances from the hub over the full graph.
  const bfs = adj => {
    const dist = new Map([[hubNode.id, 0]]);
    const parent = new Map();
    const queue = [hubNode.id];
    while (queue.length) {
      const id = queue.shift();
      (adj.get(id) || []).forEach(next => {
        if (dist.has(next)) return;
        dist.set(next, dist.get(id) + 1);
        parent.set(next, id);
        queue.push(next);
      });
    }
    return {dist: dist, parent: parent};
  };
  const full = bfs(adjacency);
  nodes.forEach(n => {
    n.dist = full.dist.has(n.id) ? full.dist.get(n.id) : Infinity;
  });

  // Prune to the tier cap by importance: hub first, then
  // endpoints, branching stations, near-hub and busy stops.
  // (Mandatory-keep used to blow through the cap at dense
  // hubs, which is half the Roma clutter.)
  const cap = maxNodes || STATION_GRAPH_MAX_NODES;
  const keepScore = n => (n.endpoint ? 50 : 0)
    + (n.degree !== 2 ? 30 : 0) + (n.dist <= 2 ? 20 : 0)
    + Math.min(20, n.traffic || 0) + (n.lat != null ? 5 : 0)
    - (isFinite(n.dist) ? n.dist * 2 : 40);
  // Corridor spines only at default tier (Venezia Mestre
  // 12:58 "this is a mess": every local stop drawn, zigzag
  // branches): hub + endpoints + junctions + immediate
  // neighbours; intermediate degree-2 stops appear on zoom.
  const t = tier == null ? LOD_DEFAULT_TIER : tier;
  const eligible = n => {
    if (!isFinite(n.dist)) return false;
    if (n.endpoint || n.degree !== 2) return true;
    if (t >= 4) return true;
    if (t === 3) return n.dist <= 3 || (n.traffic || 0) >= 4;
    // Spines only, plus corridor waypoints many destinations
    // pass through (Firenze/Bologna on Roma north spine) and
    // bend nodes where the corridor turns (Foggia).
    return (n.dests && n.dests.size >= 4) || (n.bend || 0) >= 0.18;
  };
  const kept = new Set([hubNode.id]);
  nodes.filter(n => !n.isHub && eligible(n))
    .sort((a, b) => keepScore(b) - keepScore(a) || a.id - b.id)
    .forEach(n => { if (kept.size < cap) kept.add(n.id); });
  // Hub isolated (name/code mismatch with route stations —
  // Ancona hub-only): never prune everything; keep the
  // network by importance so routes still draw.
  if (kept.size <= 1 && nodes.length > 1) {
    nodes.filter(n => !n.isHub)
      .sort((a, b) => keepScore(b) - keepScore(a) || a.id - b.id)
      .forEach(n => { if (kept.size < cap) kept.add(n.id); });
  }

  // Compressed edges between kept stations, remembering the
  // pruned stops in between (for the map polyline and for train
  // interpolation). Traffic is the representative-line count
  // through the segment; a segment only a board train uses
  // counts as 1.
  const edges = new Map();
  seqs.forEach(({route, seq, count, rep}) => {
    const keptSeq = seq.map((item, i) => ({...item, idx: i}))
      .filter(item => kept.has(item.node.id));
    const seen = new Set();
    for (let i = 1; i < keptSeq.length; i++) {
      const from = keptSeq[i - 1], to = keptSeq[i];
      const k = edgeKey(from.node.id, to.node.id);
      if (seen.has(k)) continue;
      seen.add(k);
      let e = edges.get(k);
      if (!e) {
        e = {a: Math.min(from.node.id, to.node.id),
             b: Math.max(from.node.id, to.node.id),
             repCount: 0, trainCount: 0, routes: new Set(),
             via: []};
        edges.set(k, e);
      }
      if (rep) e.repCount += count; else e.trainCount += 1;
      e.routes.add(route.origin + ' → ' + route.destination);
      const via = seq.slice(from.idx + 1, to.idx).map(x => x.station);
      if (via.length > e.via.length) {
        e.via = e.a === from.node.id ? via : via.slice().reverse();
      }
    }
  });
  // Cross-route via: a fast train and a stopping train can
  // share two kept stations while only one of them calls in
  // between (Horsham→Barnham: the Portsmouth fast train calls
  // at neither, the Bognor stopper at Christs Hospital,
  // Billingshurst, Pulborough, Amberley, Arundel, Ford). The
  // compressed edge is built per route, so at a tier where the
  // intermediates are kept nodes the fast train alone creates
  // the edge with via=[] — a straight chord — while the
  // stopper's chain edges draw the real line alongside it
  // (Three Bridges, 12 Dec 2026: doubled Arun Valley lines
  // forming a loop). The edge must carry the longest
  // intermediate slice between its endpoints from ANY route's
  // calling pattern: the line is shared, and real calling
  // points are the geography. A slice that detours wildly is
  // not adopted (same 1.30×+5km guard as the corridor
  // expansion): a parallel-line route must not bend the shared
  // edge onto the wrong railway.
  edges.forEach(e => {
    const aNode = nodes[e.a], bNode = nodes[e.b];
    if (!aNode || !bNode || aNode.lat == null || bNode.lat == null) return;
    const directKm = segKm([aNode.lat, aNode.lon],
      [bNode.lat, bNode.lon]);
    seqs.forEach(({seq}) => {
      const i = seq.findIndex(x => x.node.id === e.a);
      const j = seq.findIndex(x => x.node.id === e.b);
      if (i < 0 || j < 0) return;
      const lo = Math.min(i, j), hi = Math.max(i, j);
      const via = seq.slice(lo + 1, hi).map(x => x.station);
      if (via.length <= e.via.length) return;
      // Path length in seq order (direction-independent).
      const loSt = seq[lo].station;
      let pathKm = 0, prev = [loSt.lat, loSt.lon], ok = loSt.lat != null
        && loSt.lon != null;
      seq.slice(lo + 1, hi + 1).forEach(x => {
        const s = x.station;
        if (s.lat == null || s.lon == null) { ok = false; return; }
        pathKm += segKm(prev, [s.lat, s.lon]);
        prev = [s.lat, s.lon];
      });
      if (!ok || pathKm > directKm * 1.30 + 5) return;
      e.via = e.a === seq[lo].node.id ? via : via.slice().reverse();
    });
  });
  const keptNodes = nodes.filter(n => kept.has(n.id));
  const keptAdj = new Map(keptNodes.map(n => [n.id, []]));
  const edgeList = [...edges.values()];
  edgeList.forEach(e => {
    e.count = e.repCount || 1;
    keptAdj.get(e.a).push(e.b);
    keptAdj.get(e.b).push(e.a);
  });
  const maxCount = Math.max(1, ...edgeList.map(e => e.count));
  edgeList.forEach(e => {
    // Darkest = busiest, on a log scale so a 1-train branch is
    // still visible next to a 10-train trunk.
    const idx = maxCount <= 1 ? 2
      : Math.round((1 - Math.log(e.count) / Math.log(maxCount))
          * (HUB_COLORS.length - 1));
    e.color = HUB_COLORS[Math.max(0, Math.min(HUB_COLORS.length - 1, idx))];
    e.width = 2.5 + 2.5 * (maxCount <= 1 ? 0.5
      : Math.log(e.count) / Math.log(maxCount));
    e.routeLabels = [...e.routes];
  });

  // Geographic schematic coordinates (hub at 0,0, north up):
  // axis-wise sqrt compression of real km offsets, fixed
  // parameters (never dataset-dependent, so a late chunk
  // cannot rescale everyone else). Far termini compress,
  // near stops keep room; ordering north/south and east/west
  // is preserved exactly. Unmapped stops inherit their BFS
  // parent's position pushed one step further out.
  const tree = bfs(keptAdj);
  const cosLat = Math.cos((hubNode.lat || 0) * Math.PI / 180);
  keptNodes.forEach(n => {
    n.dist = tree.dist.has(n.id) ? tree.dist.get(n.id) : 0;
    n.degree = keptAdj.get(n.id).length;
    if (n.isHub) { n.sx = 0; n.sy = 0; return; }
    if (n.lat != null && n.lon != null
        && hubNode.lat != null && hubNode.lon != null) {
      const dxKm = (n.lon - hubNode.lon) * 111.32 * cosLat;
      const dyKm = (n.lat - hubNode.lat) * 110.57;
      // Signed-square-root compression: far termini (Reggio
      // 590km from Roma) no longer stretch the box or crush
      // the hub cluster, while mid-distance cities (Firenze,
      // Napoli) keep clear separation from both.
      const ssqrt = (v, k, cap) =>
        Math.max(-cap, Math.min(cap, k * Math.sign(v) * Math.sqrt(Math.abs(v))));
      n.sx = ssqrt(dxKm, 9.2, 170);
      n.sy = -ssqrt(dyKm, 11, 245);
    } else {
      n.sx = null; n.sy = null;
    }
  });
  keptNodes.slice().sort((a, b) => a.dist - b.dist || a.id - b.id)
    .forEach(n => {
      if (n.sx != null) return;
      const parent = nodes[tree.parent.get(n.id)];
      const base = parent && parent.sx != null ? parent : hubNode;
      const ang = (n.id * 2.39996) % (Math.PI * 2);
      const step = 34 + 10 * Math.min(4, n.dist);
      const dirx = base.sx ? Math.sign(base.sx) : Math.cos(ang);
      const diry = base.sy ? Math.sign(base.sy) : Math.sin(ang);
      n.sx = (base.sx || 0) + dirx * step * 0.6;
      n.sy = (base.sy || 0) + diry * step;
    });
  const keptAlias = new Map();
  alias.forEach((id, k) => { if (kept.has(id)) keptAlias.set(k, id); });
  return {
    hubId: hubNode.id,
    nodes: keptNodes,
    nodeById: new Map(keptNodes.map(n => [n.id, n])),
    alias: keptAlias,
    edges: edgeList,
    maxCount: maxCount,
    fullNodeCount: nodes.length,
  };
}
function stationGraphNodeFor(graph, station) {
  for (const k of stationMatchKeys(station)) {
    if (graph.alias.has(k)) return graph.nodeById.get(graph.alias.get(k));
  }
  return null;
}
// Board trains fetched for the graph (LOD superset): departures
// + arrivals, deduplicated. The six soonest around the
// current/replay clock are always kept; the remaining slots go
// to the most relevant (category + route traffic toward their
// destination/origin + soonness — see relevanceScore), so
// zooming in reveals popular/long-distance trains, not just
// the next locals. Display caps per zoom tier are applied at
// render time by rankStationTrains.
function selectStationBoardTrains(depsBoard, arrsBoard) {
  const clock = new Date(replayClockMs());
  const clockMins = clock.getHours() * 60 + clock.getMinutes();
  const diffMins = s => {
    const t = isClockTime(s.expected) ? s.expected : s.scheduled;
    if (!isClockTime(t)) return null;
    let diff = (parseInt(t.slice(0, 2), 10) * 60
      + parseInt(t.slice(3, 5), 10)) - clockMins;
    if (diff < -720) diff += 1440;
    if (diff > 720) diff -= 1440;
    return diff;
  };
  // Route traffic from the boards already fetched: departures
  // per destination + arrivals per origin.
  const traffic = {};
  const countTraffic = (board, field) => {
    ((board && board.services) || []).forEach(s => {
      const k = s[field] || '';
      if (k) traffic[k] = (traffic[k] || 0) + 1;
    });
  };
  countTraffic(depsBoard, 'destination');
  countTraffic(arrsBoard, 'origin');
  const seen = new Set();
  const seenCross = new Set();
  const candidates = [];
  const add = (board, kind) => {
    ((board && board.services) || []).forEach(s => {
      if (!s.service_id || s.cancelled) return;
      const k = serviceKey(s.service_id);
      if (seen.has(k)) return;
      // RJ 84 as IT id on one board and AT id on the other is
      // one train in the graph, not two triangles.
      const xk = crossProviderKey(s.service_id, s.scheduled);
      if (xk && seenCross.has(xk)) return;
      seen.add(k);
      if (xk) seenCross.add(xk);
      const diff = diffMins(s);
      candidates.push({service: s, kind: kind,
        soonMins: diff,
        // Slight preference for upcoming over just-gone.
        score: diff == null ? 9999 : Math.abs(diff) - (diff >= 0 ? 2 : 0),
        traffic: traffic[kind === 'departure' ? s.destination : s.origin] || 0});
    });
  };
  add(depsBoard, 'departure');
  add(arrsBoard, 'arrival');
  const describe = c => ({
    label: boardServiceLabel(c.service),
    operator: c.service.operator, traffic: c.traffic,
    soonMins: c.soonMins, serviceId: c.service.service_id});
  // Distributed sampling, not just the six soonest (all
  // clustered at the hub): soonest 3, then the best train
  // per corridor (destination/origin) across time bands
  // (already-running arrivals from far along the route as
  // well as upcoming departures), then relevance fill.
  const byScore = candidates.slice()
    .sort((a, b) => a.score - b.score);
  const picked = byScore.slice(0, 3);
  const corridorOf = c => dotNameKeys(
    c.kind === 'departure' ? c.service.destination
      : c.service.origin)[0] || '';
  const corridorsSeen = new Set(picked.map(corridorOf));
  rankByRelevance(candidates, describe).forEach(c => {
    if (picked.length >= STATION_BOARD_TRAINS
        || picked.includes(c)) return;
    const corridor = corridorOf(c);
    if (corridorsSeen.has(corridor)) return;
    corridorsSeen.add(corridor);
    picked.push(c);
  });
  rankByRelevance(candidates, describe).forEach(c => {
    if (picked.length >= STATION_BOARD_TRAINS
        || picked.includes(c)) return;
    picked.push(c);
  });
  return picked.slice(0, STATION_BOARD_TRAINS);
}
// Corridor selection (James 17:44, 6 Dec 2026): station map
// lines are the most-traffic routes, but a handful of trains
// spread all along the various routes — not every slot taken
// by the busiest local corridor and every triangle clustered
// at the hub. Representative corridors rank by trains/hour
// over the board window, with one reserved slot per compass
// sector from the hub first (so Roma's east Pescara corridor
// (via Tivoli/Avezzano/Sulmona) and its north Ancona corridor
// (via Orte/Terni/Foligno) are kept even though locals to
// Ladispoli/Latina run far more often),
// then remaining slots fill by traffic.
function corridorSector(hubPt, pt) {
  if (!hubPt || !pt) return 'x';
  const dy = pt[0] - hubPt[0];
  const dx = (pt[1] - hubPt[1])
    * Math.cos(hubPt[0] * Math.PI / 180);
  if (Math.hypot(dx, dy) < 0.05) return 'hub';
  const deg = (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
  return String(Math.floor(deg / 45));
}
function selectCorridorGroups(groups, hubPt, limit) {
  const byTraffic = (groups || []).slice().sort((a, b) =>
    (b.tph || b.count || 0) - (a.tph || a.count || 0)
    || (b.count || 0) - (a.count || 0));
  const selected = [];
  const sectors = new Set();
  // Reserve: best corridor per sector, traffic order.
  byTraffic.forEach(g => {
    if (selected.length >= limit) return;
    const sector = corridorSector(hubPt, g.destPt);
    if (sectors.has(sector)) return;
    sectors.add(sector);
    selected.push(g);
  });
  // Fill remaining slots by traffic.
  byTraffic.forEach(g => {
    if (selected.length >= limit || selected.includes(g)) return;
    selected.push(g);
  });
  return selected;
}
// Distributed train sampling for a tier cap: reserve the
// furthest-along train of each corridor first (trains all
// along the routes, >20km from the hub where they exist),
// then fill by relevance with a per-corridor cap so one
// busy local line cannot take every triangle.
function selectStationTrainsDistributed(trains, cap, hubPt) {
  const ranked = rankStationTrains(trains);
  if (ranked.length <= cap) return ranked;
  const corridorOf = t => {
    const dest = (t.route && (t.route.destination
      || t.route.origin)) || '';
    return dotNameKeys(dest)[0] || dest.toLowerCase();
  };
  const distOf = t => {
    if (!hubPt) return 0;
    const pos = displayPosition(t.route);
    return pos && validLatLon([pos.lat, pos.lon])
      ? segKm(hubPt, [pos.lat, pos.lon]) : 0;
  };
  const selected = [];
  const perCorridor = {};
  const take = t => {
    selected.push(t);
    perCorridor[corridorOf(t)] =
      (perCorridor[corridorOf(t)] || 0) + 1;
  };
  // Reserve pass: corridors in relevance order, furthest
  // train along each corridor first.
  const corridors = [];
  ranked.forEach(t => {
    const c = corridorOf(t);
    if (!corridors.includes(c)) corridors.push(c);
  });
  corridors.forEach(c => {
    if (selected.length >= cap) return;
    const inCorridor = ranked.filter(t =>
      corridorOf(t) === c && !selected.includes(t));
    if (!inCorridor.length) return;
    const far = inCorridor.slice()
      .sort((a, b) => distOf(b) - distOf(a))[0];
    take(far);
  });
  // Fill pass: relevance order, max 3 per corridor until
  // every corridor has had a fair share, then any.
  const corridorCap = Math.max(2, Math.ceil(cap / 3));
  ranked.forEach(t => {
    if (selected.length >= cap || selected.includes(t)) return;
    if ((perCorridor[corridorOf(t)] || 0) >= corridorCap) return;
    take(t);
  });
  ranked.forEach(t => {
    if (selected.length >= cap || selected.includes(t)) return;
    take(t);
  });
  // Display in relevance order.
  return ranked.filter(t => selected.includes(t));
}
// Station board trains in display (relevance) order for a zoom
// tier: most relevant first, capped per tier. Trains carry
// their board service + traffic/soonness from selection time.
function rankStationTrains(trains) {
  return rankByRelevance(trains || [], t => ({
    label: t.label, operator: (t.service && t.service.operator)
      || t.route.operator,
    traffic: t.traffic || 0, soonMins: t.soonMins,
    serviceId: t.route.service_id}));
}
// The station graph for a zoom tier: busiest representative
// routes + most relevant board trains for that tier, merged as
// before. Cached per tier on the retained stationLines, so
// zooming back and forth rebuilds nothing and fetches nothing.
function stationGraphForTier(tier) {
  return stationGraphForTierOn(stationLines, tier);
}
function stationGraphForTierOn(obj, tier) {
  const cfg = lodTierConfig(tier);
  obj.graphCache = obj.graphCache || {};
  // Cache key includes steps-out: tier alone cannot tell zoom
  // 5 from zoom 6 (both clamp to tier 0), so a zoom-6 graph
  // must not be reused at zoom 5 with the zoom-6 cap.
  const cacheKey = tier + ':' + stepsOutFromFit();
  if (!obj.graphCache[cacheKey]) {
    // East-corridor and Ancona-north spines (Roma) are
    // reserved a slot at every tier: appended after real
    // lines they sat at index 7 and the default tier's
    // repRoutes=6 cut them before drawing.
    const allLines = obj.lines || [];
    const keptLines = allLines.filter(l => l.eastCorridor
      || (l.route && l.route._eastCorridor)
      || l.northCorridor
      || (l.route && l.route._northCorridor));
    const lineCap = cfg.repRoutes;
    const lines = keptLines.length && lineCap > 0
      ? allLines.filter(l => !keptLines.includes(l))
          .slice(0, Math.max(0, lineCap - keptLines.length))
          .concat(keptLines)
      : allLines.slice(0, lineCap);
    const hubPt = obj.hub && validLatLon([obj.hub.lat, obj.hub.lon])
      ? [obj.hub.lat, obj.hub.lon] : null;
    const trains = selectStationTrainsDistributed(
      obj.trains, stationTrainCapForTier(tier), hubPt);
    obj.graphCache[cacheKey] = {
      graph: buildStationGraph(obj.hub, lines, trains, cfg.graphNodes, tier),
      trains: trains};
  }
  return obj.graphCache[cacheKey];
}
// Station graph data: representative routes (departures grouped
// by destination, ranked by traffic, top 8 — arrivals grouped by
// origin when there are no departures) merged with the routes of
// up to 18 board trains (LOD superset; the default tier draws
// 6 routes / 12 trains as before).
//
// Drawing speed (James, 6 Dec 2026: "taking a long time to draw
// the routes on the map"): the old code fetched the whole
// ~18-26 route union one HTTP request each and waited for ALL
// of them (Promise.allSettled) before drawing a single line —
// first route and complete graph arrived together, seconds in.
// Now: priority waves. Wave 1 is only what the default tier
// actually draws (top 6 representative routes + 12 most relevant
// board trains); wave 2 (the zoom-in superset) loads behind it.
// Each wave is fetched in priority-ordered chunks of 3 ids via
// /api/station-routes (server fans out through its SWR route
// cache, concurrency capped, slim station-point geometry,
// assembled chunk SWR-cached), two chunks in flight, and the
// graph redraws progressively as each chunk lands — first
// routes in one upstream round-trip, not eighteen. Slim routes
// also land in the client route cache, so clicking a graph
// train renders instantly (full route refreshes behind it; a
// slim payload is never treated as fresh for Train view).
// A refresh with the same board services re-renders the retained
// graph and fetches nothing; a changed board computes behind
// the old graph — never a Loading blank. Hover/touch prefetch
// (prefetchStationGraph) runs this in prefetch mode: retained
// only, no render, so the click lands already drawn.
function fetchStationRouteChunk(country, serviceIds, atParam) {
  const bucket = routeAnchorBucket(atParam);
  const key = 'stationroutes:' + country + ':'
    + serviceIds.map(serviceKey).join(',') + '@' + bucket;
  return coalescedFetch(key, async () => {
    const r = await api('/api/station-routes?country=' + country
      + '&ids=' + serviceIds.map(encodeURIComponent).join(',')
      + (atParam || ''), 8000);
    const routes = (r && r.routes) || {};
    Object.values(routes).forEach(route => {
      if (!route || !route.stations) return;
      const ck = routeCacheKey(
        route.country || countryFromServiceId(route.service_id) || country,
        route.service_id, atParam);
      const existing = cacheLookup(routeCache, ck, ROUTE_CACHE_TTL_MS);
      if (existing && existing.fresh && !existing.value._slim) return;
      route._anchorBucket = bucket;
      cacheStore(routeCache, ck, route, 48);
    });
    return routes;
  });
}
// One graph compute per station+board at a time. The station
// panel renders on departures landing, arrivals landing and
// again at the end; each render used to start a fresh compute
// (new seq, partial graph reset), so at a dense hub with slow
// routes (Milano Centrale, 6 Dec 2026) the diagram kept
// collapsing and regrowing — "the map and the line box just
// jump, nothing renders properly". Same board signature while
// in flight = same promise, no restart.
const stationComputeInFlight = new Map();
// Board-derived corridor spines: hub -> each board destination
// (and origin -> hub), coords from the station-dots dataset.
// Drawn instantly when the board lands — first meaningful
// diagram in <1s instead of waiting ~60s for upstream routes
// (Roma live check) — and the fallback when routes fail
// (Ancona hub-only, James 12:55). Real routes replace them
// as chunks land; never an empty hub-only diagram.

// Corridor waypoints (James 14:23): a board spine must not be
// one long straight chord Lecce->Milano across sea/land. Infer
// intermediate hubs from the dots dataset: major stations near
// the straight path, monotonic progress along it. Routed
// calling points replace spines wholesale when they land.
// Strait of Messina: trains cross on the ferry (sul
// traghetto) Villa San Giovanni <-> Messina Marittima — the
// ONE legitimate over-water segment. Rendered dashed and
// labelled; everywhere else a water crossing is a bug
// (Trieste gulf chord, James 14:40). Coords: Wikipedia
// station pages (Villa San Giovanni 38.2166,15.6344;
// Messina Marittima 38.18778,15.56361).
const FERRY_VILLA = {name: 'Villa San Giovanni', code: '',
  lat: 38.2166, lon: 15.6344, mapped: true, _waypoint: true,
  _ferry: true};
const FERRY_MARITTIMA = {name: 'Messina Marittima', code: '',
  lat: 38.18778, lon: 15.56361, mapped: true, _waypoint: true,
  _ferry: true};
const FERRY_LABEL = 'traghetto / ferry';
function ferrySide(lat, lon) {
  if (lat == null || lon == null) return null;
  if (lat > 37.9 && lat < 38.4 && lon >= 15.60 && lon < 15.80) {
    return 'mainland';
  }
  if (lat > 38.0 && lat < 38.35 && lon > 15.40 && lon < 15.585) {
    return 'sicily';
  }
  return null;
}
function isFerryCrossing(aLat, aLon, bLat, bLon) {
  const a = ferrySide(aLat, aLon), b = ferrySide(bLat, bLon);
  if (!a || !b || a === b) return false;
  // Only the short strait hop itself is the ferry. Any longer
  // mainland<->Sicily-side segment (Reggio->Ali Terme 21km,
  // Reggio->Taormina) was classified ferry, exempted from
  // the sea guard and dashed whole across the water — the
  // SW-of-Reggio line (live 6 Dec 2026). Those must corridor-
  // expand via Villa/Marittima or be suppressed.
  const midLat = (aLat + bLat) / 2, midLon = (aLon + bLon) / 2;
  return segKm([aLat, aLon], [bLat, bLon]) <= 15
    && midLat > 38.05 && midLat < 38.28
    && midLon > 15.52 && midLon < 15.68;
}
// Broad strait side: Sicily island vs mainland Italy. A route
// Reggio->Palermo crosses the strait even though Palermo is
// far from it, so ferry ports must be inserted; a route
// Reggio->Roma must NOT detour via Messina (same side), which
// drew a long NW chord across the Tyrrhenian (live Reggio map,
// 6 Dec 2026). Narrow isFerryCrossing above still decides
// which single subsegment is dashed/labelled.
function straitSide(lat, lon) {
  if (lat == null || lon == null) return null;
  if (lat < 36.6 || lat > 47.2 || lon < 6.5 || lon > 18.6) {
    return null;
  }
  if (lat < 38.35 && lon < 15.585) return 'sicily';
  return 'mainland';
}
function crossesStrait(aLat, aLon, bLat, bLon) {
  const a = straitSide(aLat, aLon), b = straitSide(bLat, bLon);
  return !!a && !!b && a !== b;
}
// Corridor candidates on the wrong side of the strait are
// excluded when both endpoints are on the same side.
function straitCandidateOk(fromLat, fromLon, toLat, toLon,
                           candLat, candLon) {
  const a = straitSide(fromLat, fromLon);
  const b = straitSide(toLat, toLon);
  if (!a || !b || a !== b) return true;
  const c = straitSide(candLat, candLon);
  return !c || c === a;
}
function ferryWaypoints(fromLat, fromLon, toLat, toLon) {
  if (!crossesStrait(fromLat, fromLon, toLat, toLon)) return [];
  const ordered = straitSide(fromLat, fromLon) === 'mainland'
    ? [FERRY_VILLA, FERRY_MARITTIMA]
    : [FERRY_MARITTIMA, FERRY_VILLA];
  // Skip a ferry port the segment already starts/ends at.
  return ordered.filter(w =>
    Math.hypot(w.lat - fromLat, w.lon - fromLon) > 0.001
    && Math.hypot(w.lat - toLat, w.lon - toLon) > 0.001);
}
// Score-greedy corridor pick: deviation from the chord plus
// an importance penalty, small progress gap (see below).
// Coastal intermediates are mostly imp 5 (Sistiana, Monfalcone,
// Cervignano, Latisana, Portogruaro, San Dona) — the old
// imp<=3 filter excluded every one and Trieste->Venezia
// chorded the gulf via Gorizia (James 14:40). Deviation in the
// score keeps branch stations (Gorizia) out.
function pickCorridorCandidates(cands, len, maxPick) {
  // Denser waypoints (James 14:50: straight lines, single kink
  // at Monfalcone, chords across lagoon): accept best-scoring
  // candidates first with a small progress gap, targeting
  // ~25km segments — Trieste->Venezia gets Sistiana, Trieste
  // Airport, Cervignano, Latisana, Portogruaro, San Dona
  // instead of one kink. Score = deviation + importance
  // penalty, so branch stations (Gorizia) lose to coastal
  // stops on the real line.
  const minT = len < 3 ? 0.05 : Math.max(0.02, 0.35 / len);
  // NB: the 0.02deg/level importance penalty lets an imp-3
  // branch station outscore imp-5 stations on the line
  // (Waddon vs Norbury/Balham, East Croydon -> Clapham
  // Junction, James 13:10 20 Dec 2026) — but shrinking it
  // lets imp-5 Denmark Hill onto the Sydenham line and knocks
  // out Brockley/New Cross Gate (harness-uk-sutton-2031).
  // The endpoint-aware zigzag drop in the callers is what
  // removes the Waddon pick; this score stays as tuned.
  const byScore = cands.slice().sort((a, b) =>
    (a.dist + (a.imp - 1) * 0.02)
    - (b.dist + (b.imp - 1) * 0.02));
  const picked = [];
  byScore.forEach(x => {
    if (picked.length >= maxPick) return;
    if (picked.some(y => Math.abs(y.t - x.t) < minT)) return;
    picked.push(x);
  });
  // Gap-fill: best-scoring picks can cluster at one end and
  // leave a multi-degree chord at the other (Reggio->Roma
  // expand picked only Latina, chord across the Tyrrhenian).
  // Fill any progress gap longer than ~1deg with the
  // best-scoring remaining candidate inside it.
  for (let guard = 0; guard < maxPick; guard++) {
    const sorted = picked.slice().sort((a, b) => a.t - b.t);
    const bounds = [0].concat(sorted.map(x => x.t), [1]);
    let filled = false;
    for (let i = 1; i < bounds.length; i++) {
      if ((bounds[i] - bounds[i - 1]) * len < 1.0) continue;
      const inGap = byScore.find(x => !picked.includes(x)
        && x.t > bounds[i - 1] + minT / 2
        && x.t < bounds[i] - minT / 2);
      if (inGap) { picked.push(inGap); filled = true; break; }
    }
    if (!filled) break;
  }
  return picked.sort((a, b) => a.t - b.t);
}
function corridorWaypoints(country, from, to) {
  if (!from || !to || from.lat == null || to.lat == null) return [];
  const ferry = ferryWaypoints(from.lat, from.lon, to.lat, to.lon);
  if (!stationDotsData) return ferry;
  const dLat = to.lat - from.lat, dLon = to.lon - from.lon;
  const len2 = dLat * dLat + dLon * dLon;
  if (len2 < 0.018) return ferry;  // <~15km: direct is fine
  const len = Math.sqrt(len2);
  const cands = stationDotsData
    .filter(d => d.country === country)
    .map(d => {
      const t = ((d.lat - from.lat) * dLat
        + (d.lon - from.lon) * dLon) / len2;
      const dist = Math.hypot(d.lat - (from.lat + t * dLat),
        d.lon - (from.lon + t * dLon));
      return {t: t, dist: dist, imp: dotImportance(d), d: d};
    })
    .filter(x => x.t > 0.02 && x.t < 0.98
      && x.dist < corridorDeviationCap(len)
      && straitCandidateOk(from.lat, from.lon, to.lat, to.lon,
        x.d.lat, x.d.lon));
  const chain = (typeof corridorChain === 'function')
    ? corridorChain([from.lat, from.lon], [to.lat, to.lon], cands)
    : null;
  let picked = (chain && chain.length ? chain
      : pickCorridorCandidates(cands.filter(x =>
          x.t > 0.02 && x.t < 0.98
          && x.dist < corridorDeviationCap(len)), len, 14))
    .map(x => ({name: x.d.name, code: x.d.code || '',
      lat: x.d.lat, lon: x.d.lon, mapped: true,
      _waypoint: true, _t: x.t}));
  // A picked set that detours wildly (wrong railway) is worse
  // than no waypoints: drop it and draw the straight spine
  // (see corridorDetourTooLong).
  if (picked.length && corridorDetourTooLong(
      [from.lat, from.lon], [to.lat, to.lon],
      picked.map(w => [w.lat, w.lon]))) {
    picked = [];
  }
  // Drop any waypoint that makes the path double back (a
  // station on a neighbouring line near the chord).
  picked = dropZigzagWaypoints(picked, w => [w.lat, w.lon],
    [from.lat, from.lon], [to.lat, to.lon]);
  if (!ferry.length) return picked;
  // Ferry ports in progress order among the other waypoints.
  const withT = ferry.map(w => ({...w,
    _t: ((w.lat - from.lat) * dLat + (w.lon - from.lon) * dLon)
      / len2}));
  return picked.concat(withT)
    .filter((w, i, arr) => !arr.some((o, j) => j !== i
      && Math.hypot(o.lat - w.lat, o.lon - w.lon) < 0.02
      && o._ferry && !w._ferry))
    .sort((a, b) => a._t - b._t);
}
function spineStations(country, hubStation, endStation, inbound) {
  const wps = corridorWaypoints(country, hubStation, endStation);
  const out = [hubStation].concat(wps, [endStation]);
  return inbound ? out.slice().reverse() : out;
}

// Board names are abbreviated (REGGIO CAL CLE, VILLA
// S.GIOVANNI, TORINO P.NUOVA) while dots carry full names
// (Reggio Calabria Centrale) and often no code. Exact-norm
// matching failed for the whole Messina strait: hub coords
// never resolved, spines never drew, and the map placeholder
// looped (below). Expand the common ViaggiaTreno
// abbreviations and match on any variant.
function dotNameKeys(name) {
  const toks = String(name || '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  const expand = t => ({cle: 'centrale', cal: 'calabria',
    sta: 'santa', p: 'porta', smn: 'santa maria novella'}[t] || t);
  const variants = [toks.join('')];
  const exp = toks.map(expand);
  variants.push(exp.join(''));
  // "S." is San or Santa depending on the place: try both.
  if (toks.includes('s')) {
    variants.push(toks.map(t => t === 's' ? 'san' : expand(t)).join(''));
    variants.push(toks.map(t => t === 's' ? 'santa' : expand(t)).join(''));
  }
  // Bare form without the centrale/termini suffix.
  variants.push(exp.filter(t => t !== 'centrale'
    && t !== 'termini' && t !== 'central').join(''));
  return [...new Set(variants.filter(Boolean))];
}
function findDotForPlace(dots, country, name, code) {
  const list = (dots || []).filter(d => !country
    || d.country === country);
  if (code) {
    const byCode = list.find(d => d.code && d.code === code);
    if (byCode) return byCode;
  }
  const keys = new Set(dotNameKeys(name));
  return list.find(d => dotNameKeys(d.name)
    .some(k => keys.has(k))) || null;
}
function boardSpineLines(country, key, name, depsBoard, arrsBoard) {
  if (!stationDotsData || !stationDotsData.length) return [];
  const norm = v => String(v || '').toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  const byNorm = new Map();
  stationDotsData.forEach(d => {
    if (d.country !== country) return;
    dotNameKeys(d.name).forEach(k => {
      if (!byNorm.has(k)) byNorm.set(k, d);
    });
  });
  const find = n => {
    for (const k of dotNameKeys(n)) {
      if (byNorm.has(k)) return byNorm.get(k);
    }
    return null;
  };
  const hubDot = findDotForPlace(stationDotsData, country, name, key);
  const hubPt = (trackSelected && trackSelected.key === key
      && validLatLon([trackSelected.lat, trackSelected.lon]))
    ? {lat: trackSelected.lat, lon: trackSelected.lon}
    : hubDot ? {lat: hubDot.lat, lon: hubDot.lon} : null;
  if (!hubPt) return [];
  const counts = new Map();
  const add = (place, inbound) => {
    if (!place || norm(place) === norm(name)) return;
    const k = norm(place);
    const cur = counts.get(k) || {place: place, count: 0,
      inbound: inbound};
    cur.count++;
    counts.set(k, cur);
  };
  ((depsBoard && depsBoard.services) || [])
    .forEach(s => add(s.destination, false));
  ((arrsBoard && arrsBoard.services) || [])
    .forEach(s => add(s.origin, true));
  const hubStation = {name: name, code: key,
    lat: hubPt.lat, lon: hubPt.lon, mapped: true};
  const spines = [...counts.values()]
    .sort((a, b) => b.count - a.count).slice(0, 8)
    .map(g => {
      const dot = find(g.place);
      if (!dot) return null;
      const end = {name: g.place, code: dot.code || '',
        lat: dot.lat, lon: dot.lon, mapped: true};
      const stations = spineStations(country, hubStation, end,
        g.inbound);
      return {count: g.count, route: {
        service_id: 'stub:' + country + ':' + key + ':'
          + norm(g.place), uid: '', country: country,
        origin: stations[0].name,
        destination: stations[stations.length - 1].name, operator: '',
        status: 'scheduled', stations: stations, _stub: true}};
    }).filter(Boolean);
  // Roma east corridor (James 17:37 + 18:06, 6 Dec 2026):
  // the FL2 east line via Tivoli/Avezzano/Sulmona to
  // Pescara is a major route out of Roma, but Ancona
  // trains do NOT run that way — they run NORTH via
  // Orte/Terni/Foligno (4160's routed stops prove it).
  // So the east spine draws only when Pescara or Tivoli
  // itself is on the board, never for Ancona alone.
  // (coords from the dots dataset, never invented).
  const eastTrigger = [...counts.keys()].some(k =>
    k.includes('pescara') || k.includes('tivoli'));
  if (country === 'it' && eastTrigger
      && (key === 'S08409' || norm(name) === 'romatermini')) {
    const eastNames = ['Roma Tiburtina', 'Tor Sapienza',
      'Guidonia Montecelio', 'Tivoli', 'Avezzano', 'Sulmona',
      'Chieti', 'Pescara Centrale'];
    const eastStations = [hubStation];
    eastNames.forEach(n => {
      const dot = find(n);
      if (dot) eastStations.push({name: dot.name,
        code: dot.code || '', lat: dot.lat, lon: dot.lon,
        mapped: true});
    });
    if (eastStations.length >= 4) {
      spines.unshift({count: 1, eastCorridor: true, route: {
        service_id: 'stub:it:' + key + ':eastcorridor',
        uid: '', country: country, origin: name,
        destination: eastStations[eastStations.length - 1].name,
        operator: '', status: 'scheduled',
        stations: eastStations, _stub: true,
        _eastCorridor: true}});
    }
  }
  // Roma-Ancona north corridor: the Adriatic main line via
  // Orte/Terni/Foligno/Fabriano/Jesi. Replaces the generic
  // hub->Ancona spine (a straight chord) so a spine-only
  // Ancona line threads north, never east via Pescara.
  const northTrigger = [...counts.keys()].some(k =>
    k.includes('ancona'));
  if (country === 'it' && northTrigger
      && (key === 'S08409' || norm(name) === 'romatermini')) {
    const northNames = ['Roma Tiburtina', 'Orte', 'Terni',
      'Foligno', 'Fabriano', 'Jesi', 'Ancona'];
    const northStations = [hubStation];
    northNames.forEach(n => {
      const dot = find(n);
      if (dot) northStations.push({name: dot.name,
        code: dot.code || '', lat: dot.lat, lon: dot.lon,
        mapped: true});
    });
    if (northStations.length >= 4) {
      const gi = spines.findIndex(s => s.route
        && norm(s.route.destination) === 'ancona');
      if (gi >= 0) spines.splice(gi, 1);
      spines.unshift({count: 1, northCorridor: true, route: {
        service_id: 'stub:it:' + key + ':northcorridor',
        uid: '', country: country, origin: name,
        destination: 'Ancona',
        operator: '', status: 'scheduled',
        stations: northStations, _stub: true,
        _northCorridor: true}});
    }
  }
  return spines;
}
// Board train whose route fetch failed / has not landed: place
// it on its corridor spine instead of dropping it (Ancona
// 13:36, 6 Dec 2026: spines + populated board, no triangles on
// line or map). A two-station pseudo-route hub<->endpoint with
// estimated timestamps lets the existing position machinery
// (positionAt / displayPosition / anchor interpolation) place
// the triangle on both views: departures sit at the hub until
// their expected time, then travel out along the spine;
// arrivals approach the hub along it. Travel time is estimated
// from spine distance at ~100km/h, clamped. Routed geometry
// replaces this wholesale when it lands (enrichment).
function boardSpineTrainRoute(country, key, hubName, train,
                              spineLines) {
  const s = train && train.service;
  if (!s) return null;
  const norm = v => String(v || '').toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  const bare = v => norm(String(v || '')
    .replace(/\s+(centrale|central|hbf)$/i, ''));
  const place = train.kind === 'arrival' ? s.origin : s.destination;
  if (!place || norm(place) === norm(hubName)) return null;
  let hubStation = null, endStation = null;
  for (const line of spineLines || []) {
    const sts = (line.route && line.route.stations) || [];
    if (sts.length < 2) continue;
    const hubEnd = sts.find(x => norm(x.name) === norm(hubName)
      || (key && x.code === key));
    const farEnd = sts.find(x => x !== hubEnd
      && (norm(x.name) === norm(place) || bare(x.name) === bare(place)));
    if (hubEnd && farEnd) { hubStation = hubEnd; endStation = farEnd; break; }
  }
  if (!hubStation || !endStation) {
    // Endpoint beyond the top-8 spines (or spines not drawn):
    // resolve hub + endpoint straight from the dots dataset so
    // the train still draws; the graph adds its corridor edge.
    const findDot = (name, code) => findDotForPlace(
      stationDotsData, country, name, code);
    const hubDot = findDot(hubName, key);
    const endDot = findDot(place, '');
    const selPt = trackSelected && trackSelected.key === key
      && validLatLon([trackSelected.lat, trackSelected.lon])
      ? trackSelected : null;
    if ((hubDot || selPt) && endDot) {
      hubStation = {name: hubName, code: key,
        lat: selPt ? selPt.lat : hubDot.lat,
        lon: selPt ? selPt.lon : hubDot.lon, mapped: true};
      endStation = {name: place, code: endDot.code || '',
        lat: endDot.lat, lon: endDot.lon, mapped: true};
    }
  }
  if (!hubStation || !endStation
      || hubStation.lat == null || endStation.lat == null) return null;
  const hubTs = s.expected_ts != null ? s.expected_ts
    : s.scheduled_ts != null ? s.scheduled_ts
    : Math.floor(replayClockMs() / 1000)
      + (train.soonMins != null ? train.soonMins * 60 : 0);
  const dxKm = (endStation.lon - hubStation.lon) * 111.32
    * Math.cos(hubStation.lat * Math.PI / 180);
  const dyKm = (endStation.lat - hubStation.lat) * 110.57;
  const travelSecs = Math.round(Math.max(25 * 60, Math.min(7 * 3600,
    Math.hypot(dxKm, dyKm) / 100 * 3600)));
  const atHub = {...hubStation, name: hubName,
    scheduled: s.scheduled || '', expected: s.expected || '',
    scheduled_ts: hubTs, expected_ts: hubTs};
  const atEnd = {...endStation,
    name: place,
    scheduled_ts: train.kind === 'arrival'
      ? hubTs - travelSecs : hubTs + travelSecs,
    expected_ts: train.kind === 'arrival'
      ? hubTs - travelSecs : hubTs + travelSecs};
  const spine = spineStations(country, hubStation, endStation,
    train.kind === 'arrival');
  const totalKm = Math.max(1, Math.hypot(dxKm, dyKm));
  let accKm = 0;
  const stations = spine.map((st, i) => {
    if (i > 0) {
      const prev = spine[i - 1];
      accKm += Math.hypot((st.lon - prev.lon) * 111.32
        * Math.cos(st.lat * Math.PI / 180),
        (st.lat - prev.lat) * 110.57);
    }
    const f = Math.min(1, accKm / Math.max(totalKm, accKm));
    const ts = train.kind === 'arrival'
      ? hubTs - Math.round(travelSecs * (1 - f))
      : hubTs + Math.round(travelSecs * f);
    if (st === hubStation || (st.lat === hubStation.lat
        && st.lon === hubStation.lon)) return atHub;
    if (st === endStation || (st.lat === endStation.lat
        && st.lon === endStation.lon)) return atEnd;
    return {...st, scheduled_ts: ts, expected_ts: ts};
  });
  return {
    service_id: s.service_id, uid: s.uid || '', country: country,
    origin: s.origin || stations[0].name,
    destination: s.destination || stations[stations.length - 1].name,
    operator: s.operator || '', status: s.status || 'scheduled',
    scheduled: s.scheduled || '', expected: s.expected || '',
    delay_minutes: s.delay_minutes, cancelled: !!s.cancelled,
    stations: stations, _boardSpine: true};
}
const stationGraphLastComputeAt = new Map();
function computeStationLines(country, key, name, depsBoard, arrsBoard,
                             opts) {
  const graphKey = country + ':' + key;
  const retainedGraph = stationLinesByStation.get(graphKey);
  const lastGraph = stationGraphLastComputeAt.get(graphKey) || 0;
  if (!(opts && opts.prefetch) && retainedGraph
      && retainedGraph.complete && lastGraph
      && Date.now() - lastGraph < GRAPH_POLL_MS
      && trackMode === 'station' && trackSelected
      && trackSelected.key === key
      && trackSelected.country === country) {
    // Adaptive polling: boards revalidate every minute, the
    // route graph only every GRAPH_POLL_MS (5min) — retained
    // graph stays on screen, no station-routes fan-out.
    stationLines = retainedGraph.lines;
    stationLinesKey = graphKey;
    return Promise.resolve();
  }
  stationGraphLastComputeAt.set(graphKey, Date.now());
  const sig = country + ':' + key + '@'
    + (replay ? 'r' + Math.floor(replay.atMs / 60000) : 'live') + '|'
    + ((depsBoard && depsBoard.services) || [])
        .map(s => serviceKey(s.service_id)).join(',') + '|'
    + ((arrsBoard && arrsBoard.services) || [])
        .map(s => serviceKey(s.service_id)).join(',');
  const flying = stationComputeInFlight.get(sig);
  if (flying) return flying;
  const p = computeStationLinesInner(country, key, name, depsBoard,
    arrsBoard, opts).finally(() => {
      if (stationComputeInFlight.get(sig) === p) {
        stationComputeInFlight.delete(sig);
      }
    });
  stationComputeInFlight.set(sig, p);
  return p;
}
async function computeStationLinesInner(country, key, name, depsBoard,
                                        arrsBoard, opts) {
  const prefetch = !!(opts && opts.prefetch);
  const depServices = (depsBoard && depsBoard.services) || [];
  const arrServices = (arrsBoard && arrsBoard.services) || [];
  const signature = country + ':' + key + '@'
    + (replay ? 'r' + Math.floor(replay.atMs / 60000) : 'live') + '|'
    + depServices.map(s => serviceKey(s.service_id)).join(',') + '|'
    + arrServices.map(s => serviceKey(s.service_id)).join(',');
  const myKey = country + ':' + key;
  const retained = stationLinesByStation.get(myKey);
  const retainedCurrent = retained
    && retained.bucket === stationLinesBucket()
    && retained.signature === signature;
  const selectedHere = () => trackMode === 'station' && trackSelected
    && trackSelected.kind === 'station'
    && trackSelected.key === key && trackSelected.country === country;
  if (retainedCurrent && (retained.lines.stubFallback
      || retained.lines.partialFallback)
      && Date.now() - (retained.at || 0) < 60000) {
    if (!prefetch && selectedHere()) {
      stationLines = retained.lines;
      stationLinesKey = myKey;
      renderTrackView(null, false, []);
    }
    return;
  }
  if (retainedCurrent && retained.complete) {
    if (!prefetch && selectedHere()) {
      stationLines = retained.lines;
      stationLinesKey = myKey;
      stationLinesSignature = signature;
      setDiagramStatus('');
      renderTrackView(null, false, []);
    }
    return;
  }
  const groupServices = depServices.length ? depServices : arrServices;
  const groups = {};
  groupServices.forEach(s => {
    const gk = depServices.length
      ? (s.destination_crs || s.destination || '')
      : (s.origin_crs || s.origin || '');
    if (!gk) return;
    (groups[gk] = groups[gk] || []).push(s);
  });
  const clockMins = s => {
    const t = isClockTime(s.expected) ? s.expected : s.scheduled;
    return isClockTime(t)
      ? parseInt(t.slice(0, 2), 10) * 60
        + parseInt(t.slice(3, 5), 10) : null;
  };
  const allGroups = Object.entries(groups).map(([g, list]) => {
    const dest = depServices.length
      ? list[0].destination : list[0].origin;
    const times = list.map(clockMins).filter(v => v != null);
    const spanH = times.length > 1
      ? Math.max(0.5, (Math.max(...times)
          - Math.min(...times)) / 60) : 1;
    const dot = stationDotsData
      ? findDotForPlace(stationDotsData, country, dest, '')
      : null;
    return {dest: dest, count: list.length,
      tph: list.length / spanH, rep: list[0],
      destPt: dot ? [dot.lat, dot.lon] : null};
  });
  const hubDotForCorridors = stationDotsData
    ? findDotForPlace(stationDotsData, country, name, key)
    : null;
  const ranked = selectCorridorGroups(allGroups,
    hubDotForCorridors
      ? [hubDotForCorridors.lat, hubDotForCorridors.lon] : null,
    STATION_REP_ROUTES);
  const boardTrains = selectStationBoardTrains(depsBoard, arrsBoard);
  // Display rank of each board train (default tier draws top 12).
  const trainRank = new Map();
  rankByRelevance(boardTrains, t => ({
    label: boardServiceLabel(t.service),
    operator: t.service.operator, traffic: t.traffic,
    soonMins: t.soonMins, serviceId: t.service.service_id}))
    .forEach((t, i) => trainRank.set(
      serviceKey(t.service.service_id), i));
  const seq = prefetch ? stationLinesSeq : ++stationLinesSeq;
  // Union of representative reps + board trains, by canonical id,
  // each tagged with its wave + priority. Wave 1 = drawn at the
  // default tier; wave 2 = zoom-in superset only.
  const defCfg = lodTierConfig(LOD_DEFAULT_TIER);
  const wanted = new Map();
  ranked.forEach((g, i) => {
    const k = serviceKey(g.rep.service_id);
    if (!wanted.has(k)) wanted.set(k, {serviceId: g.rep.service_id});
    wanted.get(k).repIndex = i;
  });
  boardTrains.forEach((t, i) => {
    const k = serviceKey(t.service.service_id);
    if (!wanted.has(k)) wanted.set(k, {serviceId: t.service.service_id});
    wanted.get(k).trainIndex = i;
    wanted.get(k).trainRank = trainRank.get(k);
  });
  // Wave 2 = zoom-in superset: when zooming in, local trains
  // (destination/origin near the hub) go first, so the extra
  // detail that appears is the local service around the hub,
  // not another distant intercity.
  const hubPt = hubDotForCorridors
    ? [hubDotForCorridors.lat, hubDotForCorridors.lon] : null;
  const nearHub = destName => {
    if (!hubPt || !stationDotsData || !destName) return false;
    const dot = findDotForPlace(stationDotsData, country, destName, '');
    if (!dot) return false;
    return Math.hypot(dot.lat - hubPt[0], dot.lon - hubPt[1]) < 0.6;
  };
  const wantedList = [...wanted.values()].map(w => {
    const inWave1 = (w.repIndex != null && w.repIndex < defCfg.repRoutes)
      || (w.trainRank != null && w.trainRank < defCfg.stationTrains);
    let priority = Math.min(
      w.repIndex != null ? w.repIndex * 2 : 999,
      w.trainRank != null ? w.trainRank : 999);
    let local = false;
    if (!inWave1) {
      const rep = ranked[w.repIndex] || null;
      const train = boardTrains[w.trainIndex] || null;
      local = !!(rep && rep.destPt && hubPt
          && Math.hypot(rep.destPt[0] - hubPt[0],
                        rep.destPt[1] - hubPt[1]) < 0.6)
        || !!(train && (nearHub(train.service.destination)
          || nearHub(train.service.origin)));
      if (local) priority = Math.max(0, priority - 50);
    }
    return {...w, wave: inWave1 ? 1 : 2, priority: priority, local: local};
  }).sort((a, b) => (a.wave - b.wave) || (a.priority - b.priority));
  // Seed from routes already on hand: retained partial graph for
  // this exact board, and fresh client route-cache entries. Those
  // draw in the first frame; only the missing ids are fetched.
  const routeByKey = new Map();
  if (retained && retained.bucket === stationLinesBucket()) {
    // Never seed board-spine pseudo-routes as if routed: that
    // would stop the real route ever being fetched (enrichment
    // blocked) and mislabel fallback triangles as routed.
    (retained.lines.lines || []).forEach(l => {
      if (!l.route._stub && !l.route._boardSpine) {
        routeByKey.set(serviceKey(l.route.service_id), l.route);
      }
    });
    (retained.lines.trains || []).forEach(t => {
      if (!t.route._stub && !t.route._boardSpine) {
        routeByKey.set(serviceKey(t.route.service_id), t.route);
      }
    });
  }
  const atParam = replayAtParam();
  wantedList.forEach(w => {
    const k = serviceKey(w.serviceId);
    if (routeByKey.has(k)) return;
    const hit = cacheLookup(routeCache,
      routeCacheKey(countryFromServiceId(w.serviceId) || country,
        w.serviceId, atParam), ROUTE_CACHE_TTL_MS);
    if (hit && hit.fresh && hit.value.stations
        && !hit.value._boardSpine && !hit.value._stub) {
      routeByKey.set(k, hit.value);
    }
  });
  const hub = {country: country, key: key,
    name: knownStationName(country, key, name),
    lat: trackSelected && trackSelected.key === key
      ? trackSelected.lat : null,
    lon: trackSelected && trackSelected.key === key
      ? trackSelected.lon : null};
  let spineLines = boardSpineLines(country, key, hub.name,
    depsBoard, arrsBoard);
  const startedAt = Date.now();
  let wave1Done = wantedList.filter(w => w.wave === 1
    && routeByKey.has(serviceKey(w.serviceId))).length;
  const wave1Total = wantedList.filter(w => w.wave === 1).length;
  let renderQueued = false;
  const applyPartial = (complete, wave1DoneFlag) => {
    const lines = [];
    const routeByTrainIndex = {};
    wantedList.forEach(w => {
      const route = routeByKey.get(serviceKey(w.serviceId));
      if (!route) return;
      if (w.repIndex != null) {
        lines[w.repIndex] = {route: route,
          count: ranked[w.repIndex].count};
      }
      if (w.trainIndex != null) routeByTrainIndex[w.trainIndex] = route;
    });
    const trains = boardTrains.map((t, i) => {
      // Routed geometry when it has landed; otherwise the
      // board-spine pseudo-route, so fallback spines still
      // carry triangles (Ancona 13:36). Enrichment is just
      // this map picking the real route on a later chunk.
      const routed = routeByTrainIndex[i];
      const route = routed || boardSpineTrainRoute(
        country, key, hub.name, t, spineLines);
      if (!route) return null;
      return {route: route, kind: t.kind, service: t.service,
        traffic: t.traffic, soonMins: t.soonMins,
        fallback: !routed,
        label: boardServiceLabel(t.service) || trackLabel(country, route.service_id)};
    }).filter(Boolean);
    const realLines = lines.filter(Boolean);
    let useSpines = !realLines.length && spineLines.length;
    // Spine endpoints not yet covered by a real route stay as
    // spokes (Reggio from Roma board while its route is in
    // wave 2 / failed) — board geography is never lost.
    // Covered endpoints compared on normalised name variants:
    // board 'LATINA' vs routed 'Latina' (and 'ROMA Termini'
    // vs hub 'Roma Termini') never matched exactly, so the
    // board spine stayed alongside the real route and Roma
    // drew doubled parallel lines (James 17:37, 6 Dec 2026).
    // The old filter also had an operator-precedence bug
    // (&& binding tighter than ||) keeping hub spines whose
    // destination was already covered.
    const covered = new Set();
    realLines.forEach(l => {
      [l.route.origin, l.route.destination].forEach(n =>
        dotNameKeys(n).forEach(k => covered.add(k)));
    });
    const isCovered = n => dotNameKeys(n).some(k => covered.has(k));
    // Only the FAR endpoint decides coverage: the hub end is
    // covered by every real line, so checking origin too
    // filtered out every extra spine (Roma east corridor
    // spine never survived routed lines landing).
    const hubKeys = new Set(dotNameKeys(hub.name));
    const farName = l => {
      const sts = (l.route && l.route.stations) || [];
      const ends = sts.length
        ? [sts[0].name, sts[sts.length - 1].name]
        : [l.route.origin, l.route.destination];
      return ends.find(n => n && !dotNameKeys(n)
        .some(k => hubKeys.has(k))) || ends[1];
    };
    const extraSpines = useSpines ? []
      : spineLines.filter(l => l.eastCorridor || l.northCorridor
          || !isCovered(farName(l)));
    const makeObj = linesArr => {
      // Any spine-placed train means routed geometry is still
      // missing: not complete, retry after the 60s guard so
      // enrichment can land instead of freezing the fallback.
      const anyFallback = trains.some(t => t.fallback);
      const o = {hub: hub, lines: linesArr, trains: trains,
        graphCache: {},
        complete: !!complete && !useSpines && !anyFallback,
        stubFallback: !!useSpines && !!complete,
        partialFallback: !!complete && anyFallback && !useSpines};
      // Lazy: building the graph on every chunk (even when the
      // redraw is coalesced away) was pure waste; render builds
      // it once via stationGraphForTier, dots check via getter.
      Object.defineProperty(o, 'graph', {
        get() { return stationGraphForTierOn(o, LOD_DEFAULT_TIER).graph; }});
      return o;
    };
    const corridorSpines = extraSpines.filter(l =>
      l.eastCorridor || l.northCorridor);
    let obj = makeObj(useSpines ? spineLines
      : (corridorSpines.length
          ? realLines.slice(0, Math.max(0, 7 - corridorSpines.length + 1))
              .concat(corridorSpines,
                extraSpines.filter(l => !corridorSpines.includes(l)))
          : realLines.concat(extraSpines)).slice(0, 8));
    // Ancona live degradation (6 Dec 2026, after e8800af):
    // spines drew, partial chunks replaced them with plain
    // spokes, and the FINAL graph pruned to hub-only with no
    // status — realLines was non-empty (routes resolved) but
    // their calling points merged/pruned to the hub alone, so
    // useSpines was false and complete overrode the fuller
    // displayed graph. Invariant: an empty/pruned real graph
    // never replaces a fuller displayed graph; board spines
    // persist whenever the real graph is (near-)empty, and
    // the final status explains the fallback.
    const graphNodes = o => {
      try {
        return stationGraphForTierOn(o, LOD_DEFAULT_TIER)
          .graph.nodes.length;
      } catch (e) { return 0; }
    };
    let objNodes = graphNodes(obj);
    if (objNodes <= 2 && spineLines.length && !useSpines) {
      useSpines = true;
      obj = makeObj(spineLines);
      objNodes = graphNodes(obj);
    }
    // Never let a partial recompute (board refresh changed the
    // signature) replace a complete graph on screen or in the
    // retained store with a smaller one: the old graph stays
    // until the new one is at least as full. Collapsing and
    // regrowing every refresh is the Milano jumping.
    const prevRetained = stationLinesByStation.get(myKey);
    const routeCount = o => (o.trains || []).length
      + (o.lines || []).length;
    // Board signature changed under a displayed graph: hold
    // partials until wave 1 lands (collapse/regrow, Milano).
    const holdPartial = !complete && !wave1DoneFlag && prevRetained
      && prevRetained.signature !== signature
      && routeCount(prevRetained.lines) > 0;
    const prevFuller = holdPartial || (prevRetained
      && routeCount(prevRetained.lines) > routeCount(obj));
    // Degraded final/partial: pruned to (near) hub-only while a
    // fuller graph is retained/displayed — complete must NOT
    // override it (Ancona). Keep the fuller graph, re-stamp it
    // as stub fallback under the new signature so the 60s
    // retry guard applies and the status explains.
    const displayedNodes = stationLines
      && stationLines.hub.key === key ? graphNodes(stationLines) : 0;
    const prevNodes = prevRetained
      ? graphNodes(prevRetained.lines) : 0;
    const degraded = objNodes <= 2
      && Math.max(displayedNodes, prevNodes) > 2;
    if (degraded && complete) {
      const keep = displayedNodes >= prevNodes && stationLines
        && stationLines.hub.key === key
        ? stationLines : prevRetained.lines;
      keep.stubFallback = true;
      keep.complete = false;
      stationLinesByStation.delete(myKey);
      stationLinesByStation.set(myKey,
        {lines: keep, signature: signature, at: Date.now(),
         bucket: stationLinesBucket(), complete: false});
      if (selectedHere()) {
        stationLines = keep;
        stationLinesKey = myKey;
        stationLinesSignature = signature;
        renderTrackView(null, false, []);
      }
      return keep;
    }
    if ((complete && !degraded) || !prevFuller) {
      stationLinesByStation.delete(myKey);
      stationLinesByStation.set(myKey,
        {lines: obj, signature: signature, at: Date.now(),
         bucket: stationLinesBucket(),
         complete: obj.complete});
    }
    while (stationLinesByStation.size > 6) {
      stationLinesByStation.delete(
        stationLinesByStation.keys().next().value);
    }
    if (hub.name === key) {
      for (const route of routeByKey.values()) {
        const hit = (route.stations || []).find(s =>
          s.code === key && s.name && s.name !== key);
        if (hit) { hub.name = hit.name; break; }
      }
      if (hub.name !== key && selectedHere()) {
        trackSelected.name = hub.name;
        if (stationBoardState
            && stationBoardState.key === key) {
          stationBoardState.titleName = hub.name;
        }
        const searchInput = document.getElementById('trackSearchInput');
        if (searchInput && document.activeElement !== searchInput) {
          searchInput.value = hub.name;
          syncTrackSearchClear();
        }
        renderStationHeading();
        updateHash();
      }
    }
    if (selectedHere()) {
      if (!obj.lines.length && !obj.trains.length
          && !(stationLines && stationLines.hub.key === key
            && ((stationLines.lines || []).length
              || (stationLines.trains || []).length))) {
        return obj;  // keep placeholder skeleton, status explains
      }
      const displayedFuller = stationLines
        && stationLines.hub.key === key
        && (holdPartial || degraded
          || routeCount(stationLines) > routeCount(obj));
      if ((complete && !degraded) || !displayedFuller) {
        stationLines = obj;
        stationLinesKey = myKey;
      }
      if (complete) stationLinesSignature = signature;
      // Coalesce progressive redraws: every chunk used to
      // rebuild the whole diagram (layout recomputed, box
      // resized) — at Milano that read as constant jumping.
      // First frame immediate, then at most one redraw per
      // 700ms, final frame immediate.
      const nowMs = Date.now();
      const sinceRender = nowMs - (window._stationPartialRenderAt || 0);
      if (!renderQueued) {
        renderQueued = true;
        const delay = complete || !window._stationPartialRenderAt
          ? 0 : Math.max(0, 450 - sinceRender);
        setTimeout(() => requestAnimationFrame(() => {
          renderQueued = false;
          window._stationPartialRenderAt = Date.now();
          if (selectedHere() && stationLines
              && stationLines.hub.key === key) {
            renderTrackView(null, false, []);
          }
        }), delay);
      }
    }
    return obj;
  };
  const updateStatus = () => {
    if (prefetch || !selectedHere()) return;
    const elapsed = Date.now() - startedAt;
    // Counter completes with the default-tier graph: once most
    // wave-1 routes are drawn (or a hard cap passes) the slow
    // tail and wave-2 superset finish silently — Venezia graph
    // sat on "Drawing routes… 10 of 13" for ~a minute while the
    // main routes were visible in seconds (6 Dec 2026).
    if (wave1Done >= wave1Total
        || (elapsed > 6000 && wave1Done > 0)
        || elapsed > 12000) { setDiagramStatus(''); return; }
    // Plain wording first; a count only once it is genuinely
    // taking a while (>2s), so fast draws never flash numbers.
    setDiagramStatus(Date.now() - startedAt > 2000
      ? 'Drawing routes… ' + wave1Done + ' of ' + wave1Total
      : 'Drawing the routes…');
  };
  // First frame from whatever is already on hand, else board
  // spines instantly (dots load is session-cached ~18KB).
  // If dots were not loaded yet (or a previous dots fetch
  // failed), retry and recompute spines whenever they land —
  // even if some routes are already on hand (Ancona live:
  // spines never drew because dots had failed once).
  if (routeByKey.size || spineLines.length) applyPartial(false);
  if (!spineLines.length) loadStationDots().then(() => {
    if (selectedHere() || prefetch) {
      spineLines = boardSpineLines(country, key, hub.name,
        depsBoard, arrsBoard);
      if (spineLines.length) applyPartial(false);
    }
  }).catch(() => {});
  updateStatus();
  const statusTimer = setInterval(updateStatus, 500);
  const fetchWave = async (wave, deadlineMs) => {
    const missing = wantedList.filter(w => w.wave === wave
      && !routeByKey.has(serviceKey(w.serviceId)));
    const chunks = [];
    let ci = 0;
    if (missing.length) { chunks.push(missing.slice(0, 2)); ci = 2; }
    for (; ci < missing.length; ci += 3) {
      chunks.push(missing.slice(ci, ci + 3));
    }
    let next = 0;
    const worker = async () => {
      while (next < chunks.length) {
        if (!prefetch && seq !== stationLinesSeq) return;
        // Hard deadline: slow long-distance chunks (Sicily
        // crossings) must not hold "Drawing routes" for
        // minutes; spines already drew, missing trains stay
        // spine-placed and enrich on the next compute.
        if (deadlineMs && Date.now() > deadlineMs) return;
        const chunk = chunks[next++];
        try {
          const routes = await fetchStationRouteChunk(
            country, chunk.map(w => w.serviceId), atParam);
          chunk.forEach(w => {
            const route = routes[w.serviceId]
              || Object.values(routes).find(r => r
                && serviceKey(r.service_id) === serviceKey(w.serviceId));
            if (route && route.stations) {
              routeByKey.set(serviceKey(w.serviceId), route);
              if (w.wave === 1) wave1Done++;
            } else if (w.wave === 1) {
              wave1Done++;  // failed train just doesn't draw
            }
          });
        } catch (e) {
          if (wave === 1) wave1Done += chunk.length;
        }
        applyPartial(false);
        updateStatus();
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  };
  try {
    await fetchWave(1, startedAt + 14000);
    if (!prefetch && seq !== stationLinesSeq) return;
    applyPartial(false, true);
    updateStatus();
    // Wave 2 behind: zoom-in superset, silent. If the user zooms
    // in first, the tier graph simply has fewer trains until it
    // lands and redraws.
    await fetchWave(2, startedAt + 22000);
  } finally {
    clearInterval(statusTimer);
  }
  if (!prefetch && seq !== stationLinesSeq) return;
  // Last chance for board spines before the final frame: if
  // dots still had not landed, one bounded retry so a final
  // hub-only graph is never presented without spines/status.
  if (!spineLines.length) {
    await Promise.race([
      loadStationDots().catch(() => []),
      new Promise(r => setTimeout(r, 3000))]);
    spineLines = boardSpineLines(country, key, hub.name,
      depsBoard, arrsBoard);
  }
  const finalObj = applyPartial(true);
  if (selectedHere()) {
    let finalNodes = 0;
    try {
      finalNodes = stationGraphForTierOn(finalObj, LOD_DEFAULT_TIER)
        .graph.nodes.length;
    } catch (e) { /* status below still explains */ }
    setDiagramStatus(finalObj && (finalObj.stubFallback
        || finalNodes <= 2)
      ? 'Route details unavailable just now — showing '
        + 'destinations from the board.'
      : '');
  }
}
// Hover/touch/idle prefetch of a station's whole graph: boards
// first (the click needs them anyway), then the wave-1 routes
// into the retained graph, so the click lands already drawn.
// Fails silently, never renders, never changes the selection.
function prefetchStationGraph(country, key, name, idle) {
  if (!country || !key || replay) return;
  queuePrefetch('stationgraph:' + country + ':' + key, async () => {
    const [deps, arrs] = await Promise.all([
      fetchBoard(country, key, 'departure', 30).catch(() => null),
      fetchBoard(country, key, 'arrival', 30).catch(() => null)]);
    if (deps || arrs) {
      await computeStationLines(country, key, name || key, deps, arrs,
        {prefetch: true});
    }
  }, idle);
}
// ------------------------------------------------- other-train model
// James's model for other trains, shared by the line view and the
// map: ONE main line (the tracked train's route). A train sharing
// both endpoints is on the same route — its dot sits ON the main
// line, one after another with the rest, no line of its own. A
// train sharing only part of the route gets a branch that forks
// from the join station. A train sharing no station gets no line
// and no dot — it stays in the "Other trains nearby" list.
function stationMatchKeys(s) {
  // Match stations across routes by code when present, else by
  // normalised name (Belgium names carry "/Brussels-Midi" style
  // suffixes; take the first half).
  const keys = [];
  if (s.code) keys.push('c:' + s.code);
  const base = (s.name || '').split('/')[0].trim();
  keys.push('n:' + base.toLowerCase());
  // Abbreviation variants (S./Sta, Cle/Centrale, bare form)
  // so the same station from different routes merges into
  // ONE graph node instead of parallel doubles.
  if (typeof dotNameKeys === 'function') {
    dotNameKeys(base).forEach(k => keys.push('n:' + k));
  }
  return [...new Set(keys)];
}
function classifyOther(main, other) {
  const mainIdx = new Map();
  (main.stations || []).forEach((s, i) => {
    stationMatchKeys(s).forEach(k => { if (!mainIdx.has(k)) mainIdx.set(k, i); });
  });
  const shared = [];  // [{otherIdx, mainIdx}] in the other's order
  (other.stations || []).forEach((s, i) => {
    for (const k of stationMatchKeys(s)) {
      if (mainIdx.has(k)) { shared.push({otherIdx: i, mainIdx: mainIdx.get(k)}); break; }
    }
  });
  const n = (main.stations || []).length;
  const sharesOrigin = shared.some(x => x.mainIdx === 0);
  const sharesDest = shared.some(x => x.mainIdx === n - 1);
  if (sharesOrigin && sharesDest) return {kind: 'same', shared: shared};
  if (!shared.length) return {kind: 'none', shared: shared};
  return {kind: 'partial', shared: shared};
}
// The diverging stretches of a partial-share train: maximal runs
// of stations NOT on the main line. Each run forks from the shared
// station it leaves ('after': run follows the fork in the train's
// direction of travel) or joins at the shared station it reaches
// ('before': run precedes the fork).
function branchRuns(other, shared) {
  const sharedByOtherIdx = new Map(shared.map(x => [x.otherIdx, x]));
  const osts = other.stations || [];
  const runs = [];
  let i = 0;
  while (i < osts.length) {
    if (sharedByOtherIdx.has(i)) { i++; continue; }
    let j = i;
    while (j < osts.length && !sharedByOtherIdx.has(j)) j++;
    const before = sharedByOtherIdx.get(i - 1);
    const after = sharedByOtherIdx.get(j);
    runs.push({from: i, to: j - 1, fork: before || after,
               dir: before ? 'after' : 'before'});
    i = j;
  }
  return runs;
}
// Which way an other train travels RELATIVE to the main line
// (drawn origin -> destination, left -> right): +1 left->right,
// -1 right->left (a reverse working). Derived from the order in
// which it visits shared stations; a train sharing only the fork
// station falls back to where its branch lies along the main
// route's geographic axis. This drives both the triangle's
// pointing direction and which side of the fork a branch segment
// extends to — a diverging branch continues in the direction of
// travel, never doubling back over the shared stretch.
function directionSignForOther(main, other, cls, runs) {
  const shared = (cls && cls.shared) || [];
  if (shared.length >= 2) {
    let score = 0;
    for (let i = 1; i < shared.length; i++) {
      score += Math.sign(shared[i].mainIdx - shared[i - 1].mainIdx);
    }
    if (score !== 0) return score > 0 ? 1 : -1;
  }
  const msts = main.stations || [];
  const osts = other.stations || [];
  const mMapped = msts.filter(s => s.lat != null && s.lon != null);
  if (mMapped.length >= 2 && shared.length === 1 && runs && runs.length) {
    const a = mMapped[0], b = mMapped[mMapped.length - 1];
    const fork = msts[shared[0].mainIdx];
    if (!fork || fork.lat == null || fork.lon == null) return 1;
    const axisLat = b.lat - a.lat;
    const axisLon = (b.lon - a.lon) * Math.cos((a.lat || 0) * Math.PI / 180);
    const proj = s => (s.lat == null || s.lon == null) ? 0
      : ((s.lat - fork.lat) * axisLat
      + (s.lon - fork.lon) * Math.cos((fork.lat || 0) * Math.PI / 180) * axisLon);
    const run = runs[0];
    if (run.dir === 'after') {
      // Leaves the fork for the branch: travel direction is
      // whichever way along the main axis the branch lies.
      const p = proj(osts[run.from]);
      if (p !== 0) return p > 0 ? 1 : -1;
    } else {
      // Approaches the fork from the branch: it travels from
      // the branch towards the fork.
      const p = proj(osts[run.to]);
      if (p !== 0) return p < 0 ? 1 : -1;
    }
  }
  return 1;
}
// ------------------------------------------------------ markers
// James's marker language: stations are hollow circles, trains
// are orange triangles pointing in their direction of travel.
// The tracked train is the same orange triangle, bigger with a
// dark outline. One helper set for line view, map and hub so
// the shapes can never drift apart again.
function trainTriangleSvg(isTracked) {
  return '<svg viewBox="0 0 24 24" aria-hidden="true">'
    + '<polygon points="4,3 21,12 4,21" fill="#f97316" stroke="'
    + (isTracked ? '#0b2a6b' : '#ffffff') + '" stroke-width="'
    + (isTracked ? '2.5' : '1.5') + '" stroke-linejoin="round"/></svg>';
}
function stationMarkerClass(station, isSel, isHub) {
  return 'station-marker station-hollow'
    + (station && station.passed ? ' line-station-passed' : '')
    + (isHub ? ' line-station-hub' : isSel ? ' line-station-selected' : '');
}
function setTrainMarkerAngle(el, angleDeg, dirSign) {
  const angle = angleDeg == null || isNaN(angleDeg)
    ? (dirSign < 0 ? 180 : 0) : angleDeg;
  // The triangle artwork points east unrotated. Rotate the whole
  // marker (not its number label, which is a separate element)
  // to the segment being travelled: 0 on the main line left ->
  // right, 180 right -> left, and the connector's diagonal angle
  // in between. Dataset angle is the testable/rendered value.
  el.style.transform = 'translate(-50%,-50%) rotate(' + angle + 'deg)';
  el.dataset.angle = angle.toFixed(1);
  const left = Math.cos(angle * Math.PI / 180) < -0.001
    || (Math.abs(Math.cos(angle * Math.PI / 180)) <= 0.001 && dirSign < 0);
  el.dataset.direction = left ? 'left' : 'right';
  el.classList.toggle('train-direction-left', left);
  el.classList.toggle('train-direction-right', !left);
  return angle;
}
function decorateTrainMarker(el, isTracked, dirSign, angleDeg) {
  el.classList.add('train-marker', 'train-triangle');
  if (isTracked) el.classList.add('train-marker-tracked');
  el.dataset.marker = 'train';
  el.innerHTML = trainTriangleSvg(isTracked);
  setTrainMarkerAngle(el, angleDeg, dirSign);
  return el;
}
// Bearing of travel on the map, in CSS degrees from east
// (the triangle points east unrotated): the segment the train
// is on, from its progress along its own calling points.
function trainBearingDeg(route, progress) {
  const sts = (route.stations || []).filter(s => s.lat != null && s.lon != null);
  let a = null, b = null;
  if (sts.length >= 2) {
    const idx = Math.max(0, Math.min(sts.length - 2,
      Math.floor((progress || 0) * (sts.length - 1))));
    a = sts[idx]; b = sts[idx + 1];
  } else if ((route.polyline || []).length >= 2) {
    const p0 = polylinePointAt(route.polyline, progress || 0);
    const p1 = polylinePointAt(route.polyline,
      Math.min(1, (progress || 0) + 0.02));
    if (p0 && p1) { a = {lat: p0[0], lon: p0[1]}; b = {lat: p1[0], lon: p1[1]}; }
  }
  if (!a || !b) return 0;
  const dx = (b.lon - a.lon) * Math.cos((a.lat || 0) * Math.PI / 180);
  const dy = -(b.lat - a.lat);  // screen y grows southwards
  if (dx === 0 && dy === 0) return 0;
  return Math.atan2(dy, dx) * 180 / Math.PI;
}
// Faded dot = already passed, full white/blue = upcoming:
// say so on the dot itself (hover/tap), with the time.
function stationDotPassed(s) {
  const ts = s.expected_ts != null ? s.expected_ts : s.scheduled_ts;
  if (ts != null) return ts * 1000 < replayClockMs() - 60000;
  return !!s.passed;
}
function stationDotTitle(s) {
  const when = expectedTime(s) || s.scheduled || '';
  return escHtml(s.name) + ' — ' + (stationDotPassed(s)
    ? 'already passed' : 'upcoming stop')
    + (when ? ' · ' + when : '');
}
function stationDotPopup(s) {
  return '<strong>' + escHtml(s.name) + '</strong><br>'
    + (stationDotPassed(s) ? 'Already passed' : 'Upcoming stop')
    + '<br>Scheduled ' + escHtml(s.scheduled)
    + ' · Expected ' + escHtml(expectedTime(s))
    + (s.platform ? '<br>Platform ' + escHtml(s.platform) : '');
}
// Numbered stops (James, 12 Dec 2026): the tracked train's own
// stops carry their calling-order number inside the marker,
// matching the "#" column in the Stops table; the next stop is
// filled blue. Other markers (branch stations, graph nodes,
// hub) pass no number and stay plain hollow circles.
// Pane for numbered own-stop markers (created in
// ensureTrackMap): above triangles and labels so a stop number
// is never covered. Falls back to undefined (plain markerPane,
// where the high zIndexOffset still puts numbers above
// triangles) when the map is not up yet.
function numberedStopPane() {
  if (!trackMap) return undefined;
  try {
    if (!trackMap.getPane('numberedStopPane')) {
      const pane = trackMap.createPane('numberedStopPane');
      pane.style.zIndex = 660;
    }
    return 'numberedStopPane';
  } catch (e) { return undefined; }
}
// Screen boxes of the numbered own-stop markers (21px, +1px
// margin): a station label must not sit on one — flip it to
// the clear side or drop it (Bedford->Brighton, 12 Dec 2026:
// "St Albans" sat on stop #8).
function numberedStopMarkerBoxesPx() {
  const out = [];
  if (!trackMap) return out;
  (trackMapStationMarkers || []).forEach(e => {
    if (!e || e.stopNumber == null || !e.marker) return;
    let pt = null;
    try { pt = trackMap.latLngToContainerPoint(e.marker.getLatLng()); }
    catch (err) { return; }
    if (!pt || !isFinite(pt.x) || !isFinite(pt.y)) return;
    // Small (17px) markers get a 18px box: the box still
    // contains the circle, and the label check runs with
    // margin 0, so a 1px-oversized box would veto a label that
    // in fact clears the marker (Liverpool Street's right-side
    // box clears #12 by a hair at Bedford->Brighton default
    // zoom, 12 Dec 2026). The 21px markers keep their 24px box.
    const r = e.small ? 9 : 12;
    out.push({left: pt.x - r, right: pt.x + r,
      top: pt.y - r, bottom: pt.y + r,
      cx: pt.x, cy: pt.y, stopNumber: e.stopNumber});
  });
  return out;
}
// Own-stop permanent labels (endpoints / forks, tier >= 4)
// are bound 'top' at creation, but 'top' can sit on another
// stop's number — "Brighton" over #19 Haywards Heath at
// Bedford->Brighton zoomed in, 12 Dec 2026. After the spread,
// flip any such label to the first clear side (bottom, left,
// right); if no side is clear the numbered pane still paints
// the number above the label, so leave it.
function flipOwnStopLabelsClearOfNumbers() {
  if (!trackMap) return;
  const boxes = numberedStopMarkerBoxesPx();
  if (!boxes.length) return;
  (trackMapStationMarkers || []).forEach(e => {
    if (!e || !e.marker || e.stopNumber == null) return;
    const tip = e.marker.getTooltip && e.marker.getTooltip();
    if (!tip || !tip.options || !tip.options.permanent) return;
    const text = String(tip.getContent ? tip.getContent() : '');
    if (!text) return;
    let pt = null;
    try { pt = trackMap.latLngToContainerPoint(e.marker.getLatLng()); }
    catch (err) { return; }
    if (!pt || !isFinite(pt.x) || !isFinite(pt.y)) return;
    const others = boxes.filter(b => b.stopNumber !== e.stopNumber);
    const clear = dir => !others.some(b => boxesOverlapPx(
      stationLabelBoxFor(pt, text, dir), b, 2));
    const dir = tip.options.direction || 'top';
    if (clear(dir)) return;
    const next = ['bottom', 'left', 'right', 'top']
      .find(d => d !== dir && clear(d));
    if (!next) return;
    e.marker.unbindTooltip();
    e.marker.bindTooltip(escHtml(text), {permanent: true, direction: next,
      className: 'lod-label lod-station-label', interactive: false});
  });
}
function mapStationIcon(station, isSel, isHub, small, stopNumber, isNext) {
  const numbered = stopNumber != null;
  const cls = 'map-station-marker station-marker station-hollow'
    + (small ? ' map-station-small' : '')
    + (station && station.passed ? ' line-station-passed' : '')
    + (numbered ? ' map-station-numbered' : '')
    + (numbered && isNext ? ' map-station-next' : '')
    + (isHub ? ' line-station-hub' : isSel ? ' line-station-selected' : '');
  // Visual dot stays 11-21px, but the tappable icon box is
  // phone-sized (34px, 30px numbered): an 11px target under a
  // train triangle could not be tapped at all (Horsham in the
  // Ifield station view, James 14:26 20 Dec 2026). CSS centres
  // the visual dot inside the hit box.
  const hit = numbered ? 30 : 34;
  return L.divIcon({className: 'map-station-icon',
    html: '<span class="' + cls + '" data-marker="station"'
      + (numbered ? ' data-stop-number="' + stopNumber + '"' : '')
      + '>' + (numbered ? String(stopNumber) : '') + '</span>',
    iconSize: [hit, hit], iconAnchor: [hit / 2, hit / 2]});
}
// A train that has not left its origin yet is still drawn — at
// the terminus stop, faded — never omitted (a same-route train
// waiting at Trieste must be visible on 3876's line).
function trainNotDeparted(route, clockMs) {
  const p = clockMs != null ? positionAt(route, clockMs)
    : displayPosition(route);
  return !!p && p.status === 'not yet departed';
}
function mapTrainIcon(route, progress, isTracked, notDeparted) {
  const size = isTracked ? 26 : 20;
  const deg = trainBearingDeg(route, progress);
  const cls = 'map-train-marker train-marker train-triangle'
    + (isTracked ? ' train-marker-tracked line-train-tracked' : ' line-train')
    + (notDeparted ? ' train-not-departed' : '');
  return L.divIcon({className: 'map-train-icon',
    html: '<span class="' + cls + '" data-marker="train" data-bearing="'
      + deg.toFixed(1) + '"'
      + (notDeparted ? ' data-status="not-yet-departed"' : '')
      + ' style="width:' + size + 'px;height:' + size
      + 'px;transform:rotate(' + deg + 'deg)">'
      + trainTriangleSvg(isTracked) + '</span>',
    iconSize: [size, size], iconAnchor: [size / 2, size / 2]});
}
// Position in "station index" space: 0 at the first station, m-1
// at the last, fractional between stops. positionAt's progress is
// index-based, so this recovers the segment + fraction.
function posIndexAt(route, clockMs) {
  const p = positionAt(route, clockMs);
  if (!p) return null;
  const m = (route.stations || []).length;
  return (p.progress || 0) * Math.max(0, m - 1);
}
// Piecewise-linear interpolation over anchors [{at, x, y}] sorted
// by `at`, clamped at the ends. This is how a train's dot is
// mapped onto the diagram: shared stations anchor it to the main
// line, branch stations anchor it to the branch segment, and the
// stretch between fork and first branch station travels along
// the diagonal connector.
function interpAnchors(anchors, x) {
  if (!anchors.length) return null;
  // Anchors are in the train's travel order, so each segment's
  // vector is its direction of travel on the diagram — including
  // reverse workings (x decreasing) and diagonal connectors.
  const angleFor = (a, b) => Math.atan2(b.y - a.y, b.x - a.x)
    * 180 / Math.PI;
  if (x <= anchors[0].at) {
    return {x: anchors[0].x, y: anchors[0].y,
      angleDeg: anchors.length > 1 ? angleFor(anchors[0], anchors[1]) : 0};
  }
  const last = anchors[anchors.length - 1];
  if (x >= last.at) {
    return {x: last.x, y: last.y,
      angleDeg: anchors.length > 1
        ? angleFor(anchors[anchors.length - 2], last) : 0};
  }
  for (let i = 1; i < anchors.length; i++) {
    // Strict <: exactly at an intermediate station, the train
    // takes the OUTGOING segment's angle (connector at the fork,
    // horizontal branch at the first branch station).
    if (x < anchors[i].at) {
      const a = anchors[i - 1], b = anchors[i];
      const f = b.at > a.at ? (x - a.at) / (b.at - a.at) : 0;
      return {x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f,
        angleDeg: angleFor(a, b)};
    }
  }
  return {x: last.x, y: last.y, angleDeg: 0};
}
// Classify every fetched other train against the main route and
// decide what is drawn at this zoom tier: SAME-ROUTE trains
// (both directions) are NEVER LOD-filtered — they are the
// trains on the dark-blue line itself, so every one fetched is
// drawn at every tier (3876 Venezia->Trieste, 6 Dec 2026: the
// line showed only the tracked triangle while branch trains
// were drawn — relevance ranking let high-category partials
// outrank same-route regionals for the capped slots, and
// coincident/terminus same-route triangles hid under others).
// The per-tier cap thins partial/no-share others only. Branch
// lines are capped per tier too (5 at the default tier, as
// before); partial trains wholly on the main line get a dot on
// it; no-share trains (and partial trains beyond the branch
// cap) stay in the nearby list only. Shared by the line view
// and the map so both follow the same rules. The returned
// array carries totalOthers/shownOthers for the "Showing X of
// Y" hint — shown counts everything actually drawn, same-route
// included, so the hint stays truthful.
function classifyFetched(main, tier) {
  const cfg = lodTierConfig(tier == null ? currentLodTier() : tier);
  // Last line of defence for both views: a fetched route that IS
  // the tracked train (Italy id alias) or a duplicate of another
  // fetched route is never drawn as an "other" train.
  const seenKeys = new Set([serviceKey(main.service_id)]);
  const branchesIn = (showOthers ? (trackBranches || []) : []).filter(b => {
    if (!b || !b.route || !b.route.service_id) return false;
    const k = serviceKey(b.route.service_id);
    if (seenKeys.has(k)) return false;
    seenKeys.add(k);
    return true;
  });
  // Route traffic: how many fetched trains share each
  // destination — a proxy for departures-per-hour toward it on
  // this corridor, from data already fetched.
  const destCounts = {};
  branchesIn.forEach(b => {
    const d = b.route.destination || '';
    destCounts[d] = (destCounts[d] || 0) + 1;
  });
  const mainPos = displayPosition(main);
  const classified = branchesIn.map(b => {
    const cls = classifyOther(main, b.route);
    const runs = cls.kind === 'partial' ? branchRuns(b.route, cls.shared) : [];
    const pos = displayPosition(b.route);
    const proximityKm = (mainPos && pos)
      ? Math.hypot((pos.lat - mainPos.lat) * 111,
          (pos.lon - mainPos.lon) * 111
            * Math.cos(mainPos.lat * Math.PI / 180))
      : null;
    return {branch: b, route: b.route, label: b.label, cls: cls,
            runs: runs, proximityKm: proximityKm,
            traffic: destCounts[b.route.destination || ''] || 0,
            dirSign: directionSignForOther(main, b.route, cls, runs)};
  });
  const ranked = rankByRelevance(classified, c => ({
    label: c.label, operator: c.route.operator,
    matchKind: c.cls.kind, traffic: c.traffic,
    shared: c.cls.shared.length, proximityKm: c.proximityKm,
    serviceId: c.route.service_id}));
  const sameRoute = ranked.filter(c => c.cls.kind === 'same');
  const rest = ranked.filter(c => c.cls.kind !== 'same');
  // Long route: select the LOD cap spread along the route
  // (round-robin by route quarter, relevance within quarter),
  // not clustered around the tracked train — corridor trains
  // further down the route stay represented at default zoom.
  const mainN = (main.stations || []).length;
  const othersCap = othersCapForTier(tier == null ? currentLodTier() : tier);
  let restSelected;
  if (mainN >= 10 && rest.length > othersCap) {
    const quarterOf = c => {
      const shared = c.cls.shared || [];
      const pos = shared.length
        ? shared.reduce((s, x) => s + x.mainIdx, 0) / shared.length
        : 0;
      return Math.min(3, Math.floor(pos / Math.max(1, mainN - 1) * 4));
    };
    const buckets = [[], [], [], []];
    rest.forEach(c => buckets[quarterOf(c)].push(c));
    restSelected = [];
    let added = true;
    while (restSelected.length < othersCap && added) {
      added = false;
      for (const bucket of buckets) {
        if (bucket.length && restSelected.length < othersCap) {
          restSelected.push(bucket.shift());
          added = true;
        }
      }
    }
  } else {
    restSelected = rest.slice(0, othersCap);
  }
  const fetched = sameRoute.concat(restSelected);
  // Empty branches are clutter (James, 3876 line view: branch
  // lines + station-name piles with no train on them). A branch
  // is only drawn when its train is actually ON the diverging
  // stretch at the current/replay time — or zoomed in (tier
  // 3+), where the extra context is welcome. A partial train
  // still on the shared stretch keeps its triangle on the main
  // line; only its empty branch line/labels are hidden, and it
  // does not consume a branch-cap slot or count as a hidden
  // train in the hint.
  const clock = othersClockMs();
  const tierNum = tier == null ? currentLodTier() : tier;
  let branchCount = 0;
  let hiddenByBranches = 0;
  fetched.forEach(c => {
    const idx = posIndexAt(c.route, clock);
    c.trainIdx = idx;
    // A run is occupied only while the train is on the diverging
    // stretch itself — between the fork and the run's far end,
    // not merely AT the fork station, and not on the run at the
    // other end of its route. Drawing every run of a train that
    // happened to be on one of them left empty stubs
    // (Buttrio-Manzano, Sagrado-Ronchi, Gorizia-NOVA Gorica on
    // 3876's line) with no triangle on them.
    const runOccupied = run => {
      if (idx == null) return false;
      return run.dir === 'after'
        ? idx > run.fork.otherIdx && idx <= run.to
        : idx >= run.from && idx < run.fork.otherIdx;
    };
    c.onBranch = c.cls.kind === 'partial' && c.runs.some(runOccupied);
    // Branches toggle off (James, 11:41 6 Dec 2026 — Map and
    // Line both): no branch lines/labels/stations at any tier,
    // and a partial train currently on the diverging stretch
    // is hidden too (its triangle would float with no line).
    // A partial train on the shared stretch stays on the main
    // line, same-route + tracked always stay, and the nearby
    // list below is unchanged (still selectable). Branch data
    // stays loaded, so switching back on is instant.
    c.drawRuns = !showBranches ? []
      : tierNum >= 3 ? c.runs : c.runs.filter(runOccupied);
    c.drawBranch = showBranches && c.cls.kind === 'partial'
      && c.drawRuns.length > 0 && branchCount < cfg.branches;
    if (c.drawBranch) {
      c.color = BRANCH_COLORS[branchCount % BRANCH_COLORS.length];
      branchCount++;
    }
    // Every same-route AND partial corridor train gets a
    // selectable triangle (on the main line while on the shared
    // stretch, on its branch while diverging) — a branch-cap
    // overflow must not make a corridor train invisible. With
    // branches off, only the shared-stretch partials qualify.
    c.drawDot = c.cls.kind === 'same'
      || (c.cls.kind === 'partial' && (showBranches
        ? (tierNum >= LOD_DEFAULT_TIER || c.drawBranch || !c.onBranch)
        : !c.onBranch));
    if (!showBranches && c.cls.kind === 'partial' && c.onBranch) {
      hiddenByBranches++;
    }
  });
  fetched.hiddenByBranches = hiddenByBranches;
  fetched.totalOthers = Math.max(ranked.length,
    (typeof nearbyTotalOthers === 'number' ? nearbyTotalOthers : 0));
  fetched.shownOthers = fetched.filter(c => c.drawDot || c.drawBranch).length;
  return fetched;
}
// ------------------------------------------------- line label layout
// Station labels are PLANNED as explicit boxes (left/top/width/
// height in px, transform: none) before anything is drawn. The
// old scheme centred a fixed 72px label on each station and
// "clamped" the ends by dropping the transform — which left the
// first label's box starting AT the first station and extending
// 72px right, straight over the next same-side label, and let
// the last labels run past the right edge on a 12-station route
// (James's Venezia -> Trieste view: "Venezia S.lucia 22:39"
// overlapped by "Quarto D'altino", Trieste Centrale unreadable).
// Now: when stations are close together, labels stagger into
// two rows above AND two below the line (each row's labels are
// four stations apart, so they get ~116px on a phone), every
// box is clamped inside the diagram, and the diagram height
// grows to fit the rows. Train-number labels live in the inner
// band next to the line (station labels start 24px away), so
// the two can never overlap.
const LABEL_LINE_H = 13;
function estimateLabelLines(text, width, bold) {
  // Conservative wrap estimate for 11px system-ui: ~6.3px/char
  // (6.7 bold). Greedy word wrap; a word longer than the box
  // breaks across lines (overflow-wrap: break-word in CSS).
  const charW = bold ? 6.7 : 6.3;
  const avail = Math.max(24, width - 4);
  let lines = 1, cur = 0;
  String(text).split(' ').forEach(word => {
    const w = word.length * charW;
    if (w > avail) {
      if (cur > 0) lines++;
      lines += Math.ceil(w / avail) - 1;
      cur = w % avail;
    } else if (cur === 0) {
      cur = w;
    } else if (cur + charW + w <= avail) {
      cur += charW + w;
    } else {
      lines++;
      cur = w;
    }
  });
  return lines;
}
function labelBoxHeight(text, width, bold) {
  return estimateLabelLines(text, width, bold) * LABEL_LINE_H + 2;
}
function clampLabelLeft(centreX, width, diagramWidth) {
  return Math.max(2, Math.min(centreX - width / 2,
    Math.max(2, diagramWidth - width - 2)));
}
// Visible diagram window in diagram px, from the current pan/
// zoom: screenX = diagramX * scale + tx, so the viewport's
// left edge in diagram px is -tx/scale. Train labels are
// clamped to the diagram by clampLabelLeft, but a panned view
// (Fit centres on the tracked train) can still leave a label
// half off the viewport's edge ("…2496" at Fit, 13 Dec 2026).
// Pull such a label into view — but only when its triangle is
// itself visible, so a label for an off-screen train stays
// with its triangle. Applied on the 1s position tick, when
// the transform is current; render-time placement keeps the
// diagram clamp (the fit runs after it, so tx is stale there).
function lineVisibleWindow() {
  const container = document.getElementById('trackLine');
  const cw = container ? (container.clientWidth || 390) : 390;
  const s = lineZoom.scale || 1;
  const left = (-(lineZoom.tx || 0)) / s;
  return {left: left, right: left + cw / s};
}
function clampTrainLabelLeft(centreX, width, diagramWidth, triX) {
  let left = clampLabelLeft(centreX, width, diagramWidth);
  try {
    const win = lineVisibleWindow();
    if (triX >= win.left && triX <= win.right) {
      left = Math.max(win.left + 2,
        Math.min(left, win.right - width - 2));
    }
  } catch (e) { /* diagram clamp stands */ }
  return left;
}
// Plan station labels for one line (main or branch segment).
// items: [{station, x, endpoint}] in order. opts: {spacing,
// diagramWidth, outward: 'above'|'below'|null} — outward plans
// branch labels on the outer side only, so they cannot collide
// with the main line's labels. Returns {labels, aboveH, belowH}
// where each label is {station, text, left, top, width, height}
// with top RELATIVE to the line's y, and aboveH/belowH are how
// far the labels reach from the line on each side.
function planStationLabels(items, opts) {
  const spacing = opts.spacing || 56;
  const outward = opts.outward || null;
  // Rows per side: main labels alternate sides, so one row per
  // side gives each label 2*spacing; branch labels all sit on
  // one side, so one row gives only spacing. Stagger into two
  // rows when that is too narrow to read.
  const rowsPerSide = outward
    ? (spacing < 36 ? 3 : spacing < 64 ? 2 : 1)
    : (spacing < 52 ? 2 : 1);
  const perRow = outward ? rowsPerSide : rowsPerSide * 2;
  let width = Math.min(118, spacing * perRow - 10);
  // End labels clamp inward, which shifts them towards the next
  // label in their row: cap the width so a clamped end label
  // still clears that neighbour (first box right edge is
  // 2 + width; the neighbour's left edge is its centre - width/2).
  // Items may run right-to-left (a reverse working's branch), so
  // use the extreme x values, not the first/last item.
  if (items.length > perRow) {
    const minX = Math.min(...items.map(item => item.x));
    const maxX = Math.max(...items.map(item => item.x));
    width = Math.min(width,
      (minX + spacing * perRow - 8) / 1.5,
      (opts.diagramWidth - maxX + spacing * perRow - 8) / 1.5);
  }
  width = Math.max(52, width);
  const seq = outward
    ? [0, 1, 2].map(r => [outward, r]).slice(0, rowsPerSide)
    : [['above', 0], ['below', 0], ['above', 1], ['below', 1]]
        .slice(0, rowsPerSide * 2);
  // Per-label width: the end-clamp above was applied to EVERY
  // label, so an interior label on a dense route got the same
  // narrow box as the clamped ends — "West Hampstead
  // Thameslink" wrapped to three lines in an 81px box live
  // (Bedford->Brighton, 12 Dec 2026) although its same-row
  // neighbours are four slots away. A label that would wrap
  // to three lines is widened just enough to fit on two; the
  // rest keep the shared width. The time decision still uses
  // the shared width, so intermediate labels keep showing
  // name-only exactly as before.
  const baseWidth = Math.min(118, spacing * perRow - 10);
  const widthFor = (item, i, text) => {
    // Only a label that would wrap to three lines at the shared
    // width is widened, and only to the smallest width that
    // fits it on two lines — widening every label made short
    // ones collide with their neighbours and drop.
    let w = width;
    if (estimateLabelLines(text, w, false) > 2) {
      for (let cand = w + 1; cand <= baseWidth; cand++) {
        if (estimateLabelLines(text, cand, false) <= 2) {
          w = cand;
          break;
        }
      }
    }
    const step = seq.length;
    const leftN = i - step >= 0 ? items[i - step].x : null;
    const rightN = i + step < items.length ? items[i + step].x : null;
    // Same-row neighbours keep their shared-width boxes: this
    // label's box must clear them (2px gap).
    if (leftN != null) {
      w = Math.min(w, 2 * (item.x - leftN - width / 2 - 2));
    }
    if (rightN != null) {
      w = Math.min(w, 2 * (rightN - item.x - width / 2 - 2));
    }
    if (item.x - w / 2 < 2 && rightN != null) {
      w = Math.min(w, (rightN - 2) * 2 / 3);
    }
    if (item.x + w / 2 > opts.diagramWidth - 2 && leftN != null) {
      w = Math.min(w, (opts.diagramWidth - 2 - leftN) * 2 / 3);
    }
    return Math.max(52, w);
  };
  const labels = items.map((item, i) => {
    const s = item.station;
    // Crowded intermediate stops drop their time (the dot title
    // and station panel still carry it); origin/destination
    // always show name + time.
    const text = (item.endpoint || width >= 84)
      ? s.name + ' ' + s.scheduled : s.name;
    const [side, row] = seq[i % seq.length];
    const w = widthFor(item, i, text);
    return {station: s, x: item.x, idx: item.idx, text: text, side: side, row: row,
      width: w, height: labelBoxHeight(text, w, false),
      left: clampLabelLeft(item.x, w, opts.diagramWidth), top: 0};
  // No label ever renders three lines tall: a name that still
  // needs three lines at its full width is dropped (its dot,
  // number and Stops-table row still carry it) rather than
  // splitting across three rows.
  }).filter(l => estimateLabelLines(l.text, l.width, false) <= 2);
  // Row heights per side, then tops: inner row starts 24px from
  // the line (clear of the train-number band), outer row beyond
  // it with a 6px gap.
  const rowMax = {above: [0, 0, 0], below: [0, 0, 0]};
  labels.forEach(l => {
    rowMax[l.side][l.row] = Math.max(rowMax[l.side][l.row], l.height);
  });
  const extent = side => {
    if (!rowMax[side].some(h => h > 0)) return 0;
    return 24 + rowMax[side][0]
      + (rowMax[side][1] ? 6 + rowMax[side][1] : 0)
      + (rowMax[side][2] ? 6 + rowMax[side][2] : 0);
  };
  labels.forEach(l => {
    const before = rowMax[l.side].slice(0, l.row)
      .reduce((sum, h) => sum + (h ? h + 6 : 0), 0);
    l.top = l.side === 'above'
      ? -24 - before - l.height
      : 24 + before;
  });
  return {labels: labels, aboveH: extent('above'),
          belowH: extent('below'), width: width,
          rowsPerSide: rowsPerSide};
}
// Line-diagram zoom compensation: the font is counter-scaled
// (11px*--lzc, set by applyLineTransform as fitScale/scale),
// so a label box planned in diagram px at fit scale must grow
// by the same ratio or the text wraps and is cut at zoom-out
// (Blackfriars / Hampstead, 12 Dec 2026). Computed from
// lineZoom, so it is current during a render and on ticks.
function lineZoomLzc() {
  return (lineZoom.fitScale || 1) / (lineZoom.scale || 1);
}
// Rendered box of a planned station label at the current zoom:
// width/height and the distance from the line all scale by
// lzc, so row gaps are preserved (tops scale too).
function scaledPlannedLabelBox(plan, lineY, lzc) {
  const w = plan.width * lzc, h = plan.height * lzc;
  const cx = plan.left + plan.width / 2;
  return {l: cx - w / 2, r: cx + w / 2,
    t: lineY + plan.top * lzc,
    b: lineY + (plan.top + plan.height) * lzc};
}
function drawPlannedLabel(inner, plan, lineY, cls, dataset) {
  const el = document.createElement('div');
  el.className = cls;
  // The box is planned in diagram px at fit scale, but the font
  // is counter-scaled (11px*--lzc): at zoom-out a fixed box
  // stays put while the text grows, so it wraps and is cut
  // (Blackfriars / Hampstead, 12 Dec 2026). Left/top are the
  // render-time position; width/height are calc() so they track
  // --lzc live through zooms that do not re-render.
  const lzc = lineZoomLzc();
  const box = scaledPlannedLabelBox(plan, lineY, lzc);
  el.style.left = box.l + 'px';
  el.style.top = box.t + 'px';
  el.style.width = 'calc(' + plan.width + 'px*var(--lzc,1))';
  el.style.height = 'calc(' + plan.height + 'px*var(--lzc,1))';
  el.style.transform = 'none';
  el.style.textAlign = 'center';
  el.textContent = plan.text;
  if (dataset) Object.assign(el.dataset, dataset);
  inner.appendChild(el);
  return el;
}
function setDiagramLegend(stationMode) {
  const r1 = document.getElementById('legendRoute1');
  const r2 = document.getElementById('legendRoute2');
  const yours = document.getElementById('legendYourTrain');
  const other = document.getElementById('legendOtherTrain');
  if (!r1 || !r2 || !yours || !other) return;
  const passed = document.getElementById('legendStopPassed');
  const upcomingText = document.getElementById('legendStopUpcomingText');
  const route2Item = document.getElementById('legendRoute2Item');
  if (stationMode) {
    // Edge shading is traffic: darkest = busiest segment.
    r1.textContent = 'busiest route';
    r2.textContent = 'quieter route';
    if (route2Item) route2Item.style.display = '';
    yours.style.display = 'none';
    other.textContent = 'train';
    if (passed) passed.style.display = 'none';
    if (upcomingText) upcomingText.textContent = 'station';
  } else {
    r1.textContent = 'tracked route';
    r2.textContent = 'other route';
    // No branch lines drawn with the Branches toggle off.
    if (route2Item) route2Item.style.display = showBranches ? '' : 'none';
    yours.style.display = '';
    other.textContent = 'other train';
    // Faded dot = the train has already passed that stop;
    // full white/blue = still to come (James asked, 6 Dec 2026).
    if (passed) passed.style.display = '';
    if (upcomingText) upcomingText.textContent = 'upcoming stop';
  }
}
function renderTrackView(r, fit, others) {
  // One shared diagram, two explicit views. Background train
  // refreshes must not draw over Station view, and retained
  // station graph must not draw over Train view.
  setDiagramLegend(trackMode === 'station');
  updateZoomButtons();
  if (trackMode === 'station') {
    if (stationLines && trackSelected
        && stationLines.hub.key === trackSelected.key
        && stationLines.hub.country === trackSelected.country) {
      renderStationLines(fit);
    } else {
      renderStationPlaceholder();
    }
    return;
  }
  const route = r || (trackData && trackData.tracked);
  if (!route) { clearTrackRender(); return; }
  const list = others || (trackData && trackData.others) || [];
  if (trackView === 'line') { renderLineView(route, list); return; }
  renderTrackMap(route, fit, list);
}

// First-render placeholder for Station view (Milano live check:
// map blank white 25-40s, then Europe-wide, then Milano; line
// only a central dot 10-20s). The diagram must never be a
// blank panel while boards/graph load: map opens centred on
// the hub at hub zoom with tiles, hub marker and other-station
// dots, routes draw progressively over it; line shows a hub +
// corridor-stub skeleton. Hub coords come from the selection
// (dot/route-station click) or the station-dots dataset.
function hubCoordsForSelected() {
  if (!trackSelected) return null;
  if (validLatLon([trackSelected.lat, trackSelected.lon])) {
    return [trackSelected.lat, trackSelected.lon];
  }
  if (stationDotsData) {
    const hit = findDotForPlace(stationDotsData,
      trackSelected.country, trackSelected.name,
      trackSelected.key);
    if (hit) return [hit.lat, hit.lon];
  }
  return null;
}
function renderStationPlaceholder() {
  if (!trackSelected) { clearTrackRender(); return; }
  const key = trackSelected.country + ':' + trackSelected.key
    + ':' + trackView;
  if (window._stationPlaceholderKey === key) return;
  window._stationPlaceholderKey = key;
  document.getElementById('trackSpreadNote').style.display = 'none';
  clearLodHint();
  if (trackView === 'line') {
    const inner = document.getElementById('trackLineInner');
    const container = document.getElementById('trackLine');
    const W = (container && container.clientWidth) || 390;
    const H = 340;
    inner.innerHTML = '';
    inner.style.transform = '';
    if (container) container.style.height = '340px';
    inner.dataset.skeleton = 'station';
    inner.style.width = W + 'px';
    inner.style.height = H + 'px';
    const cx = W / 2, cy = H / 2;
    const floorKey = trackSelected.country + ':' + trackSelected.key;
    if (!window._stationLineFloor
        || window._stationLineFloor.key !== floorKey) {
      window._stationLineFloor = {key: floorKey, height: 0};
    }
    window._stationLineFloor.height =
      Math.max(window._stationLineFloor.height, H);
    const addEl = (cls, styles, text) => {
      const el = document.createElement('div');
      el.className = cls;
      Object.assign(el.style, styles);
      if (text != null) el.textContent = text;
      inner.appendChild(el);
      return el;
    };
    // Corridor stubs radiating from the hub (schematic, faded):
    // the shape of what is coming, replaced by real routes.
    [0.15, 0.85, 1.5, 2.2, 2.9, 3.7, 4.4, 5.2].forEach((ang, i) => {
      const len = 92 + (i % 3) * 34;
      const ex = cx + Math.cos(ang) * len;
      const ey = cy + Math.sin(ang) * len * 0.78;
      addEl('station-graph-edge', {
        left: cx + 'px', top: (cy - 2) + 'px',
        width: Math.hypot(ex - cx, ey - cy) + 'px', height: 'calc(4px*var(--lzc,1))',
        background: '#93c5fd', opacity: '0.55',
        transform: 'rotate(' + Math.atan2(ey - cy, ex - cx) + 'rad)'});
      addEl('line-dot station-graph-node station-marker station-hollow',
        {left: ex + 'px', top: ey + 'px', opacity: '0.55'});
    });
    const hubDot = addEl(
      'line-dot station-graph-node station-marker station-hollow '
        + 'line-station-hub',
      {left: cx + 'px', top: cy + 'px'});
    hubDot.dataset.marker = 'station';
    hubDot.dataset.name = trackSelected.name;
    addEl('station-graph-label station-graph-label-hub', {
      left: (cx - 70) + 'px', top: (cy - 34) + 'px',
      width: '140px', height: '15px'}, trackSelected.name);
    addEl('station-graph-label', {
      left: (cx - 70) + 'px', top: (cy + 16) + 'px',
      width: '140px', height: '15px', color: '#64748b'},
      'Drawing routes…');
    return;
  }
  // Map placeholder.
  document.getElementById('trackFallback').style.display = 'none';
  if (typeof L === 'undefined') return;
  ensureTrackMap();
  trackLayerGroup.clearLayers(); trackLayerGroup._ferryLabel = null;
  trackMapTrainMarkers = [];
  trackMapStationMarkers = [];
  const hubPt = hubCoordsForSelected();
  if (!hubPt) {
    // Coords not known yet: load dots (18KB, session-cached)
    // and re-render centred as soon as they land; tiles are
    // already loading meanwhile, status line explains.
    // ONE retry per station, and never when dots are already
    // loaded: loadStationDots() then resolves instantly, so
    // re-rendering here looped in microtasks forever and froze
    // the page (Reggio CAL CLE / Villa S.Giovanni map hang,
    // 6 Dec 2026). Unknown hub stays on the placeholder view;
    // board spines/routes centre it when they land.
    const dotsLoaded = !!(stationDotsData
      && stationDotsData.length);
    if (!dotsLoaded
        && window._stationPlaceholderDotsKey !== key) {
      window._stationPlaceholderDotsKey = key;
      loadStationDots().then(() => {
        if (trackMode === 'station' && trackSelected
            && !(stationLines && stationLines.hub
              && stationLines.hub.key === trackSelected.key)
            && hubCoordsForSelected()) {
          window._stationPlaceholderKey = null;
          renderStationPlaceholder();
        }
      });
    }
    return;
  }
  mapZoomFocus = hubPt;
  mapFittingZoom = true;
  try { trackMap.setView(hubPt, 9, {animate: false}); }
  finally { mapFittingZoom = false; }
  mapBaseZoom = 9;
  mapLodTier = LOD_DEFAULT_TIER; mapLodStepsOut = 0;
  const marker = L.marker(hubPt,
    {icon: mapStationIcon({name: trackSelected.name}, false, true, false),
     zIndexOffset: 600})
    .bindTooltip(escHtml(trackSelected.name), {permanent: true,
      direction: 'top', className: 'lod-label lod-hub-label',
      interactive: false})
    .addTo(trackLayerGroup);
  trackMapStationMarkers.push({marker: marker, expectedTs: null,
    name: trackSelected.name,
    isSel: false, isHub: true, small: false, passedShown: false});
  trackMap.invalidateSize();
  renderOtherStationDots();
}
function renderStationLines(fit) {
  window._stationPlaceholderKey = null;
  if (trackView === 'line') { renderStationLinesLine(); return; }
  renderStationLinesMap(fit);
}
// Trains sitting at (nearly) the same place — a same-route
// train coincident with the tracked one, two not-yet-departed
// trains at a terminus — would hide under one marker. Cluster
// trains within ~200m of each other (proximity, not rounded
// keys: trains 150m apart either side of a rounding boundary
// used to miss each other and overlap) and spread the cluster
// around a small ring so every train is visible and clickable.
// The tracked train stays at its true position, prominent on
// top; the others ring around it. Returns {positions, spread}
// where positions are the display lat/lon per train, same order.
// Spread radius in screen terms: clustered trains must end up
// at least ~24px apart (a 20px triangle plus a gap), whatever
// the zoom — a fixed degree radius is ~7px at zoom 6 and ~60px
// zoomed in. 28px of radius puts two ring neighbours ~48px
// apart and adjacent ring members >24px apart.
function spreadRadiusDeg(spanLat) {
  let h = 600;
  try {
    if (trackMap && trackMap.getSize) h = trackMap.getSize().y || 600;
  } catch (e) { /* viewless map */ }
  return (spanLat || 0.1) / h * 28;
}
function spreadTrainPositions(trains, radiusDeg) {
  const valid = trains.map(t => t.position
    && validLatLon([t.position.lat, t.position.lon]));
  // Everything below is computed in SCREEN pixels, then
  // converted back to degrees at the end: the old version did
  // its arithmetic in degrees with a 28px ring radius, so at a
  // zoom-5 span (30deg) that ring was ~1.4deg = ~200km and hub
  // triangles landed in the Tyrrhenian Sea (live 12 Dec 2026).
  // radiusDeg is the degree value of a 28px radius, so 1px =
  // radiusDeg/28 degrees of latitude.
  const r0 = radiusDeg || 0.0022;
  const degPerPx = r0 / 28;
  const meanLat = trains.reduce((s, t) => s
    + ((t.position && t.position.lat) || 0), 0)
    / Math.max(1, trains.length);
  const cosLat = Math.max(0.2, Math.cos(meanLat * Math.PI / 180));
  const toPx = (lat, lon) => [lon * cosLat / degPerPx, -lat / degPerPx];
  const parent = trains.map((t, i) => i);
  const find = i => parent[i] === i ? i : (parent[i] = find(parent[i]));
  // Group trains whose markers would overlap (<20px apart).
  const pts = trains.map(t => (t.position
    ? toPx(t.position.lat, t.position.lon) : null));
  trains.forEach((t, i) => {
    if (!valid[i]) return;
    trains.forEach((u, j) => {
      if (j <= i || !valid[j]) return;
      if (Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]) < 20) {
        parent[find(i)] = find(j);
      }
    });
  });
  const grouped = {};
  trains.forEach((t, i) => {
    if (valid[i]) (grouped[find(i)] = grouped[find(i)] || []).push(i);
  });
  const positions = trains.map(t => [t.position.lat, t.position.lon]);
  const groups = [];
  let spread = false;
  Object.values(grouped).forEach(idx => {
    if (idx.length < 2) {
      groups.push({members: idx, collapsed: false,
        centre: [trains[idx[0]].position.lat,
          trains[idx[0]].position.lon]});
      return;
    }
    spread = true;
    const centre = idx.find(i => trains[i].isTracked);
    const ring = idx.filter(i => i !== centre);
    const meanOf = list => [
      list.reduce((s, i) => s + trains[i].position.lat, 0) / list.length,
      list.reduce((s, i) => s + trains[i].position.lon, 0) / list.length];
    const c = centre != null
      ? [trains[centre].position.lat, trains[centre].position.lon]
      : meanOf(idx);
    // Ring radius for a 22px chord between adjacent members.
    // No pixel cap: separating 8 coincident trains needs a
    // ~29px ring, which is only ~4km at a fit zoom. The guard
    // is geographic instead (below): if even that radius would
    // move a marker further than ~13km, the group collapses.
    const ringPx = ring.length > 1
      ? Math.max(10, 22 / (2 * Math.sin(Math.PI / ring.length)))
      : 16;
    const maxAxisOffPx = ring.length > 1 ? (ring.length - 1) / 2 * 22 : 16;
    // Geographic collapse: when the spread would move a marker
    // further than ~13km (0.12deg) the map is too zoomed out
    // for spreading to mean anything — the group collapses to
    // its mean and the callers draw ONE "+n" marker there
    // instead of scattering triangles across the sea (live
    // 12 Dec 2026: a 28px ring at a 30deg span is ~200km).
    // Zooming in separates them (the cluster marker zooms in
    // on click).
    if (Math.max(ringPx, maxAxisOffPx) * degPerPx > 0.12) {
      const m = centre != null ? meanOf(ring) : meanOf(idx);
      ring.forEach(i => { positions[i] = [m[0], m[1]]; });
      groups.push({members: idx, collapsed: true, centre: m});
      return;
    }
    groups.push({members: idx, collapsed: false, centre: c});
    // ONE axis per group: spreading each train along its OWN
    // bearing puts two opposite-direction trains on the same
    // spot — +11px along bearing θ and +11px along θ+180° are
    // the same point (Three Bridges, 12 Dec 2026: the Bognor
    // up train and the Portsmouth down train drew on top of
    // each other at Crawley, 0.0px apart). The axis is the
    // first ring member's bearing (the group's route
    // direction); slots along it separate opposite trains by
    // 22px, and the snap onto each train's own line preserves
    // the along-line gap. Trains with no bearing fall back to
    // the ring.
    const axisBearing = ring
      .map(i => trains[i].bearingDeg)
      .find(b => b != null && isFinite(b));
    ring.forEach((trainIdx, k) => {
      if (axisBearing != null) {
        // Spread ALONG the shared route axis (bearing = CSS
        // deg from east), never a ring: at Trieste the ring
        // put hub triangles SW in the sea (James 14:40).
        // Slots are 22px apart along the line, a single ring
        // member sits 16px out — all in pixels, never in the
        // old degree step (up to 2.8deg at zoom 5).
        const rad = axisBearing * Math.PI / 180;
        const offPx = ring.length > 1
          ? (k - (ring.length - 1) / 2) * 22 : 16;
        const offDeg = offPx * degPerPx;
        positions[trainIdx] = [
          c[0] - Math.sin(rad) * offDeg,
          c[1] + Math.cos(rad) * offDeg / cosLat];
        return;
      }
      // Ring: radius in degrees from the pixel radius, lon
      // divided by cos(lat) so the ring is a true circle on
      // screen, not a degree-ellipse.
      const rDeg = ringPx * degPerPx;
      const angle = (2 * Math.PI * k) / ring.length
        + (centre != null ? Math.PI / 4 : 0);
      positions[trainIdx] = [
        c[0] + rDeg * Math.sin(angle),
        c[1] + rDeg * Math.cos(angle) / cosLat];
    });
  });
  return {positions: positions, spread: spread, groups: groups};
}
// Hub-label collision (Roma Termini, zoomed out, 12 Dec 2026):
// the permanent hub tooltip sits above the hub dot, and train
// markers just north of the hub — or a collapsed "+n" cluster
// at the hub itself — end up underneath it, unreadable and
// effectively hidden. Nudge those markers just clear of the
// label box, in SCREEN pixels only, by the smallest move that
// clears both the label and the hub dot: markers clearly north
// of the hub lift above the label (staying on their own side
// of the hub), markers at the hub drop below the hub dot +
// halo (down from the label alone would land on the dot).
// Never more than ~40px, never in degrees — the old
// degree-space spread shoved markers ~200km into the sea.
function hubLabelBoxPx() {
  if (!trackMap || trackMode !== 'station'
      || !stationLines || !stationLines.hub) return null;
  const hub = stationLines.hub;
  const pt = mapZoomFocus && validLatLon(mapZoomFocus)
    ? mapZoomFocus : (validLatLon([hub.lat, hub.lon])
      ? [hub.lat, hub.lon] : null);
  if (!pt) return null;
  let p;
  try { p = trackMap.latLngToContainerPoint(pt); }
  catch (e) { return null; }
  // "Roma Termini" at 11px bold is ~6.5px/char + padding; the
  // tooltip sits ~4px above the dot and is ~30px tall incl.
  // its arrow. Generous on purpose: a marker the label merely
  // grazes is still unreadable.
  const halfW = Math.min(110, Math.max(34,
    ((hub.name || '').length * 6.5 + 12) / 2));
  return {left: p.x - halfW, right: p.x + halfW,
    top: p.y - 34, bottom: p.y - 4, hubX: p.x, hubY: p.y};
}
function clearOfHubLabel(display) {
  if (!display || !trackMap) return display;
  const box = hubLabelBoxPx();
  if (!box) return display;
  let pt;
  try { pt = trackMap.latLngToContainerPoint(display); }
  catch (e) { return display; }
  const r = 12; // half a 20px train triangle + a gap
  if (pt.x + r < box.left || pt.x - r > box.right
      || pt.y + r < box.top || pt.y - r > box.bottom) return display;
  const upY = box.top - r - 2;
  const downY = box.hubY + 26;
  const newY = pt.y < box.hubY - 11 ? upY : downY;
  let out;
  try { out = trackMap.containerPointToLatLng([pt.x, newY]); }
  catch (e) { return display; }
  return [out.lat, out.lng];
}
// A train triangle must sit ON its own route line (James,
// Three Bridges + 16:05 Victoria -> Portsmouth, 12 Dec 2026):
// spread offsets and the hub-label nudge pushed triangles
// kilometres off their lines (11612514 Peterborough 4.4km off
// at Three Bridges; 11612518 4.1km off). Snap a display
// position to the nearest point on the train's own drawn
// polyline (calling points + corridor expansion — the same
// geometry the line is drawn with), so a triangle can slide
// along its line but never leave it.
function nearestPointOnPolyline(lat, lon, pts) {
  const kx = Math.cos(lat * Math.PI / 180) * 111.32;
  const px = lon * kx, py = lat * 111.32;
  let best = null, bestD2 = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const ax = pts[i - 1][1] * kx, ay = pts[i - 1][0] * 111.32,
      bx = pts[i][1] * kx, by = pts[i][0] * 111.32;
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + t * dx, cy = ay + t * dy;
    const d2 = (px - cx) * (px - cx) + (py - cy) * (py - cy);
    if (d2 < bestD2) {
      bestD2 = d2;
      best = [cy / 111.32, cx / kx];
    }
  }
  return best;
}
const routeDrawnPointsCache = new WeakMap();
function routeDrawnPoints(route, country) {
  if (!route || !route.stations) return null;
  // Corridor expansion depends on the dots dataset, which
  // loads once per page: a cached entry computed before the
  // dots arrived (chord-only) is stale once they land.
  const dotsLoaded = !!(stationDotsData && stationDotsData.length);
  const cached = routeDrawnPointsCache.get(route);
  if (cached && cached.dotsLoaded === dotsLoaded) return cached.pts;
  const filled = filledStationPoints(route.stations, country)
    .filter(validLatLon);
  if (filled.length < 2) return null;
  const expanded = expandCorridor(filled);
  const pts = (expanded && expanded.pts && expanded.pts.length >= 2)
    ? expanded.pts : filled;
  // expandCorridor can repeat the first point of a leg.
  const out = [];
  pts.forEach(p => {
    const last = out[out.length - 1];
    if (!last || Math.abs(last[0] - p[0]) > 1e-9
        || Math.abs(last[1] - p[1]) > 1e-9) out.push(p);
  });
  const result = out.length >= 2 ? out : null;
  routeDrawnPointsCache.set(route, {pts: result, dotsLoaded});
  return result;
}
function snapDisplayToRoute(display, route, country) {
  if (!display || !validLatLon(display)) return display;
  const pts = routeDrawnPoints(route, country);
  if (!pts) return display;
  return nearestPointOnPolyline(display[0], display[1], pts)
    || display;
}
// Like clearOfHubLabel, but the marker stays ON its route: if
// the snapped position falls inside the hub label box, slide
// ALONG the line to the nearest point outside the box (sampled
// in screen px) instead of dropping straight down off the line
// (Three Bridges, 12 Dec 2026: two triangles floating south of
// the hub, off their lines). Falls back to the old behaviour
// when no on-line point clears the box. Deliberately the
// NEAREST outside-box point: avoiding other markers here
// pushed Roma trains 163px from their true spot (12 Dec
// 2026) — marker separation is separateFromPlacedMarkers'
// job, after this slide.
function clearOfHubLabelOnLine(display, routePts) {
  if (!display || !trackMap || !routePts || routePts.length < 2) {
    return clearOfHubLabel(display);
  }
  const box = hubLabelBoxPx();
  if (!box) return display;
  let pt;
  try { pt = trackMap.latLngToContainerPoint(display); }
  catch (e) { return display; }
  const r = 12;
  if (pt.x + r < box.left || pt.x - r > box.right
      || pt.y + r < box.top || pt.y - r > box.bottom) return display;
  // Sample the line in ~4px steps and take the nearest sample
  // outside the box.
  let best = null, bestD2 = Infinity;
  for (let i = 1; i < routePts.length; i++) {
    let a, b;
    try {
      a = trackMap.latLngToContainerPoint(routePts[i - 1]);
      b = trackMap.latLngToContainerPoint(routePts[i]);
    } catch (e) { continue; }
    const segLen = Math.hypot(b.x - a.x, b.y - a.y);
    const steps = Math.max(1, Math.ceil(segLen / 4));
    for (let k = 0; k <= steps; k++) {
      const x = a.x + (b.x - a.x) * k / steps;
      const y = a.y + (b.y - a.y) * k / steps;
      if (x + r < box.left || x - r > box.right
          || y + r < box.top || y - r > box.bottom) {
        const d2 = (x - pt.x) * (x - pt.x) + (y - pt.y) * (y - pt.y);
        if (d2 < bestD2) { bestD2 = d2; best = [x, y]; }
      }
    }
  }
  if (!best) return clearOfHubLabel(display);
  let out;
  try { out = trackMap.containerPointToLatLng(best); }
  catch (e) { return display; }
  return [out.lat, out.lng];
}
// Container points of the train markers placed so far in the
// current render, for separateFromPlacedMarkers' avoid list.
function placedTrainMarkerPointsPx() {
  const out = [];
  if (!trackMap) return out;
  (trackMapTrainMarkers || []).forEach(m => {
    if (!m || !m.latLng) return;
    try {
      const p = trackMap.latLngToContainerPoint(m.latLng);
      if (p && isFinite(p.x) && isFinite(p.y)) out.push(p);
    } catch (e) { /* skip */ }
  });
  return out;
}
// After snapping, two trains can still land on the same point:
// a train at a terminus has nowhere to go behind the route
// start, so every spread slot on that side clamps to the start
// point (Brighton, 12 Dec 2026: the Bedford and Cambridge
// trains both drew at Brighton, 0.0px apart), and two trains
// slid out of the hub label box along a shared leg take the
// same nearest-outside sample (Crawley, 12 Dec 2026, 0.0px
// apart). Slide along the train's own line to the nearest point
// at least 18px clear of every already-placed train marker;
// the marker stays on its line. A train with no drawable route
// (fewer than two mapped stops) has no line: sample a ring
// around its spot instead, so it still separates. The search is
// bounded to 60px from the snapped position: a marker must not
// wander far from its true spot to escape a crowd (Roma, 12 Dec
// 2026: an unbounded slide moved a train 163px). If no point on
// the line within 60px qualifies, keep the snapped position.
// Only runs when the marker actually collides, so the sampling
// costs nothing for separated trains. Not applied to collapsed
// "+n" clusters: a cluster IS a deliberate coincidence, and
// its position fidelity (near the hub) matters more than
// separation from a nearby single marker.
function separateFromPlacedMarkers(display, routePts, avoidStations) {
  if (!display || !trackMap) {
    return display;
  }
  const avoid = placedTrainMarkerPointsPx();
  if (avoidStations) {
    // A train waiting AT a station (Bedford train at Horsham in
    // the Ifield view) sat exactly on the station dot and ate
    // every tap meant for it. Slide it along its line clear of
    // station dots, like train-train separation, so dot and
    // triangle are both tappable.
    let size = null;
    try { size = trackMap.getSize(); } catch (e) { /* viewless */ }
    (trackMapStationMarkers || []).forEach(e => {
      if (!e || !e.marker || !e.marker.getLatLng) return;
      try {
        const p = trackMap.latLngToContainerPoint(e.marker.getLatLng());
        if (p && isFinite(p.x) && isFinite(p.y)
            && (!size || (p.x > -40 && p.y > -40
              && p.x < size.x + 40 && p.y < size.y + 40))) {
          avoid.push(p);
        }
      } catch (err) { /* skip */ }
    });
  }
  if (!avoid.length) return display;
  let pt;
  try { pt = trackMap.latLngToContainerPoint(display); }
  catch (e) { return display; }
  if (!pt || !isFinite(pt.x) || !isFinite(pt.y)) return display;
  if (avoid.every(a => Math.hypot(pt.x - a.x, pt.y - a.y) >= 18)) {
    return display;
  }
  // The slide must not put the marker back under the hub label
  // it was just slid out of (Roma, 12 Dec 2026: the nearest
  // clear sample sat inside the label box, so two trains ended
  // up under "Roma Termini" again): eligible samples must also
  // clear the hub label box, when one exists.
  let box = null;
  try { box = hubLabelBoxPx(); } catch (e) { box = null; }
  const r = 12;
  const clearOfBox = (x, y) => !box
    || x + r < box.left || x - r > box.right
    || y + r < box.top || y - r > box.bottom;
  let best = null, bestD2 = Infinity;
  const consider = (x, y) => {
    if (!clearOfBox(x, y)) return;
    if (!avoid.every(q => Math.hypot(x - q.x, y - q.y) >= 18)) return;
    const d2 = (x - pt.x) * (x - pt.x) + (y - pt.y) * (y - pt.y);
    if (d2 > 60 * 60) return;
    if (d2 < bestD2) { bestD2 = d2; best = [x, y]; }
  };
  if (routePts && routePts.length >= 2) {
    for (let i = 1; i < routePts.length; i++) {
      let a, b;
      try {
        a = trackMap.latLngToContainerPoint(routePts[i - 1]);
        b = trackMap.latLngToContainerPoint(routePts[i]);
      } catch (e) { continue; }
      const segLen = Math.hypot(b.x - a.x, b.y - a.y);
      const steps = Math.max(1, Math.ceil(segLen / 4));
      for (let k = 0; k <= steps; k++) {
        consider(a.x + (b.x - a.x) * k / steps,
          a.y + (b.y - a.y) * k / steps);
      }
    }
  } else {
    // No drawable route (fewer than two mapped stops): there
    // is no line to slide along, so sample a ring around the
    // spot instead. The position is already an estimate; a
    // <=60px nudge keeps triangles clickable and distinct
    // rather than stacked 0.0px apart (Luton pair, 12 Dec
    // 2026: one of the pair had no drawn route, so the slide
    // was skipped entirely).
    for (const radius of [22, 34, 48, 60]) {
      for (let k = 0; k < 12; k++) {
        const a = (2 * Math.PI * k) / 12;
        consider(pt.x + radius * Math.cos(a),
          pt.y + radius * Math.sin(a));
      }
      if (best) break;
    }
  }
  if (!best) return display;
  let out;
  try { out = trackMap.containerPointToLatLng(best); }
  catch (e) { return display; }
  return [out.lat, out.lng];
}
// Numbered stops at the default fit zoom (Bedford->Brighton,
// 12 Dec 2026): the Three Bridges->Brighton stops sit 8-16px
// apart while the numbered markers are 21px wide, so
// neighbouring numbers cover each other (#18/#20/#21/#23
// unreadable). Spread the markers apart ALONG the drawn route
// — never off it — just enough to read: relax their arc
// positions along the route (screen px) to 20px apart, one
// forward pass then one backward, so the displacement is
// shared across the cluster instead of piling onto the
// terminus. Runs after the fit, when container points are
// true; markers off screen keep their true positions.
// Recomputed from the true positions on every render, so it
// never accumulates.
function spreadNumberedStopMarkers(route) {
  if (!trackMap || !route) return;
  const entries = (trackMapStationMarkers || [])
    .filter(e => e && e.stopNumber != null && e.marker);
  if (entries.length < 2) return;
  const routePts = routeDrawnPoints(route, route.country);
  if (!routePts || routePts.length < 2) return;
  // Sample the drawn route in screen px, ~4px steps.
  const samples = [];
  for (let i = 1; i < routePts.length; i++) {
    let a, b;
    try {
      a = trackMap.latLngToContainerPoint(routePts[i - 1]);
      b = trackMap.latLngToContainerPoint(routePts[i]);
    } catch (e) { continue; }
    if (!a || !b || !isFinite(a.x) || !isFinite(b.x)) continue;
    const segLen = Math.hypot(b.x - a.x, b.y - a.y);
    const steps = Math.max(1, Math.ceil(segLen / 4));
    for (let k = 0; k < steps; k++) {
      samples.push({x: a.x + (b.x - a.x) * k / steps,
        y: a.y + (b.y - a.y) * k / steps});
    }
  }
  let endPt = null;
  try { endPt = trackMap.latLngToContainerPoint(
    routePts[routePts.length - 1]); } catch (e) { /* */ }
  if (!endPt || !isFinite(endPt.x) || !isFinite(endPt.y)) return;
  samples.push(endPt);
  const cum = [0];
  for (let i = 1; i < samples.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(samples[i].x - samples[i - 1].x,
      samples[i].y - samples[i - 1].y));
  }
  const total = cum[cum.length - 1];
  if (total <= 0) return;
  const pointAt = s => {
    s = Math.max(0, Math.min(total, s));
    let lo = 0, hi = cum.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] < s) lo = mid + 1; else hi = mid;
    }
    const i = Math.max(1, lo);
    const segLen = cum[i] - cum[i - 1];
    const f = segLen ? (s - cum[i - 1]) / segLen : 0;
    return {x: samples[i - 1].x + (samples[i].x - samples[i - 1].x) * f,
      y: samples[i - 1].y + (samples[i].y - samples[i - 1].y) * f};
  };
  const arcAt = pt => {
    let best = 0, bestD2 = Infinity;
    for (let i = 0; i < samples.length; i++) {
      const d2 = (samples[i].x - pt.x) * (samples[i].x - pt.x)
        + (samples[i].y - pt.y) * (samples[i].y - pt.y);
      if (d2 < bestD2) { bestD2 = d2; best = i; }
    }
    return cum[best];
  };
  // Every marker spreads, on-screen or off: after zooming in,
  // the route ends run off the viewport, and excluding them
  // left Preston Park/Brighton 11.7px apart at zoom 9
  // (Bedford->Brighton, 12 Dec 2026) — the user pans there
  // next and the numbers still collide.
  const MIN_SEP = 16;
  const arcs = entries.map(e => {
    let pt = null;
    try { pt = trackMap.latLngToContainerPoint(e.marker.getLatLng()); }
    catch (err) { return null; }
    if (!pt || !isFinite(pt.x) || !isFinite(pt.y)) return null;
    return arcAt(pt);
  });
  const idxs = entries.map((_, i) => i).filter(i => arcs[i] != null);
  if (idxs.length < 2) return;
  // Minimum-displacement relaxation: each marker stays as close
  // as possible to its true arc position while keeping MIN_SEP
  // between neighbours and staying on the line. A forward-then-
  // backward pass cannot do this: on Bedford->Brighton the
  // 24 markers need 23 gaps along a 418px route, so the forward
  // cascade alone pushes the tail 80px past the end, and
  // shifting it back (then clamping) collapsed stops 21-24 onto
  // Brighton (12 Dec 2026). Coordinate descent instead: each
  // marker is clamped between its neighbours, sweeping both
  // ways until it settles — the push spreads into the route's
  // long slack legs (St Albans->West Hampstead, London
  // Bridge->East Croydon) instead of piling up at one end.
  const pos = idxs.map(i => arcs[i]);
  // Per-pair required arc gaps. Arc distance overstates
  // screen separation where the line bends (London
  // Bridge->East Croydon: 16px of arc reads 14.1px on
  // screen; Gatwick->Three Bridges similar), so measure each
  // pair's screen/arc ratio at its current positions and
  // require enough arc to read 15.5px on screen (a margin
  // over the 15px floor for the lat/lng round-trip). The
  // relaxation below is the same minimum-displacement
  // coordinate descent as before, now with per-pair gaps:
  // the push spreads into the route's long slack legs
  // instead of piling up at one end. One refinement round
  // re-measures at the spread positions, since moving
  // markers changes the local bend each pair sits on.
  const screenPt = ei => {
    try {
      return trackMap.latLngToContainerPoint(
        entries[ei].marker.getLatLng());
    } catch (e) { return null; }
  };
  const measureReq = () => {
    const req = [0];
    for (let k = 1; k < pos.length; k++) {
      const a = screenPt(idxs[k - 1]), b = screenPt(idxs[k]);
      const arcD = Math.max(0.1, pos[k] - pos[k - 1]);
      let ratio = 1;
      if (a && b) {
        ratio = Math.max(0.5, Math.min(1,
          Math.hypot(b.x - a.x, b.y - a.y) / arcD));
      }
      req.push(Math.max(MIN_SEP, Math.min(40, 16.5 / ratio)));
    }
    return req;
  };
  const placeMarkers = () => {
    idxs.forEach((ei, k) => {
      if (Math.abs(pos[k] - arcs[ei]) < 0.5
          && entries[ei].marker.getLatLng) return;
      const p = pointAt(pos[k]);
      try {
        const ll = trackMap.containerPointToLatLng(p);
        entries[ei].marker.setLatLng([ll.lat, ll.lng]);
      } catch (err) { /* keep the true position */ }
    });
  };
  // Four refinement rounds: the required arc gap for a pair
  // depends on the local screen/arc ratio, which changes as
  // markers move onto different bends — two rounds left the
  // tightest pair 0.1px under the 15px floor (Bedford->
  // Brighton 10/11, then 15/16, 12 Dec 2026). Re-measuring
  // after each placement converges the screen reading.
  for (let round = 0; round < 4; round++) {
    const req = measureReq();
    // If the route's screen arc is shorter than the gaps the
    // markers need (a short phone map on a 23-stop route), the
    // relaxation below has no feasible solution and clamps the
    // tail onto one point (Bedford->Brighton live, 12 Dec 2026:
    // stops 21/22/23 stacked exactly on each other, #22
    // invisible). Scale the gaps to fit the arc instead — the
    // stagger pass after the rounds separates any pair the
    // scaled gaps still leave too close.
    const need = req.reduce((a, b) => a + b, 0);
    if (need > total && need > 0) {
      const s = Math.max(0.35, total / need);
      for (let i = 1; i < req.length; i++) req[i] *= s;
    }
    const relaxOnce = () => {
      for (let iter = 0; iter < 200; iter++) {
        let moved = 0;
        for (let dir = 0; dir < 2; dir++) {
          for (let k = 0; k < pos.length; k++) {
            const i = dir === 0 ? k : pos.length - 1 - k;
            const lo = i === 0 ? 0 : pos[i - 1] + req[i];
            const hi = i === pos.length - 1 ? total
              : pos[i + 1] - req[i + 1];
            const next = lo > hi ? lo
              : Math.max(lo, Math.min(hi, arcs[idxs[i]]));
            moved = Math.max(moved, Math.abs(next - pos[i]));
            pos[i] = next;
          }
        }
        if (moved < 0.01) break;
      }
    };
    for (let settle = 0; settle < 10; settle++) {
      relaxOnce();
      if (pos[pos.length - 1] <= total + 0.01 && pos[0] >= -0.01) break;
      if (pos[pos.length - 1] > total) {
        pos[pos.length - 1] = total;
        for (let i = pos.length - 2; i >= 0; i--) {
          pos[i] = Math.min(pos[i], pos[i + 1] - req[i + 1]);
        }
      }
      if (pos[0] < 0) {
        pos[0] = 0;
        for (let i = 1; i < pos.length; i++) {
          pos[i] = Math.max(pos[i], pos[i - 1] + req[i]);
        }
      }
    }
    for (let i = 0; i < pos.length; i++) {
      pos[i] = Math.max(0, Math.min(total, pos[i]));
    }
    placeMarkers();
  }
  // Perpendicular stagger: where the arc is too short for the
  // markers even after scaling (a dense cluster on a short
  // phone map), separate neighbours sideways so every number
  // reads. Each marker tries staying on the line, then offsets
  // of 11px and 22px to either side, perpendicular to the
  // route, and keeps whichever puts it furthest from every
  // marker already placed — so a cluster that cannot spread
  // along the line fans out across it instead of stacking.
  // The marker stays visibly on its stop (11px is about its
  // own radius); the number still matches the Stops table.
  const markerPx = ei => {
    try {
      return trackMap.latLngToContainerPoint(
        entries[ei].marker.getLatLng());
    } catch (e) { return null; }
  };
  const placed = [];
  idxs.forEach((ei, k) => {
    const p0 = markerPx(ei);
    if (!p0) { placed.push(null); return; }
    const a = pointAt(Math.max(0, pos[k] - 3)),
      b = pointAt(Math.min(total, pos[k] + 3));
    let dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    dx /= len; dy /= len;
    const nx = -dy, ny = dx;
    // Only move a marker that is too close to one already
    // placed, and only to an offset that actually improves
    // the separation: maximising unconditionally shoved
    // well-spaced markers 11px sideways for no reason, which
    // dropped the Liverpool Street label (12 Dec 2026). The
    // trigger is the 15px readability floor, not the marker
    // diameter: a pair 16px apart still reads, and staggering
    // it anyway moves it onto a station label.
    let minD0 = Infinity;
    placed.forEach(r => {
      if (!r) return;
      minD0 = Math.min(minD0, Math.hypot(p0.x - r.x, p0.y - r.y));
    });
    let best = p0, bestD = minD0;
    if (minD0 < 15) {
      [11, -11, 22, -22].forEach(off => {
        const q = {x: p0.x + nx * off, y: p0.y + ny * off};
        let minD = Infinity;
        placed.forEach(r => {
          if (!r) return;
          minD = Math.min(minD, Math.hypot(q.x - r.x, q.y - r.y));
        });
        if (minD > bestD) { bestD = minD; best = q; }
      });
    }
    placed.push(best);
    if (best !== p0) {
      try {
        const ll = trackMap.containerPointToLatLng(best);
        entries[ei].marker.setLatLng([ll.lat, ll.lng]);
      } catch (e) { /* keep the on-line position */ }
    }
  });
}
// Train-label / station-label collision (12 Dec 2026, East
// Croydon): a train's permanent label sits above its triangle,
// and a train at a station puts that label straight over the
// station's name — the OSM tile prints the name just above the
// station point, and the app's own station tooltip does the
// same, so every drawn station point counts as a keep-clear
// box whether or not the app gave it a permanent label at this
// tier. A label that would overlap one is flipped below its
// triangle; if that side collides too it drops to hover-only,
// so no station name is ever obscured. Triangles never move —
// this is labels only.
function stationLabelBoxesPx() {
  const boxes = [];
  const hub = hubLabelBoxPx();
  if (hub) boxes.push(hub);
  // A station label flipped below its marker (Crawley, 12 Dec
  // 2026) keeps trains clear below it too, not just above: use
  // the tooltip's real direction when one is bound.
  const add = (lat, lon, name, direction) => {
    if (!validLatLon([lat, lon]) || !name) return;
    let p;
    try { p = trackMap.latLngToContainerPoint([lat, lon]); }
    catch (e) { return; }
    boxes.push(stationLabelBoxFor(p, name, direction));
  };
  (trackMapStationMarkers || []).forEach(m => {
    const ll = m.marker && m.marker.getLatLng
      && m.marker.getLatLng();
    if (!ll) return;
    let dir = 'top';
    try {
      const tip = m.marker.getTooltip && m.marker.getTooltip();
      if (tip && tip.options && tip.options.permanent
          && tip.options.direction) dir = tip.options.direction;
    } catch (e) { /* top estimate stands */ }
    add(ll.lat, ll.lng, m.name, dir);
  });
  // Other-station dots carry their name in the marker title.
  try {
    if (otherStationLayer && otherStationLayer.eachLayer) {
      otherStationLayer.eachLayer(layer => {
        if (layer && layer.getLatLng && layer.options
            && layer.options.title) {
          const ll = layer.getLatLng();
          add(ll.lat, ll.lng, layer.options.title);
        }
      });
    }
  } catch (e) { /* dots layer not up yet */ }
  return boxes;
}
function trainLabelBoxPx(pt, text, direction) {
  // lod-label: 11px bold, ~6.5px/char + padding, ~19px tall.
  // Leaflet puts a 'top' tooltip's bottom edge ~12px above the
  // marker point (20px triangle + gap), a 'bottom' tooltip's
  // top edge ~12px below it.
  const w = Math.min(260, Math.max(30,
    String(text).length * 6.5 + 10));
  const h = 19;
  return direction === 'bottom'
    ? {left: pt.x - w / 2, right: pt.x + w / 2,
       top: pt.y + 12, bottom: pt.y + 12 + h}
    : {left: pt.x - w / 2, right: pt.x + w / 2,
       top: pt.y - 12 - h, bottom: pt.y - 12};
}
function boxesOverlapPx(a, b, margin) {
  const m = margin || 0;
  return a.left - m < b.right && a.right + m > b.left
    && a.top - m < b.bottom && a.bottom + m > b.top;
}
// Pixel box of a station label at a screen point, honouring
// its real direction ('bottom' labels sit below their marker).
function stationLabelBoxFor(pt, text, direction) {
  const halfW = Math.min(110, Math.max(34,
    (String(text).length * 6.5 + 12) / 2));
  if (direction === 'bottom') {
    return {left: pt.x - halfW, right: pt.x + halfW,
      top: pt.y + 12, bottom: pt.y + 31};
  }
  if (direction === 'left') {
    const w = halfW * 2;
    return {left: pt.x - 12 - w, right: pt.x - 12,
      top: pt.y - 10, bottom: pt.y + 9};
  }
  if (direction === 'right') {
    const w = halfW * 2;
    return {left: pt.x + 12, right: pt.x + 12 + w,
      top: pt.y - 10, bottom: pt.y + 9};
  }
  return {left: pt.x - halfW, right: pt.x + halfW,
    top: pt.y - 34, bottom: pt.y - 4};
}
// Pixel boxes of the permanent labels actually on the map RIGHT
// NOW, computed live from marker positions — never a stale list
// from an earlier viewport. Dot labels used to be checked
// against placedStationLabelBoxes, which is only rebuilt when
// the graph renders; after a pan (moveend re-renders dots but
// not the graph) those boxes were from the pre-pan viewport, so
// a dot label landed on top of the graph label it was meant to
// clear — Gatwick Airport doubled at Three Bridges, 12 Dec
// 2026 — and a station pill landed on a train destination
// pill. Live positions are always current, so both orders
// (graph first, dots first) are covered.
function permanentLabelBoxesPx() {
  const boxes = [];
  if (!trackMap) return boxes;
  const addMarker = m => {
    if (!m || !m.getTooltip) return;
    const tip = m.getTooltip();
    if (!tip || !tip.options || !tip.options.permanent) return;
    const text = String(tip.getContent ? tip.getContent() : '');
    if (!text) return;
    const ll = m.getLatLng && m.getLatLng();
    if (!ll) return;
    let pt;
    try { pt = trackMap.latLngToContainerPoint([ll.lat, ll.lng]); }
    catch (e) { return; }
    if (!pt || !isFinite(pt.x) || !isFinite(pt.y)) return;
    const isStation = String(tip.options.className || '')
      .includes('lod-station-label');
    boxes.push(isStation
      ? stationLabelBoxFor(pt, text, tip.options.direction)
      : trainLabelBoxPx(pt, text, tip.options.direction || 'top'));
  };
  (trackMapStationMarkers || []).forEach(m => addMarker(m.marker));
  (trackMapTrainMarkers || []).forEach(m => addMarker(m.marker));
  try {
    if (otherStationLayer && otherStationLayer.eachLayer) {
      otherStationLayer.eachLayer(layer => addMarker(layer));
    }
  } catch (e) { /* dots layer not up yet */ }
  return boxes;
}
// Name comparison for labels: lowercase, alphanumerics only,
// so "Elstree & Borehamwood" matches the dot's "Elstree
// Borehamwood" and "London St Pancras (Intl)" matches "St
// Pancras". Shared by trainLabelDirection and the graph loop.
function normLabelText(s) {
  return String(s || '').replace(/&(amp|lt|gt|quot|#39);/g, ' ')
    .toLowerCase().replace(/[^a-z0-9]/g, '');
}
// Is there already a permanent label for this station name
// near this point (within 60px)? A graph label for a station
// whose dot label is already on the map must be skipped
// outright — flipping it below would leave TWO labels for the
// same station (Gatwick Airport doubled, 12 Dec 2026: the dot
// label sits above, the graph label would sit below).
function hasPermanentLabelNamed(name, lat, lon) {
  if (!trackMap || !name) return false;
  const want = normLabelText(name);
  if (!want) return false;
  let pt;
  try { pt = trackMap.latLngToContainerPoint([lat, lon]); }
  catch (e) { return false; }
  if (!pt || !isFinite(pt.x) || !isFinite(pt.y)) return false;
  let found = false;
  const check = m => {
    if (found || !m || !m.getTooltip) return;
    const tip = m.getTooltip();
    if (!tip || !tip.options || !tip.options.permanent) return;
    const text = String(tip.getContent ? tip.getContent() : '');
    if (normLabelText(text) !== want) return;
    const ll = m.getLatLng && m.getLatLng();
    if (!ll) return;
    let q;
    try { q = trackMap.latLngToContainerPoint([ll.lat, ll.lng]); }
    catch (e) { return; }
    if (q && isFinite(q.x) && isFinite(q.y)
        && Math.hypot(q.x - pt.x, q.y - pt.y) <= 60) found = true;
  };
  (trackMapStationMarkers || []).forEach(m => check(m.marker));
  (trackMapTrainMarkers || []).forEach(m => check(m.marker));
  try {
    if (otherStationLayer && otherStationLayer.eachLayer) {
      otherStationLayer.eachLayer(layer => check(layer));
    }
  } catch (e) { /* dots layer not up yet */ }
  return found;
}
// Permanent train labels placed so far in the current render:
// a train label must clear not only station names but also
// other train labels (Three Bridges, 12 Dec 2026: "Cambridge"
// and "Bedford" stacked at Brighton, both flipped to 'top';
// the Crawley pair both flipped to 'bottom' and stacked
// there). Reset at the start of each train draw (train view
// and station view); trainLabelTooltipOptions appends each
// label it places.
let placedTrainLabelBoxes = [];
// Permanent station labels placed so far in the current
// station render (graph-node labels, hub first). Other-station
// dots check their labels against these too, so a dot label
// never lands on top of a graph-node label.
let placedStationLabelBoxes = [];
// 'top' (default), 'bottom' (flipped clear of a station name
// or another train label) or null (both sides collide:
// hover-only).
function trainLabelDirection(display, text) {
  if (!trackMap || !display) return 'top';
  let pt;
  try { pt = trackMap.latLngToContainerPoint(display); }
  catch (e) { return 'top'; }
  if (!pt || !isFinite(pt.x) || !isFinite(pt.y)) return 'top';
  // A train label that just repeats a station name right next
  // to that station's own label adds nothing — the station
  // already says it (Gatwick Airport, 12 Dec 2026: a train to
  // Gatwick sat just north of the station, its destination
  // pill stacked on the station pill). Hover-only instead.
  // "&" and punctuation are ignored, so "Elstree &
  // Borehamwood" matches the dot's "Elstree Borehamwood".
  const normName = normLabelText;
  const want = normName(String(text || '')
    .replace(/ \(not yet departed\)$/, ''));
  if (want) {
    let dup = false;
    const near = (lat, lon, name) => {
      if (dup || !validLatLon([lat, lon]) || !name) return;
      if (normName(name) !== want) return;
      let q;
      try { q = trackMap.latLngToContainerPoint([lat, lon]); }
      catch (e) { return; }
      if (q && isFinite(q.x) && isFinite(q.y)
          && Math.hypot(q.x - pt.x, q.y - pt.y) <= 60) dup = true;
    };
    (trackMapStationMarkers || []).forEach(m => {
      const ll = m.marker && m.marker.getLatLng
        && m.marker.getLatLng();
      if (ll) near(ll.lat, ll.lng, m.name);
    });
    try {
      if (otherStationLayer && otherStationLayer.eachLayer) {
        otherStationLayer.eachLayer(layer => {
          if (layer && layer.getLatLng && layer.options
              && layer.options.title) {
            const ll = layer.getLatLng();
            near(ll.lat, ll.lng, layer.options.title);
          }
        });
      }
    } catch (e) { /* dots layer not up yet */ }
    if (dup) return null;
  }
  const stationBoxes = stationLabelBoxesPx();
  // A placed train box identical to the candidate is this same
  // label re-derived (e.g. a direct call after the render) —
  // not a collision with another label.
  const sameBox = (a, b) => Math.abs(a.left - b.left) < 1
    && Math.abs(a.top - b.top) < 1
    && Math.abs(a.right - b.right) < 1
    && Math.abs(a.bottom - b.bottom) < 1;
  const hits = dir => {
    const cand = trainLabelBoxPx(pt, text, dir);
    if (stationBoxes.some(b => boxesOverlapPx(cand, b, 2))) return true;
    return placedTrainLabelBoxes.some(b => !sameBox(cand, b)
      && boxesOverlapPx(cand, b, 2));
  };
  if (!hits('top')) return 'top';
  if (!hits('bottom')) return 'bottom';
  return null;
}
function trainLabelTooltipOptions(display, text) {
  const dir = trainLabelDirection(display, text);
  if (!dir) return {};
  if (display && trackMap) {
    try {
      const pt = trackMap.latLngToContainerPoint(display);
      if (pt && isFinite(pt.x) && isFinite(pt.y)) {
        placedTrainLabelBoxes.push(trainLabelBoxPx(pt, text, dir));
      }
    } catch (e) { /* label still binds without tracking */ }
  }
  return {permanent: true, direction: dir, className: 'lod-label',
    interactive: false};
}
// Permanent train labels are placed once per render, but the
// triangles keep moving under them — in Train view the 1 s
// tick advances every train along its route, so two trains
// closing on the same line drift into an overlap the bind-time
// check could not foresee (Bedford, 12 Dec 2026: the
// "London St Pancras (Intl)" pill over the "Brighton" pill
// south of Bedford, both southbound on the Midland Main Line).
// Re-check the live label boxes on every position tick and
// hide the later one until they separate again. No
// repositioning, no flipping: a hidden label reappears
// unchanged when clear. Boxes come from the same estimator as
// bind time (marker position + text + direction), never from
// layout, so the check works identically at render and tick.
// Station labels ('lod-station-label') are excluded — the
// graph/dot code already keeps those apart.
function updateTrainLabelOverlap() {
  if (!trackMap || trackView !== 'map') return;
  const labels = [];
  (trackMapTrainMarkers || []).forEach(m => {
    const marker = m && m.marker;
    if (!marker || !marker.getTooltip) return;
    let tt;
    try { tt = marker.getTooltip(); } catch (e) { return; }
    if (!tt || !tt.options || !tt.options.permanent) return;
    if (tt.options.className !== 'lod-label') return;
    let el = null;
    try { el = tt.getElement && tt.getElement(); } catch (e) { /* */ }
    if (!el) return;
    let pt;
    try { pt = trackMap.latLngToContainerPoint(marker.getLatLng()); }
    catch (e) { return; }
    if (!pt || !isFinite(pt.x) || !isFinite(pt.y)) return;
    let text = '';
    try { text = String(tt.getContent ? tt.getContent() : ''); }
    catch (e) { /* */ }
    labels.push({el: el,
      box: trainLabelBoxPx(pt, text, tt.options.direction || 'top')});
  });
  // First label in draw order wins; a later label that would
  // sit on a kept one is hidden, not moved.
  const kept = [];
  labels.forEach(l => {
    const clash = kept.some(b => boxesOverlapPx(l.box, b, 2));
    l.el.style.display = clash ? 'none' : '';
    if (!clash) kept.push(l.box);
  });
}
// Line view: train labels drift onto numbered dots as trains
// move and as the user zooms — a zoom step that does not cross
// a detail tier re-scales without re-rendering, so the
// render-time placement goes stale (Bedford->Brighton line
// view zoomed out, 12 Dec 2026). Re-check on every position
// tick and hide a label that sits on a stop number until it
// clears — same idea as updateTrainLabelOverlap on the map.
// Never reposition: a hidden label reappears unchanged when
// clear.
function updateLineTrainLabelOverlap() {
  if (trackView !== 'line' || !trackData || !trackData.tracked) return;
  const lzc = lineZoomLzc();
  const dotBoxes = (trackLineStationDots || [])
    .filter(d => d && d.el && d.numbered)
    .map(d => {
      const x = parseFloat(d.el.style.left) || 0;
      const y = parseFloat(d.el.style.top) || 0;
      const r = 8 * lzc + 1;
      return {l: x - r, r: x + r, t: y - r, b: y + r};
    });
  // No early return when there are no dots: the label-vs-label
  // check below must still run (a route with no numbered dots
  // can still have two train labels on top of each other).
  const overlap = (a, b) => a.l < b.r + 1 && b.l < a.r + 1
    && a.t < b.b + 1 && b.t < a.b + 1;
  // Greedy in priority order: the tracked train's label is
  // kept first, then the others in draw order. A label is
  // hidden when it would sit on a numbered dot OR on a label
  // already kept. Render-time placement avoids both, but the
  // 1s tick moves labels with their trains and zooming out
  // grows them (lzc) without re-placing them, so they drift
  // onto each other live (11587664 over 11587666, 11588441
  // over 11597438, Bedford->Brighton, 12 Dec 2026) — only a
  // tick-time label-vs-label check catches that.
  const dots = (trackLineTrainDots || []).filter(d => d && d.labelEl);
  const ordered = dots.slice().sort((a, b) =>
    ((b.isTracked ? 1 : 0) - (a.isTracked ? 1 : 0)));
  const kept = [];
  ordered.forEach(d => {
    const left = parseFloat(d.labelEl.style.left) || 0;
    const top = parseFloat(d.labelEl.style.top) || 0;
    const w = (d.labelWidth || 56) * lzc;
    const box = {l: left, r: left + w, t: top, b: top + 15 * lzc};
    const hidden = dotBoxes.some(b => overlap(box, b))
      || kept.some(b => overlap(box, b));
    d.labelEl.style.display = hidden ? 'none' : '';
    if (!hidden) kept.push(box);
  });
  // Station labels a dot-cleared triangle covers: at high lzc
  // the triangle is too wide for the gaps between dots, so no
  // sideways nudge or flip clears it (tracked triangle over
  // "Balcombe" and "Brighton 20:43", Bedford->Brighton line
  // view zoomed out twice, 13 Dec 2026). Hide the label until
  // the triangle moves on — its name stays in the dot title
  // and the Stops table, and a hidden label is never a lie the
  // way a covered one is. Same >2px-in-both-dimensions cover
  // rule as the render-time nudge; re-checked on every tick.
  // Label width/height are calc(Npx*--lzc) for planned labels
  // (scale with the current zoom) and plain px for branch
  // route labels (already fixed at render).
  const effPx = s => {
    if (!s) return 0;
    const m = /([\d.]+)px/.exec(s);
    if (!m) return 0;
    return parseFloat(m[1]) * (s.indexOf('calc') >= 0 ? lzc : 1);
  };
  const triBoxes = (trackLineTrainDots || [])
    .filter(dd => dd && dd.el).map(dd => {
      const x = parseFloat(dd.el.style.left) || 0;
      const y = parseFloat(dd.el.style.top) || 0;
      const half = (dd.isTracked ? 10 : 7.5) * lzc;
      return {l: x - half, r: x + half, t: y - half, b: y + half};
    });
  (trackLineStationLabels || []).forEach(rec => {
    if (!rec || !rec.el) return;
    const left = parseFloat(rec.el.style.left) || 0;
    const top = parseFloat(rec.el.style.top) || 0;
    const box = {l: left, r: left + effPx(rec.el.style.width),
      t: top, b: top + effPx(rec.el.style.height)};
    const covered = triBoxes.some(tb =>
      Math.min(tb.r, box.r) - Math.max(tb.l, box.l) > 2
      && Math.min(tb.b, box.b) - Math.max(tb.t, box.t) > 2);
    rec.el.style.display = covered ? 'none' : '';
  });
}
// Map label for a train (12 Dec 2026, East Croydon): UK trains
// show their destination ("Brighton") instead of the cryptic
// operator rsid ("TL444000") or bare RID digits ("11587639") —
// the rsid means nothing to a passenger reading the map, the
// destination does. Only when the destination is known, from
// data already in the payload (board service destination /
// route destination); otherwise the old label stands, never
// an invented one. Other countries keep their train numbers.
// Board table, nearby list and line view keep boardServiceLabel
// / t.label — the destination is already a column there.
function mapTrainLabel(t) {
  const route = (t && t.route) || {};
  if (route.country === 'uk') {
    const dest = (t && t.service && t.service.destination)
      || route.destination || '';
    if (dest) return dest;
  }
  return (t && t.label) || '';
}
function mapTrainTooltipText(t, tier) {
  const lbl = mapTrainLabel(t);
  const route = (t && t.route) || {};
  const dest = (t && t.service && t.service.destination)
    || route.destination || '';
  const suffix = t && t.notDeparted ? ' (not yet departed)' : '';
  if (tier >= 3) return lbl + suffix;
  if (dest && lbl === dest) return lbl + suffix;
  return lbl + (dest ? ' \u2192 ' + dest : '') + suffix;
}
// One marker for a collapsed cluster (spreadTrainPositions
// groups with collapsed:true): a train triangle with a "+n"
// count badge at the group's true mean position. Clicking it
// zooms the map in one step, which separates the trains.
function clusterMarkerIcon(count) {
  return L.divIcon({className: 'map-train-icon',
    html: '<span class="map-train-marker train-marker train-triangle"'
      + ' data-marker="train" data-cluster="' + count + '"'
      + ' style="width:20px;height:20px">'
      + trainTriangleSvg(false)
      + '<span class="train-count-badge">' + count + '</span></span>',
    iconSize: [20, 20], iconAnchor: [10, 10]});
}
function zoomInOnCluster(centre) {
  if (!trackMap) return;
  try {
    const z = trackMap.getZoom();
    trackMap.setView(centre, Math.min(18, (z || 9) + 1),
      {animate: false});
  } catch (e) { /* viewless map */ }
}
// Draws train markers honouring spread groups: collapsed
// groups (too zoomed out to spread honestly) become one "+n"
// cluster marker at their true mean; every other train draws
// at its spread position. The tracked train is never swallowed
// into a cluster — it always draws at its true position.
function drawSpreadMarkers(spread, isTracked, drawOne, drawCluster) {
  const done = new Set();
  (spread.groups || []).forEach(g => {
    if (!g.collapsed || g.members.length < 2) {
      g.members.forEach(i => {
        if (!done.has(i)) { done.add(i); drawOne(i, spread.positions[i]); }
      });
      return;
    }
    const tracked = g.members.find(i => isTracked(i));
    if (tracked != null) {
      drawOne(tracked, spread.positions[tracked]);
      done.add(tracked);
    }
    const rest = g.members.filter(i => i !== tracked);
    if (rest.length === 1) {
      drawOne(rest[0], spread.positions[rest[0]]);
      done.add(rest[0]);
    } else if (rest.length > 1) {
      drawCluster(rest, g.centre);
      rest.forEach(i => done.add(i));
    }
  });
  // Trains with no group (invalid position) still draw once.
  return done;
}
function renderTrackFallback(r) {
  const fb = document.getElementById('trackFallback');
  fb.style.display = 'block';
  fb.innerHTML = '<p><strong>Map unavailable</strong> — the Leaflet map library did not load. Calling points:</p><ol>'
    + r.stations.map(s => '<li>' + s.name + ' — scheduled ' + s.scheduled + ', expected ' + expectedTime(s)
      + (s.passed ? ' (passed)' : s.is_next ? ' (next)' : '') + occupancyLabel(s.occupancy) + '</li>').join('') + '</ol>';
}
function trackLabel(country, serviceId) {
  if (country === 'be' && serviceId.indexOf('BE.NMBS.') === 0) return serviceId.slice(8);
  if (country === 'uk') {
    // Darwin serviceIDs are "11612583THBDGS__" (RID + board
    // station): the RID digits are the closest thing to a
    // train number, and the raw id must never be shown as a
    // label (James, Three Bridges 12 Dec 2026).
    const m = /^(\d+)/.exec(serviceId || '');
    return m ? m[1] : serviceId;
  }
  if (country === 'it') {
    const parts = serviceId.split(':');
    if (parts.length === 4) return parts[2];
  }
  if (country === 'at') {
    const parts = serviceId.split(':');
    if (parts.length === 5) return parts[1];
  }
  if (country === 'es') {
    const m = /^ES:(\d{4,5})/.exec(serviceId);
    if (m) return m[1];
  }
  if (country === 'fr') {
    const parts = serviceId.split(':');
    if (parts.length === 3) return parts[1];
  }
  if (country === 'ch') {
    const parts = serviceId.split(':');
    if (parts.length >= 3) return parts[2];
  }
  return serviceId;
}
// Human label for a board service (station graph / nearby /
// board table). Darwin services carry an operator rsid
// (TL439600) when one exists; otherwise the RID digits from
// the raw serviceID — never the raw "11612583THBDGS__"
// itself. Other countries' uids are already human (train
// numbers), so they pass through untouched.
function boardServiceLabel(service) {
  if (!service) return '';
  if (service.rsid) return service.rsid;
  const id = service.service_id || '';
  if (/^\d+[A-Z]+_/.test(id)) {
    const m = /^(\d+)/.exec(id);
    return m ? m[1] : id;
  }
  return service.uid || id;
}
// Station-graph edges are clipped to the viewport at render
// time (far legs must not fan across the map). Zooming past
// the top LOD tier or panning therefore left the new viewport
// with lines clipped to the OLD one — zoom into Horsham from
// the Ifield view and the corridor line simply was not drawn
// there (James 14:26 20 Dec 2026; harness-uk-ifield-horsham).
// When the viewport moves outside the bounds the graph was
// clipped to, re-render it for the new viewport: retained
// routes only, no refetch, no refit, pan/zoom untouched.
function scheduleGraphViewportRerender() {
  if (!trackMap || trackView !== 'map' || trackMode !== 'station'
      || !stationLines || !mapGraphRenderBounds) return;
  let bounds;
  try { bounds = trackMap.getBounds(); } catch (e) { return; }
  if (mapGraphRenderBounds.pad(0.04).contains(bounds)) return;
  clearTimeout(mapGraphRerenderTimer);
  mapGraphRerenderTimer = setTimeout(() => {
    if (trackView === 'map' && trackMode === 'station'
        && stationLines) {
      renderTrackView(null, false, []);
    }
  }, 120);
}
// Create the Leaflet map once; shared by the tracked-train view
// and the station graph. It MUST start with a view: a viewless
// Leaflet map throws inside getCenter() (pixel origin unset), and
// the gesture handler below runs on the movestart of the very
// first fitBounds — before Leaflet has applied that fit — so the
// throw aborted the fit and left a permanently blank grey map
// (no tiles, no markers, zoom buttons dead; live bug 6 Dec 2026,
// Milano/Venezia/Paris). The placeholder view is replaced by the
// first fit in the same render; handlers are also guarded so a
// viewless state can never break a fit again.
function ensureTrackMap() {
  if (trackMap) return trackMap;
  // Plain scroll-wheel must scroll the PAGE (scrolling down to
  // the board zoomed the Paris map out to the world); ctrl/cmd+
  // wheel zooms the map, as on the line diagram. Touch: one
  // finger on the map pans it, pinch zooms; the map is never
  // full-screen on a phone (CSS), so the page stays scrollable
  // around it.
  // zoomSnap 0.25: integer snap inflated a capped Milano fit
  // (zoom 7 shows 8.8 degrees of longitude) far beyond the
  // intended bounds; buttons still step a whole level.
  trackMap = L.map('trackMap',
    {center: [48, 10], zoom: 5, scrollWheelZoom: false,
     zoomSnap: 0.25, zoomDelta: 1,
     // Canvas for route polylines: dozens of SVG paths rebuilt on
     // every progressive graph chunk / refresh tick thrash phone
     // layout; markers are divIcons either way. Feature-detected
     // so a canvas-less environment falls back to SVG cleanly.
     preferCanvas: (() => {
       try {
         return !!document.createElement('canvas').getContext('2d');
       } catch (e) { return false; }
     })()});
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 18,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  }).addTo(trackMap);
  // Numbered own-stop markers live in their own pane above the
  // tooltip pane (650): a stop number must never be covered by
  // a train triangle (markerPane) or a station label (tooltip)
  // — Bedford->Brighton, 12 Dec 2026: #17 under the tracked
  // triangle, #1 under another train at Bedford. Popups (700)
  // stay above the numbers.
  if (!trackMap.getPane('numberedStopPane')) {
    const pane = trackMap.createPane('numberedStopPane');
    pane.style.zIndex = 660;
  }
  trackLayerGroup = L.layerGroup().addTo(trackMap);
  // Zoom drives level-of-detail (see onMapZoomEnd): pinch,
  // ctrl/cmd+wheel and Leaflet's own +/- all land here. No
  // refetch on zoom.
  trackMap.on('zoomend', onMapZoomEnd);
  trackMap.on('zoomstart', () => {
    try {
      mapFocusVisibleAtZoomStart = !!(mapZoomFocus
        && validLatLon(mapZoomFocus)
        && trackMap.getBounds().contains(mapZoomFocus));
    } catch (e) { mapFocusVisibleAtZoomStart = false; }
  });
  let wheelZoomAt = 0;
  trackMap.getContainer().addEventListener('wheel', e => {
    if (!e.ctrlKey && !e.metaKey) return;  // plain wheel: page scroll
    e.preventDefault();
    const now = Date.now();
    if (now - wheelZoomAt < 200) return;  // trackpad pinch: one step
    wheelZoomAt = now;
    diagramZoomStep(e.deltaY < 0 ? 1 : -1);
  }, {passive: false});
  // A pan/pinch must not select the marker it ends on. Guarded:
  // getCenter() throws on a map with no view yet, and this
  // handler fires during fitBounds — it must never abort a fit.
  let gestureStart = null;
  const safeCenter = () => {
    try { return trackMap.getCenter(); } catch (e) { return null; }
  };
  trackMap.on('movestart', () => {
    const center = safeCenter();
    gestureStart = center
      ? {center: center, zoom: trackMap.getZoom()} : null;
  });
  trackMap.on('moveend', () => {
    // Click suppression needs a real gesture start; the
    // overlay/dots refresh does not — a zoom or fitBounds
    // moveend with no movestart must still refresh them
    // (live 12 Dec 2026: overlay never ran after zoom-out).
    if (gestureStart) {
      const c = safeCenter();
      if (c) {
        const movedPx = trackMap.latLngToContainerPoint
          ? trackMap.latLngToContainerPoint(gestureStart.center)
              .distanceTo(trackMap.latLngToContainerPoint(c))
          : 999;
        if (movedPx > 8 || trackMap.getZoom() !== gestureStart.zoom) {
          suppressMarkerClickUntil = Date.now() + 400;
        }
      }
    }
    gestureStart = null;
    scheduleOtherStationDots();
    scheduleNetworkOverlay();
    scheduleGraphViewportRerender();
  });
  return trackMap;
}
// Other-station dots: important stations near the route, by
// traffic tier, whether or not the route connects to them
// (Ancona from a Venezia->Reggio train — James, 6 Dec 2026).
// Dataset is seeded/cached coords shipped once (~6KB gzipped,
// session-cached); filtering is client-side by viewport + zoom
// (zoomed out: tier-1 majors only; zoom in: progressively
// more), capped per viewport, no refetch on pan/zoom. The
// Other-stations toggle controls them; tracked stops are
// separate and always shown. Clicking a dot opens that
// station (board code resolved via station search when the
// dot only has a name).
let stationDotsData = null;
let stationDotsPromise = null;
let otherStationLayer = null;
let otherDotsTimer = null;
// Local stops discovered dynamically from the routes currently
// drawn (tracked train + station-graph lines): a stop the seeded
// dots dataset never heard of still gets a clickable dot when
// zooming in, instead of vanishing because the graph pruned it.
// Coords come from the route payload itself — never invented.
function discoveredStationDots() {
  const found = [];
  const seen = new Set((stationDotsData || []).map(d =>
    (d.country || '') + ':' + String(d.name || '').toLowerCase()));
  const collect = (stations, country) => {
    (stations || []).forEach(st => {
      if (st == null || st.lat == null || st.lon == null || !st.name) return;
      const key = (st.country || country || '') + ':'
        + String(st.name).toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      found.push({name: st.name, country: st.country || country || '',
        lat: st.lat, lon: st.lon, code: st.code || '', tier: 3,
        imp: 4, discovered: true});
    });
  };
  if (trackData && trackData.tracked) {
    collect(trackData.tracked.stations, trackData.tracked.country);
  }
  if (stationLines && stationLines.lines) {
    stationLines.lines.forEach(l => {
      if (l && l.route) collect(l.route.stations, l.route.country);
    });
  }
  return found;
}
function dotsCacheKey() {
  // The dots dataset changes only when the server ships new
  // seeds, which ships with a new JS bundle: key the session
  // cache by the loaded JS hash so a deploy's fresh dots are
  // fetched on the next load instead of serving a pre-seed
  // dataset for ever (Sutton detour via Denmark Hill, 12 Dec
  // 2026). No hash when the script is inlined (harness) — the
  // plain key. The payload ``version`` below is the second
  // line of defence for a tab already open at deploy time.
  try {
    const s = document.querySelector(
      'script[src*="/static/dashboard.js"]');
    const m = s && /[?&]v=([0-9a-f]+)/.exec(s.src);
    return m ? 'stationDotsV2:' + m[1] : 'stationDotsV2';
  } catch (e) { return 'stationDotsV2'; }
}
// Re-render the train map once after the dots dataset changed
// under a rendered route (a stale session cache, or a fetch
// that landed late). Clears the one-shot flags so the render
// actually happens; the render itself does not re-trigger it.
function rerenderForDots() {
  if (trackMode !== 'train' || trackView !== 'map'
      || !trackData || !trackData.tracked) return;
  window._dotsRerenderedFor = null;
  window._dotsHealFor = null;
  renderTrackView(trackData.tracked, false, trackData.others || []);
}
// Background revalidation of a session-cached dots dataset:
// the cached copy is returned immediately for a fast first
// paint, but the server's ``version`` may have moved on (new
// seeds shipped). A changed version swaps the data in and
// re-renders, so a tab that cached pre-seed dots heals itself
// instead of drawing the old corridor for the session.
function revalidateStationDots(storedVersion) {
  api('/api/station-dots', 15000).then(r => {
    const stations = (r && r.stations) || [];
    const version = (r && r.version) || null;
    if (!stations.length) return;
    try {
      sessionStorage.setItem(dotsCacheKey(),
        JSON.stringify({v: version, stations: stations}));
    } catch (e) { /* ignore */ }
    // No version anywhere (old server / old cache): nothing to
    // compare, and the data is the same fetch either way.
    if (version == null && storedVersion == null) return;
    if (version === storedVersion) return;
    stationDotsData = stations;
    rerenderForDots();
  }).catch(() => { /* keep the cached copy on failure */ });
}
function loadStationDots() {
  if (stationDotsData && stationDotsData.length) {
    return Promise.resolve(stationDotsData);
  }
  if (stationDotsPromise) return stationDotsPromise;
  try {
    const cached = sessionStorage.getItem(dotsCacheKey());
    if (cached) {
      const parsed = JSON.parse(cached);
      // New format {v, stations}; the old format was a bare
      // array (no version — always revalidate, once).
      const stations = Array.isArray(parsed)
        ? parsed : (parsed && parsed.stations);
      const storedVersion = Array.isArray(parsed)
        ? null : (parsed && parsed.v);
      if (stations && stations.length) {
        stationDotsData = stations;
        revalidateStationDots(storedVersion);
        return Promise.resolve(stationDotsData);
      }
    }
  } catch (e) { /* ignore */ }
  // A failed/empty dots fetch must NOT poison the session:
  // Ancona stayed hub-only live because one slow dots call
  // cached [] in memory forever, so board spines (which need
  // dot coords) could never draw. Failure clears state so
  // the next caller retries.
  stationDotsPromise = api('/api/station-dots', 15000)
    .then(r => {
      const stations = (r && r.stations) || [];
      if (!stations.length) throw new Error('empty station dots');
      stationDotsData = stations;
      try {
        sessionStorage.setItem(dotsCacheKey(),
          JSON.stringify({v: (r && r.version) || null,
            stations: stationDotsData}));
      } catch (e) { /* ignore */ }
      return stationDotsData;
    })
    .catch(() => {
      stationDotsData = null;
      stationDotsPromise = null;
      return [];
    });
  return stationDotsPromise;
}
// Importance 1 (major terminus) .. 5 (local). Every zoom step
// reveals the next level, so the map is never empty at mid
// zoom (James 12:01: only Ancona visible over central Italy —
// Pescara was tier 3, hidden until zoom 9, and the regional
// capitals were missing from the dataset entirely).
function stationDotImpForZoom(zoom) {
  if (zoom <= 5) return 1;
  if (zoom === 6) return 2;
  if (zoom === 7) return 3;
  if (zoom === 8) return 4;
  return 5;
}
function dotImportance(d) {
  return d.imp || (d.tier === 1 ? 1 : d.tier === 2 ? 3 : 5);
}
async function resolveStationDot(dot) {
  if (dot.code || dot.country === 'be') {
    return {name: dot.name, code: dot.code || '', country: dot.country};
  }
  const path = dot.country === 'uk'
    ? '/api/stations?q=' + encodeURIComponent(dot.name)
    : '/api/europe/stations?country=' + dot.country
      + '&q=' + encodeURIComponent(dot.name);
  const r = await api(path, 8000);
  const norm = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const list = (r.stations || []).map(s => ({
    name: s.stationName, code: s.stationId || s.crsCode || ''}));
  const hit = list.find(s => norm(s.name) === norm(dot.name))
    || list[0];
  return hit
    ? {name: hit.name, code: hit.code, country: dot.country}
    : {name: dot.name, code: '', country: dot.country};
}
function openStationDot(dot) {
  resolveStationDot(dot).then(st => {
    noteSuccessfulSelection();
    showStationDetails(dot.country,
      {...st, lat: dot.lat, lon: dot.lon});
  }).catch(() => showStationDetails(dot.country,
    {name: dot.name, code: dot.code || '', lat: dot.lat, lon: dot.lon}));
}
function renderOtherStationDots() {
  if (!trackMap || typeof L === 'undefined') return;
  if (!otherStationLayer) {
    otherStationLayer = L.layerGroup().addTo(trackMap);
  }
  otherStationLayer.clearLayers();
  if (!showStations || trackView !== 'map') return;
  if (!stationDotsData) {
    // Bounded retry: a failed dots fetch leaves stationDotsData
    // null, and re-rendering on resolve would refetch in a loop.
    const nowMs = Date.now();
    if (nowMs - (window._dotsRetryAt || 0) > 30000) {
      window._dotsRetryAt = nowMs;
      loadStationDots().then(() => {
        if (stationDotsData && stationDotsData.length) {
          // The route may have drawn before dots landed, with
          // no corridor hubs and unmapped stops interpolated
          // straight (RJ 84 Verona-Vicenza chord, Brenner
          // hubs missing). Re-render the train once now the
          // dots exist; fit is preserved (fitting=false
          // unless a fit is still pending for this route).
          if (trackMode === 'train' && trackView === 'map'
              && trackData && trackData.tracked
              && !window._dotsRerenderedFor) {
            window._dotsRerenderedFor =
              trackData.tracked.service_id;
            renderTrackView(trackData.tracked, false,
              trackData.others || []);
          } else if (trackMode === 'station' && trackSelected
              && stationLines && stationLines.hub
              && stationLines.hub.key === trackSelected.key
              && window._dotsRerenderedStationFor
                !== trackSelected.key + ':' + trackSelected.country) {
            // Same for the station graph: it may have drawn
            // before dots landed, with corridor chords where
            // hubs were missing (Three Bridges Arun Valley,
            // 12 Dec 2026). Re-render once per station now
            // the dots exist; the graph rebuilds from the
            // retained board routes, no refetch.
            window._dotsRerenderedStationFor =
              trackSelected.key + ':' + trackSelected.country;
            renderTrackView(null, false, []);
          } else {
            renderOtherStationDots();
          }
        }
      });
    }
    return;
  }
  let bounds;
  try { bounds = trackMap.getBounds(); } catch (e) { return; }
  const zoom = trackMap.getZoom();
  const maxImp = stationDotImpForZoom(zoom);
  // Exclude stations already drawn (tracked stops / graph nodes).
  const drawn = [];
  if (trackMode === 'station' && stationLines && stationLines.graph) {
    stationLines.graph.nodes.forEach(n => {
      if (n.lat != null) drawn.push([n.lat, n.lon]);
    });
  } else if (trackData && trackData.tracked) {
    (trackData.tracked.stations || []).forEach(s => {
      if (s.lat != null) drawn.push([s.lat, s.lon]);
    });
  }
  const centre = bounds.getCenter();
  const cap = zoom < 7 ? 80 : zoom < 9 ? 110 : 150;
  // Thin clustered dots at low zoom (importance order wins),
  // so raising density does not turn into a solid blob.
  const minSep = zoom <= 5 ? 0.6 : zoom === 6 ? 0.32
    : zoom === 7 ? 0.16 : zoom === 8 ? 0.08
    : zoom === 9 ? 0.04 : 0.018;
  const allDots = stationDotsData.concat(discoveredStationDots());
  const sorted = allDots
    .filter(d => dotImportance(d) <= maxImp
      && bounds.contains(L.latLng(d.lat, d.lon))
      && !drawn.some(p => Math.abs(p[0] - d.lat) < 0.003
        && Math.abs(p[1] - d.lon) < 0.004))
    .sort((a, b) => (dotImportance(a) - dotImportance(b))
      || (Math.hypot(a.lat - centre.lat, a.lon - centre.lng)
        - Math.hypot(b.lat - centre.lat, b.lon - centre.lng)));
  const visible = [];
  for (const d of sorted) {
    if (visible.length >= cap) break;
    if (dotImportance(d) > 1 && visible.some(v =>
        Math.hypot(v.lat - d.lat, v.lon - d.lon) < minSep)) {
      continue;
    }
    visible.push(d);
  }
  let labelsDrawn = 0;
  const labelPts = [];
  // Boxes of dot labels placed earlier in this render, so a
  // later dot label never lands on one (screen-space, not the
  // lat/lon spacing below — "London Liverpool Street" over
  // "Clapham Junction", Bedford->Brighton, 12 Dec 2026).
  const placedDotLabelBoxes = [];
  visible.forEach(d => {
    const imp = dotImportance(d);
    const size = imp === 1 ? 11 : imp === 2 ? 10 : 8;
    // Permanent labels: majors from zoom 7, regional from 9,
    // capped and spaced; everything else labels on hover/tap.
    const wantLabel = (imp === 1 && zoom >= 7)
      || (imp === 2 && zoom >= 9);
    // A dot label must clear the labels already on the map,
    // dot labels placed earlier in this render, and the
    // numbered own-stop markers — in Train view as well as
    // Station view (Bedford->Brighton, 12 Dec 2026: "St Albans"
    // sat on stop #8; "London Liverpool Street" over "Clapham
    // Junction"). Try above, then below; if both sides collide
    // the name stays hover-only. Boxes are computed live from
    // the markers on the map NOW (see permanentLabelBoxesPx).
    let dotLabelDir = null;
    if (wantLabel && trackMap) {
      try {
        const dp = trackMap.latLngToContainerPoint([d.lat, d.lon]);
        if (dp && isFinite(dp.x) && isFinite(dp.y)) {
          const labelBlockers = permanentLabelBoxesPx()
            .concat(placedDotLabelBoxes);
          const numberBoxes = numberedStopMarkerBoxesPx();
          // A side label may touch a numbered marker's box edge
          // (margin 0): the box is already 24px around a 21px
          // circle, the label clears the marker itself, and the
          // numbered pane paints the number above any label.
          // "London Liverpool Street" was dropped at
          // Bedford->Brighton default zoom only because its
          // right-side box cleared St Pancras's number box by
          // 1px and the 2px margin vetoed it (12 Dec 2026).
          // Covering a number's CENTRE stays forbidden — the
          // centre check in the harness still uses margin 2.
          const clear = box => !labelBlockers
            .some(b => boxesOverlapPx(box, b, 2))
            && !numberBoxes.some(b => boxesOverlapPx(box, b, 0));
          if (clear(stationLabelBoxFor(dp, d.name, 'top'))) {
            dotLabelDir = 'top';
          } else if (clear(stationLabelBoxFor(dp, d.name, 'bottom'))) {
            dotLabelDir = 'bottom';
          } else if (clear(stationLabelBoxFor(dp, d.name, 'left'))) {
            dotLabelDir = 'left';
          } else if (clear(stationLabelBoxFor(dp, d.name, 'right'))) {
            dotLabelDir = 'right';
          }
        }
      } catch (e) { /* keep the label; spacing still applies */ }
    }
    // Label spacing is a throttle, not the overlap guard —
    // the box check above is the accurate one, and it now
    // tries four sides. At 1.6x it suppressed major stations
    // 10km apart in London (Paddington's label blocked
    // Clapham Junction and Liverpool Street at Bedford->
    // Brighton default zoom, 12 Dec 2026), although their
    // boxes clear each other. 0.5x still thins labels closer
    // than ~4km at zoom 8.
    const labelled = wantLabel && labelsDrawn < 14 && dotLabelDir
      && !labelPts.some(p => Math.hypot(p[0] - d.lat,
          p[1] - d.lon) < minSep * 0.5);
    if (labelled) {
      labelsDrawn++; labelPts.push([d.lat, d.lon]);
      try {
        const dp = trackMap.latLngToContainerPoint([d.lat, d.lon]);
        if (dp && isFinite(dp.x) && isFinite(dp.y)) {
          placedDotLabelBoxes.push(
            stationLabelBoxFor(dp, d.name, dotLabelDir));
        }
      } catch (e) { /* spacing still applies */ }
    }
    const marker = L.marker([d.lat, d.lon], {
      // 30px hit area around an 8-11px dot: phone-tappable,
      // and above route polylines (canvas) so taps land.
      icon: L.divIcon({className: 'other-station-icon',
        html: '<span class="other-station-dot'
          + (imp <= 2 ? ' other-station-dot-tier1' : '')
          + '" data-marker="other-station" data-name="'
          + d.name.replace(/"/g, '') + '" data-tier="' + d.tier
          + '" data-imp="' + imp
          + '" style="width:' + size + 'px;height:' + size + 'px"></span>',
        iconSize: [30, 30], iconAnchor: [15, 15]}),
      // Above train triangles (1000): a dot under a coincident
      // train could not be tapped (Horsham, 20 Dec 2026).
      zIndexOffset: 1050, keyboard: true, title: d.name})
      .bindTooltip(escHtml(d.name),
        labelled
          ? {permanent: true, direction: dotLabelDir,
             className: 'lod-label lod-station-label',
             interactive: true}
          : {direction: 'top', interactive: false})
      .addTo(otherStationLayer);
    bindStationLabelClick(marker,
      stationSelectClick(marker, () => openStationDot(d)));
    marker.on('mouseover', () => {
      resolveStationDot(d).then(st => prefetchStationGraph(
        d.country, stationKeyFor(d.country, st), st.name, false))
        .catch(() => {});
    });
  });
}
function scheduleOtherStationDots() {
  clearTimeout(otherDotsTimer);
  otherDotsTimer = setTimeout(renderOtherStationDots, 120);
}
// ---- viewport network overlay (/api/network) ----
// Zoomed-out map overlay: major hubs + real corridor edges
// across the visible viewport. Only when no train is tracked
// (a tracked route already shows its own corridors) and only
// at zoom <= 6, so it never competes with routed geometry.
// Thin lines, drawn under the route layer; exposed on window
// as _networkOverlay for the regression harness.
let networkLayer = null;
let networkTimer = null;
let networkAbort = null;  // abort a superseded overlay fetch:
// four rapid zoom clicks used to pile up four 5s fan-outs and
// the stale ones could land last and wipe the fresh overlay.
function scheduleNetworkOverlay() {
  clearTimeout(networkTimer);
  networkTimer = setTimeout(renderNetworkOverlay, 200);
}
async function renderNetworkOverlay() {
  if (!trackMap || typeof L === 'undefined' || trackView !== 'map') return;
  if (!networkLayer) networkLayer = L.layerGroup().addTo(trackMap);
  networkLayer.clearLayers();
  let zoom;
  try { zoom = trackMap.getZoom(); } catch (e) { return; }
  // Fractional fit zooms (zoomSnap 0.25): a Roma fit at 10.25
  // zoomed out 4 clicks lands on 6.25, which the old strict
  // `zoom > 6` gate rejected — the overlay never ran at all
  // (live 12 Dec 2026: hint stayed hub-only). Round first.
  const zoomR = Math.round(zoom);
  if (zoomR > 6 || (trackData && trackData.tracked)) {
    window._networkTrains = [];
    window._networkTotal = 0;
    // Zooming back in switches the overlay off: the station
    // render that ran on the zoom used the STALE network
    // counts, so refresh the hint hub-only here — otherwise
    // it keeps reading "Showing 10 of 13" at zoom 10.
    if (trackMode === 'station' && stationLines
        && stationLines.trains) {
      // Hub part of the hint counts triangles drawn (see
      // countDrawnTrainMarkers); network trains are added
      // separately below. Always shown in station view.
      setLodHint(countDrawnTrainMarkers(),
        stationLines.trains.length, 'trains', null, true);
    }
    return;
  }
  let bounds;
  try { bounds = trackMap.getBounds(); } catch (e) { return; }
  const sw = bounds.getSouthWest(), ne = bounds.getNorthEast();
  // Exclude the hub's own board: its trains are already drawn
  // from the station board, and its slot in the server's
  // round-robin would otherwise crowd out the next Italian hub
  // (Milano/Venezia/Napoli) that actually adds new trains.
  // Fall back to the selected station: on a cold load the
  // overlay can run before the board lands (stationLines
  // null), and with an empty hub name the hub-origin train
  // slipped through — the count then dropped 4->3 when the
  // board arrived and the exclusion finally applied
  // (Roma, 12 Dec 2026).
  const hubName = (stationLines && stationLines.hub
    && stationLines.hub.name)
    || (trackSelected && trackSelected.kind === 'station'
      && trackSelected.name) || '';
  const hubCountry = (stationLines && stationLines.hub
    && stationLines.hub.country)
    || (trackSelected && trackSelected.kind === 'station'
      && trackSelected.country) || '';
  let url = '/api/network?south=' + sw.lat.toFixed(2)
    + '&west=' + sw.lng.toFixed(2) + '&north=' + ne.lat.toFixed(2)
    + '&east=' + ne.lng.toFixed(2) + '&zoom=' + zoom;
  if (hubCountry && hubName) {
    url += '&exclude_country=' + encodeURIComponent(hubCountry)
      + '&exclude_station=' + encodeURIComponent(hubName);
  }
  if (networkAbort) { try { networkAbort.abort(); } catch (e) {} }
  let r;
  try {
    r = await api(url, 15000, c => { networkAbort = c; });
  } catch (e) {
    // Recorded, not swallowed silently: the next debug check
    // can see whether the overlay died on timeout/abort.
    window._networkError = (e && (e.kind || e.message)) || 'fetch failed';
    return;
  }
  networkAbort = null;
  window._networkError = null;
  window._networkOverlay = r || null;
  window._networkTotal = (r.trains || []).length;
  (r.routes || []).forEach(rt => {
    L.polyline([[rt.from.lat, rt.from.lon], [rt.to.lat, rt.to.lon]],
      {color: '#3b82f6', weight: 2, opacity: 0.45, interactive: true})
      .bindTooltip(escHtml(rt.from.name) + ' \u2013 ' + escHtml(rt.to.name)
        + ' \u00b7 ' + rt.trains + ' train' + (rt.trains === 1 ? '' : 's'),
        {direction: 'top', interactive: false})
      .addTo(networkLayer);
  });
  // Network trains (James, 12 Dec 2026): important intercity
  // trains on routes elsewhere in the viewport, not only
  // through the hub. Relevance-ranked (long-distance first),
  // capped by zoom (zoom 6: up to 10, zoom 5: up to 6), hub
  // trains and already-drawn board trains excluded, positions
  // spread so markers never collide. Positions are estimated
  // (server flags estimated:true) — tooltip says so, and
  // clicking a train with a real service id opens it.
  const drawnIds = new Set(
    ((stationLines && stationLines.trains) || [])
      .map(t => t.route && t.route.service_id).filter(Boolean));
  if (trackData && trackData.tracked) {
    drawnIds.add(trackData.tracked.service_id);
  }
  const netCap = zoomR <= 5 ? 6 : 10;
  const netTrains = (r.trains || [])
    .filter(t => t && validLatLon([t.lat, t.lon])
      && t.origin !== hubName
      && !(t.service_id && drawnIds.has(t.service_id)))
    .sort((a, b) => trainCategoryScore(b.label, b.operator)
      - trainCategoryScore(a.label, a.operator)
      || String(a.label).localeCompare(String(b.label)))
    .slice(0, netCap);
  window._networkTrains = netTrains;
  // Truthful hint: hub trains actually drawn (trackMapTrainMarkers)
  // plus these network trains, over hub board total + network
  // trains returned — so "Showing X of Y" counts everything
  // visible, not just the hub pool.
  if (trackMode === 'station' && stationLines && stationLines.trains) {
    // Triangles drawn, not trains represented: a collapsed "+n"
    // cluster badge counts as one marker (it shows its train
    // count itself; zooming in splits it). This reverses the
    // earlier member-counting (Roma, 12 Dec 2026) per James's
    // instruction that the counter must equal the triangles
    // actually drawn.
    const hubDrawn = countDrawnTrainMarkers();
    const total = stationLines.trains.length + (r.trains || []).length;
    setLodHint(hubDrawn + netTrains.length, total, 'trains',
      null, true);
  }
  if (netTrains.length) {
    const spanLat = Math.abs(ne.lat - sw.lat) || 0.1;
    const spread = spreadTrainPositions(netTrains.map(t => ({
      position: {lat: t.lat, lon: t.lon}, bearingDeg: null})),
      spreadRadiusDeg(spanLat));
    const drawOneNet = (i, display) => {
      const t = netTrains[i];
      // Network trains are estimated along their straight
      // hub->destination edge (that is the line actually drawn
      // for them): snap the spread position back onto that
      // straight segment, not the corridor-expanded line.
      display = nearestPointOnPolyline(display[0], display[1],
        [[t.from_lat, t.from_lon], [t.to_lat, t.to_lon]]) || display;
      display = clearOfHubLabel(display);
      const routeLike = {service_id: t.service_id || '',
        uid: t.label, operator: t.operator, country: t.country,
        origin: t.origin, destination: t.destination,
        stations: [{name: t.origin, lat: t.from_lat, lon: t.from_lon},
                   {name: t.destination, lat: t.to_lat, lon: t.to_lon}],
        polyline: [[t.from_lat, t.from_lon], [t.to_lat, t.to_lon]]};
      const marker = L.marker(display,
        {icon: mapTrainIcon(routeLike, t.progress || 0, false),
         zIndexOffset: 900})
        .bindTooltip(escHtml(t.label) + ' \u2192 ' + escHtml(t.destination)
          + ' \u00b7 estimated position',
          {direction: 'top', interactive: false});
      if (t.service_id) {
        marker.on('click', guardedMarkerClick(() =>
          trackTrain(t.service_id, null, null)));
      }
      marker.addTo(networkLayer);
      const el = marker.getElement && marker.getElement();
      if (el) el.dataset.serviceId = t.service_id || t.label;
    };
    drawSpreadMarkers(spread, () => false, drawOneNet,
      (members, centre) => {
        // Cluster of estimated network trains: keep its centre
        // on the first member's edge, clearing the hub label.
        const first = netTrains[members[0]];
        centre = nearestPointOnPolyline(centre[0], centre[1],
          [[first.from_lat, first.from_lon],
           [first.to_lat, first.to_lon]]) || centre;
        centre = clearOfHubLabel(centre);
        const marker = L.marker(centre,
          {icon: clusterMarkerIcon(members.length), zIndexOffset: 900})
          .bindTooltip(members.length + ' trains here (estimated)'
            + ' — click to zoom in',
            {direction: 'top', interactive: false})
          .on('click', guardedMarkerClick(() => zoomInOnCluster(centre)))
          .addTo(networkLayer);
      });
  }
}

// ---- universal segment guard (Reggio dashed fan, 6 Dec 2026) --
// EVERY drawn map segment, whatever its source (routed edge,
// other-train branch, board spine, station-graph edge), goes
// through expandCorridor + guardRuns: a segment longer than
// ~15km must corridor-expand through intermediate/coastal
// waypoints; a long segment that still crosses a sea box and
// cannot expand is suppressed (a gap reads honestly, a dashed
// chord across the sea does not); dashed "approximate" styling
// is only for short genuinely-uncertain segments, never long
// chords. The Messina ferry subsegment is the one exception.
function segKm(a, b) {
  return Math.hypot((b[0] - a[0]) * 110.57,
    (b[1] - a[1]) * 111.32 * Math.cos(a[0] * Math.PI / 180));
}
// Sea boxes where a long straight chord is certainly wrong:
// Tyrrhenian west of Calabria, Ionian east of Sicily / south
// of the strait, Gulf of Trieste, northern Adriatic. Coastal
// segments expanded through their stops stay short and are
// never suppressed; only >40km unexpanded chords are.
const SEA_BOXES = [
  [38.30, 39.60, 14.90, 15.45],   // Tyrrhenian, W Calabria
  [37.40, 38.20, 15.30, 15.62],   // Ionian, E Sicily / strait S
  [37.85, 38.30, 15.35, 15.60],   // strait W/SW of Reggio
  [45.52, 45.78, 13.50, 13.78],   // Gulf of Trieste
  [43.40, 45.65, 12.30, 13.75],   // N Adriatic
];
function segmentCrossesSea(a, b) {
  if (isFerryCrossing(a[0], a[1], b[0], b[1])) return false;
  for (let t = 0.08; t < 1; t += 0.08) {
    const lat = a[0] + (b[0] - a[0]) * t;
    const lon = a[1] + (b[1] - a[1]) * t;
    if (SEA_BOXES.some(x => lat > x[0] && lat < x[1]
        && lon > x[2] && lon < x[3])) return true;
  }
  return false;
}
// Split a polyline into drawable runs, dropping any subsegment
// that is a long (>40km) sea chord. Approximate subsegments
// get a stricter bound: a >15km uncertain leg crossing a sea
// box is suppressed outright — that was the SW-of-Reggio line
// (Reggio->Ali Terme/Letojanni, 21-38km, under the old 40km
// guard, dashed across the strait; live 6 Dec 2026). If
// corridor expansion found coastal waypoints the leg is not
// approximate and draws solid through them instead.
// Returns array of runs.
function guardRuns(pts, approximate) {
  const runs = [];
  let run = [];
  const flush = () => { if (run.length >= 2) runs.push(run); run = []; };
  (pts || []).forEach((pt, i) => {
    if (i > 0) {
      const prev = pts[i - 1];
      const km = segKm(prev, pt);
      if (segmentCrossesSea(prev, pt)
          && (km > 40 || (approximate && km > 15))) {
        flush();
        run = [pt];
        return;
      }
    }
    run.push(pt);
  });
  flush();
  return runs;
}
// Coordinates for a station that arrived unmapped: dots dataset
// by code/name (Melito/Bova/Locri... are seeded server-side so
// they are in dots even when an older route payload has nulls).
function dotCoordsForStation(station, country) {
  if (!station || !stationDotsData || !stationDotsData.length) {
    return null;
  }
  // The STOP's country wins over the route's: RJ 84 is an
  // Austrian service whose Italian stops (Padova, Trento,
  // Bolzano) never matched Italian dots when the route
  // country 'at' filtered them out, so the line chorded
  // Verona-Vicenza and skipped the Brenner hubs (James
  // screenshot 17:31, 6 Dec 2026). Fall back to any country
  // for border stops seeded under the neighbour.
  const dot = findDotForPlace(stationDotsData,
      station.country || country || null,
      station.name, station.code || '')
    || findDotForPlace(stationDotsData, null,
      station.name, station.code || '');
  return dot ? [dot.lat, dot.lon] : null;
}
// Station sequence -> drawable points: own coords, else dots,
// else interpolate the unmapped stop between its mapped
// neighbours (Reggio suburban halts Pellaro/Aeroporto/OMECA
// between Reggio Centrale and San Gregorio/Melito) so the
// line hugs the coast through every stop instead of chord-
// ing endpoint to endpoint. Leading/trailing unmapped stops
// with no anchor on one side are dropped, never invented.
function filledStationPoints(stations, country) {
  const pts = (stations || []).map(st => {
    if (st && st.lat != null && st.lon != null) return [st.lat, st.lon];
    return dotCoordsForStation(st, country);
  });
  const known = pts.map((pt, i) => pt ? i : -1).filter(i => i >= 0);
  if (known.length < 2) return pts.filter(Boolean);
  const first = known[0], last = known[known.length - 1];
  for (let i = first; i <= last; i++) {
    if (pts[i]) continue;
    const a = Math.max(...known.filter(k => k < i));
    const b = Math.min(...known.filter(k => k > i));
    const f = (i - a) / (b - a);
    pts[i] = [pts[a][0] + (pts[b][0] - pts[a][0]) * f,
              pts[a][1] + (pts[b][1] - pts[a][1]) * f];
  }
  return pts.slice(first, last + 1);
}
// Greedy coastal chain: from the current point hop to the best
// candidate within ~50km that makes progress toward the target.
// L-shaped coasts (Reggio->Catanzaro via Melito/Bova/Locri/
// Soverato) deviate 0.3deg+ from the chord, so deviation-capped
// corridor picks chose inland Vibo/Lamezia instead; chaining
// hop-by-hop follows the coast. Accepted only if it reaches
// the target without a >50km hop and is not a wild detour.
function corridorChain(p, q, cands) {
  const total = segKm(p, q);
  if (total < 15) return null;
  // Dijkstra over candidate waypoints, cost = hop^2 so many
  // short coastal hops beat one long inland hop (greedy chose
  // Reggio->Villa->Rosarno->Catanzaro, 61km final hop, over
  // the Ionian coast via Melito/Bova/Locri/Soverato).
  const pool = cands.filter(x => x.t > 0.005 && x.t < 0.995);
  const nodes = [{pt: p, t: 0, x: null}]
    .concat(pool.map(x => ({pt: [x.d.lat, x.d.lon], t: x.t, x: x})))
    .concat([{pt: q, t: 1, x: null}]);
  const dist = nodes.map(() => Infinity);
  const prev = nodes.map(() => -1);
  const done = nodes.map(() => false);
  dist[0] = 0;
  for (let iter = 0; iter < nodes.length; iter++) {
    let u = -1, best = Infinity;
    nodes.forEach((n, i) => {
      if (!done[i] && dist[i] < best) { best = dist[i]; u = i; }
    });
    if (u < 0) break;
    done[u] = true;
    if (u === nodes.length - 1) break;
    nodes.forEach((n, v) => {
      if (done[v] || v === u) return;
      if (n.t <= nodes[u].t + 0.003 && v !== nodes.length - 1) return;
      const hop = segKm(nodes[u].pt, n.pt);
      if (hop < 1.5 || hop > 70) return;
      // Deviation penalty in the same units as hop^2: dist is
      // degrees, and dist*10 made a station 4km off the chord
      // cost 0.36 against hop costs of tens — branch-line
      // stations (Whyteleafe South, Caterham branch) were free
      // on the Gatwick -> East Croydon leg (20 Dec 2026).
      // (distKm^2)/4 keeps genuine coastal bends (where every
      // candidate is far off the chord) chainable while making
      // an off-line detour pay when on-line stations exist.
      const cost = Math.pow(hop, 2)
        + (n.x ? Math.pow(n.x.dist * 111.32, 2) / 4 : 0);
      if (dist[u] + cost < dist[v]) {
        dist[v] = dist[u] + cost;
        prev[v] = u;
      }
    });
  }
  const last = nodes.length - 1;
  if (!isFinite(dist[last]) || prev[last] < 0) return null;
  const picked = [];
  let travelled = 0;
  for (let v = last; v > 0; v = prev[v]) {
    travelled += segKm(nodes[prev[v]].pt, nodes[v].pt);
    if (nodes[prev[v]].x) picked.unshift(nodes[prev[v]].x);
  }
  return travelled < total * 1.75 ? picked : null;
}
// A corridor waypoint must lie close to the chord between its
// endpoints: a station far off the chord is on a different
// railway. The old 0.34deg floor admitted Watford Junction
// (0.25deg off a 0.35deg leg) and St Albans City onto the
// Finsbury Park -> Stevenage leg (live 12 Dec 2026), and the
// chain then bent the Horsham -> Peterborough line through
// them. Long legs keep the generous coastal cap (0.22*len,
// capped at 1.6deg): genuine coastal bends run to ~0.42deg
// off a 1.98deg leg (Roma -> Ancona via Foligno), and the
// Trieste coastal hubs to ~0.26deg off a 1.47deg leg.
// Short legs get an absolute 0.05deg floor: a genuinely bendy
// short line (Norwood Junction -> London Bridge via Sydenham,
// 12 Dec 2026: the real line bulges 0.044deg east of a 0.108deg
// chord around Crystal Palace) needs it, and the known
// wrong-railway hubs sit far beyond it (Watford 0.299deg off
// Luton -> St Pancras, St Albans 0.50deg, Watford 0.71deg off
// Finsbury Park -> Stevenage).
function corridorDeviationCap(len) {
  // Genuine bends top out at a 0.23 deviation/length ratio
  // (Taormina off the Reggio->Siracusa chord, 12 Dec 2026);
  // wrong-railway hubs sit at 0.29+ (St Albans 0.50, Watford
  // 0.71 off Finsbury Park->Stevenage; Watford 0.299 off
  // Luton Airport Parkway->St Pancras, 12 Dec 2026 — the old
  // 0.30 cap admitted it onto the Midland Main Line leg).
  // 0.25 splits them with margin either way.
  // Near-endpoint hubs are excluded separately by the t-floor
  // below (West Hampstead Thameslink is only 0.25 off the
  // chord but sits at t=0.02, essentially on the origin).
  return Math.min(1.6, Math.max(0.25 * len, 0.05));
}
// A corridor detour must stay within 30% of the direct leg
// (+5km slack): Finsbury Park -> Stevenage via Watford/St
// Albans/Harpenden was 57km for a 38km leg (1.50x, live 12 Dec
// 2026) and Paddington -> Bristol via Salisbury 1.41x, while
// genuine coastal bends top out ~1.24x (Roma -> Ancona).
function corridorDetourTooLong(from, to, pts) {
  const direct = segKm(from, to);
  let path = 0, prev = from;
  (pts || []).concat([to]).forEach(p => {
    path += segKm(prev, p);
    prev = p;
  });
  return path > direct * 1.30 + 5;
}
// A picked waypoint that makes the path double back (turn
// > 90°) is on the wrong railway, not a bend: real lines turn
// gradually, but two nearby lines crossing the chord can both
// contribute stations — Denmark Hill on the South London line,
// picked between New Cross Gate and Honor Oak Park on the
// Sydenham line, made the London Bridge -> East Croydon leg
// zigzag west then east (12 Dec 2026). The fold also breaks
// the numbered-stop spread: markers pushed along a folded arc
// stay stacked on screen (Farringdon / City Thameslink 10px
// apart after spreading 30px of arc). Drop the middle point
// of any sharp reversal and re-check; endpoints are fixed, so
// only interior points are candidates.
function dropZigzagWaypoints(items, getPt, fromPt, toPt) {
  const out = (items || []).slice();
  let changed = true;
  while (changed) {
    changed = false;
    // Endpoints count as neighbours: the first/last waypoint
    // can zigzag against the leg's own endpoints (East Croydon
    // -> Waddon -> Norbury turns >90deg at Waddon, James
    // 13:10 20 Dec 2026) and the old interior-only check never
    // saw it, because Waddon was the first pick.
    for (let i = 0; i < out.length; i++) {
      const a = i === 0 ? fromPt : getPt(out[i - 1]);
      const b = getPt(out[i]);
      const c = i === out.length - 1 ? toPt : getPt(out[i + 1]);
      if (!a || !b || !c) continue;
      const kx = Math.cos(b[0] * Math.PI / 180) * 111.32;
      const v1x = (b[1] - a[1]) * kx, v1y = (b[0] - a[0]) * 111.32;
      const v2x = (c[1] - b[1]) * kx, v2y = (c[0] - b[0]) * 111.32;
      if (v1x * v2x + v1y * v2y < 0) {
        out.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return out;
}
// A long straight segment between sparse stops (Firenze->Roma
// on a Frecciarossa stopping pattern) reads as a chord cutting
// across country — James: "It shouldn't be straight. It should
// be connecting to other hubs." Route long segments via
// intermediate hub stations from the dots dataset that lie on
// the corridor (projection between the endpoints, close to the
// line), so the line follows the railway through its hubs. If
// no hub lies on the corridor, the segment is approximate:
// callers draw it faded/dashed rather than as a confident chord.
function corridorHubPoints(p, q) {
  const ferry = ferryWaypoints(p[0], p[1], q[0], q[1]);
  if (!stationDotsData) return ferry.map(w => [w.lat, w.lon]);
  const dLat = q[0] - p[0], dLon = q[1] - p[1];
  const len2 = dLat * dLat + dLon * dLon;
  // Short coastal segments bend too: Trieste->Monfalcone is
  // 0.27deg and chorded the gulf; Sistiana sits 0.03deg off
  // that chord on the real coastal line. Universal rule:
  // anything over ~10km corridor-expands (was ~15km: the
  // 12km Norwood Junction -> London Bridge leg chorded across
  // Sydenham at 0.0118deg2, 12 Dec 2026).
  if (len2 < 0.008) return ferry.map(w => [w.lat, w.lon]);
  const len = Math.sqrt(len2);
  const cands = stationDotsData
    .map(d => {
      const t = ((d.lat - p[0]) * dLat + (d.lon - p[1]) * dLon) / len2;
      const projLat = p[0] + t * dLat, projLon = p[1] + t * dLon;
      const dist = Math.hypot(d.lat - projLat, d.lon - projLon);
      return {t: t, dist: dist, imp: dotImportance(d), d: d};
    })
    .filter(x => x.t > (len > 2 ? 0.02 : 0.08) && x.t < 0.92
      // Long sparse segments (Reggio->Roma) bend far from the
      // chord along the coast; a 0.28deg cap excluded every
      // Calabria hub and chorded the Tyrrhenian. L-shaped
      // coasts (Reggio->Catanzaro) deviate 0.3deg+; the chain
      // below, not the deviation cap, keeps picks coastal.
      // The cap is proportional to the leg (see
      // corridorDeviationCap): a fixed floor admitted
      // off-line hubs on short legs.
      && x.dist < corridorDeviationCap(len)
      && straitCandidateOk(p[0], p[1], q[0], q[1],
        x.d.lat, x.d.lon));
  const chain = corridorChain(p, q, cands);
  let picked = (chain && chain.length
      ? chain
      : pickCorridorCandidates(cands.filter(x =>
          x.t > (len > 2 ? 0.02 : 0.08) && x.t < 0.92
          && x.dist < corridorDeviationCap(len)),
        len, 16))
    .map(x => ({pt: [x.d.lat, x.d.lon], t: x.t}));
  // A picked set that detours wildly (wrong railway, e.g. the
  // Finsbury Park -> Stevenage leg via Watford) is worse than
  // no hubs at all: drop it and draw the honest chord.
  if (picked.length
      && corridorDetourTooLong(p, q, picked.map(x => x.pt))) {
    picked.length = 0;
  }
  // Drop any waypoint that makes the path double back (a
  // station on a neighbouring line that happens to sit near
  // the chord). Ferry waypoints merge in below and are exempt.
  picked = dropZigzagWaypoints(picked, x => x.pt, p, q);
  ferry.forEach(w => picked.push({pt: [w.lat, w.lon],
    t: ((w.lat - p[0]) * dLat + (w.lon - p[1]) * dLon) / len2}));
  // Drop genuine near-duplicates only (same station from two
  // sources, a few hundred metres apart). The old 0.02deg
  // (~2.2km) threshold ate whole chains in dense areas: on the
  // Norwood Junction -> London Bridge leg the Sydenham-line
  // stations sit 1-2km apart, so every pick after Anerley was
  // within 0.02deg of an earlier one and the leg drew as a
  // straight chord (Sutton, 12 Dec 2026). 0.003deg (~330m)
  // keeps distinct stations while still merging duplicates.
  return picked
    .filter((x, i, arr) => !arr.some((o, j) => j < i
      && Math.hypot(o.pt[0] - x.pt[0], o.pt[1] - x.pt[1]) < 0.003))
    .sort((a, b) => a.t - b.t)
    .map(x => x.pt);
}
function expandCorridor(pts) {
  // Returns {pts, approximate, segments, noDots}: pts with hub
  // points inserted on long segments; segments are per-leaf-leg
  // {pts, approximate, ferry, label}. ``noDots`` is set when the
  // dots dataset was missing at expansion time (fetch failing
  // through a deploy restart): every leaf is then a guess, and
  // drawRouteSegments dashes the line instead of drawing a
  // confident solid chord (Sutton->London Bridge drew a solid
  // chord for four minutes live, 12 Dec 2026, because the dots
  // had not landed yet). Expansion is RECURSIVE:
  // hub->endpoint sublegs re-expand through their own coastal
  // waypoints (Reggio->Palermo left a 54km subleg, Reggio->
  // Soverato 37km, drawn as one chord). A leaf is approximate
  // only when no corridor hub exists for it at all; styling
  // is decided per subsegment in drawRouteSegments, never
  // for a whole multi-point segment — seg-level approximate
  // dashed every subsegment of every other train's route and
  // fanned pale dashed chords across the strait/Ionian from
  // Reggio (live 6 Dec 2026). The Messina ferry subsegment
  // is dashed + labelled traghetto / ferry.
  const out = [];
  const segments = [];
  let approximate = false;
  const expandLeg = (q, p, depth) => {
    // Recursive subleg expansion only for long sublegs: short
    // ones are already stop-to-stop geometry, and re-expanding
    // them invented detours (Vibo Marina->Briatico->Vibo
    // Marina loop). Reject hub sets that detour wildly.
    const parentKm = segKm(q, p);
    let hubs = depth < 3 && (depth === 0 || parentKm > 25)
      ? corridorHubPoints(q, p) : [];
    if (hubs.length) {
      // Second line of defence behind the guard inside
      // corridorHubPoints: a hub set that detours wildly is
      // worse than a straight chord (see corridorDetourTooLong).
      // Ferry ports are the real crossing, not a corridor
      // guess, so the guard never drops them: Reggio->Messina
      // via Villa San Giovanni + Messina Marittima is 1.8x
      // the strait chord (12 Dec 2026) and the guard would
      // otherwise erase the traghetto and draw one 11km
      // dashed chord instead of the two short ferry hops.
      const ferryPts = ferryWaypoints(q[0], q[1], p[0], p[1])
        .map(w => [w.lat, w.lon]);
      const isFerryPt = h => ferryPts.some(f =>
        Math.abs(f[0] - h[0]) < 1e-9
        && Math.abs(f[1] - h[1]) < 1e-9);
      const nonFerry = hubs.filter(h => !isFerryPt(h));
      if (nonFerry.length
          && corridorDetourTooLong(q, p, nonFerry)) {
        hubs = ferryPts.slice();
      }
    }
    if (hubs.length) {
      const seq = [q].concat(hubs, [p]);
      const leaves = [];
      for (let j = 1; j < seq.length; j++) {
        leaves.push(...expandLeg(seq[j - 1], seq[j], depth + 1));
      }
      return leaves;
    }
    const ferry = isFerryCrossing(q[0], q[1], p[0], p[1]);
    const km = segKm(q, p);
    const approx = !ferry && km > 15 && km <= 40;
    if (approx) approximate = true;
    return [{pts: [q, p], approximate: approx, ferry: ferry,
      label: ferry ? FERRY_LABEL : null}];
  };
  (pts || []).forEach((p, i) => {
    if (i > 0) {
      const leaves = expandLeg(pts[i - 1], p, 0);
      segments.push(...leaves);
      leaves.forEach(leaf => out.push(...leaf.pts.slice(0, -1)));
    }
    out.push(p);
  });
  // No dots at all: corridorHubPoints returns nothing, so the
  // whole expansion is stop-to-stop chords. Say so, so the
  // caller can draw them as approximate (dashed) rather than
  // as a confident route.
  const noDots = !stationDotsData || !stationDotsData.length;
  return {pts: out, approximate: approximate, segments: segments,
    noDots: noDots};
}
// Permanent ferry label: an explicit marker at the strait
// midpoint, offset above the segment. A permanent Leaflet
// tooltip on the polyline never showed on the live Reggio map
// (6 Dec 2026) — tooltips on paths have no anchor until hover.
// One label per layer group, readable at any zoom.
function addFerryLabel(group) {
  if (!group || group._ferryLabel || typeof L === 'undefined') {
    return;
  }
  const mid = [(FERRY_VILLA.lat + FERRY_MARITTIMA.lat) / 2,
               (FERRY_VILLA.lon + FERRY_MARITTIMA.lon) / 2];
  const marker = L.marker(mid, {
    icon: L.divIcon({className: 'ferry-label-marker',
      html: '<span class="ferry-label ferry-label-visible">'
        + FERRY_LABEL + '</span>',
      iconSize: [124, 24], iconAnchor: [62, 34]}),
    interactive: false, keyboard: false, zIndexOffset: 1200,
    title: FERRY_LABEL});
  marker._ferryLabel = true;
  group._ferryLabel = marker;
  marker.addTo(group);
  const el = marker.getElement && marker.getElement();
  if (el) el.dataset.labelKind = 'ferry';
}
function drawRouteSegments(expanded, style, group, opts) {
  // Styling is PER SUBSEGMENT, never per segment: the old
  // seg.approximate flag dashed every subsegment of the leg,
  // and with many other trains drawn that fanned pale dashed
  // chords across the strait and down the Ionian from Reggio
  // (live 6 Dec 2026). Now: ferry subsegment dashed +
  // labelled traghetto; approximate dashed only where the
  // subsegment itself is genuinely uncertain AND short
  // (<=18km, no corridor hub, not crossing sea); everything
  // else solid through stops/coastal waypoints. Long sea
  // approximate subsegments are suppressed by guardRuns.
  // ``opts.dashNoDots`` (train view only): when the corridor
  // expanded with no dots dataset at all (``expanded.noDots``),
  // every non-ferry, non-sea subsegment is a guess, so it
  // draws dashed instead of as a confident solid chord
  // (Sutton->London Bridge, 12 Dec 2026). The flag is opt-in
  // because the station graph's own guard requires that a
  // dots-less draw show dashed ONLY for ferry crossings
  // (Reggio strait, harness-reggio-dashed) — the train view
  // opts in, the graph does not.
  const noDots = !!(opts && opts.dashNoDots && expanded.noDots);
  (expanded.segments && expanded.segments.length
    ? expanded.segments
    : [{pts: expanded.pts, approximate: expanded.approximate}])
    .forEach(seg => {
      if (seg.pts.length < 2) return;
      guardRuns(seg.pts, seg.approximate || noDots).forEach(guarded => {
      let run = [guarded[0]], runKind = null;
      const flush = () => {
        if (run.length < 2) return;
        L.polyline(run, {...style,
          ...(runKind === 'ferry'
            ? {dashArray: '2 7', opacity: 0.95,
               className: 'ferry-segment'}
            : runKind === 'approx'
              ? {dashArray: '6 6', opacity: 0.7,
                 className: 'approx-segment'} : {})})
          .addTo(group);
        if (runKind === 'ferry') addFerryLabel(group);
      };
      for (let i = 1; i < guarded.length; i++) {
        const a = guarded[i - 1], b = guarded[i];
        const kind = isFerryCrossing(a[0], a[1], b[0], b[1])
          ? 'ferry'
          : noDots && !segmentCrossesSea(a, b)
            ? 'approx'
          : seg.approximate && segKm(a, b) <= 18
              && !segmentCrossesSea(a, b)
            ? 'approx' : 'solid';
        if (runKind !== null && kind !== runKind) {
          flush();
          run = [a];
        }
        runKind = kind;
        run.push(b);
      }
      flush();
      });
    });
}
function renderTrackMap(r, fit, others) {
  const fb = document.getElementById('trackFallback');
  if (typeof L === 'undefined') { renderTrackFallback(r); return; }
  fb.style.display = 'none';
  const fresh = !trackMap;
  ensureTrackMap();
  trackLayerGroup.clearLayers(); trackLayerGroup._ferryLabel = null;
  trackMapTrainMarkers = [];
  trackMapStationMarkers = [];
  // Through every stop: unmapped stops resolve via dots or
  // interpolate between mapped neighbours (Reggio->Catanzaro
  // 5536 arrived with only endpoints mapped and chorded
  // inland); server polyline is the fallback.
  const filledPoly = filledStationPoints(r.stations, r.country);
  const poly = filledPoly.length >= 2 ? filledPoly : r.polyline;
  // A fit (new train) resets LOD to the default tier; that fit
  // zoom becomes the base the user's zoom steps are measured from.
  const routeKey = r.country + ':' + r.service_id;
  let fitting = (fit || fresh || trackRouteKey !== routeKey
    || mapFitPendingKey === routeKey) && poly.length;
  if (fitting) { mapLodTier = LOD_DEFAULT_TIER; mapLodStepsOut = 0; }
  const tier = currentLodTier();
  const fetched = classifyFetched(r, tier);
  const forkMainIdxs = new Set(fetched.filter(c => c.drawBranch)
    .flatMap(c => (c.drawRuns || c.runs).map(run => run.fork.mainIdx)));
  // The tracked route: one dark blue line, start to end, slightly
  // thicker where the train has already travelled.
  const mainLine = expandCorridor(poly);
  drawRouteSegments(mainLine, {color: '#0b2a6b', weight: 4},
    trackLayerGroup, {dashNoDots: true});
  // Travelled portion follows the EXPANDED line, ending at the
  // train's current position — never the raw calling-point
  // polyline. The raw line chords every long leg the train has
  // travelled (Norwood Junction -> London Bridge drew a
  // straight chord over the Sydenham bend, 12 Dec 2026), drawn
  // thicker (weight 6) on top of the bent line. The fraction
  // is projected from the train's actual position onto the
  // expanded line; the raw progress is the fallback, and a
  // projection that disagrees wildly with it (a parallel leg
  // nearer than the train's own) falls back to progress too.
  const posNow = displayPosition(r) || {};
  const prog = posNow.progress || 0;
  let travelledFrac = prog;
  if (mainLine.pts && mainLine.pts.length > 1
      && posNow.lat != null && posNow.lon != null) {
    const frac = fractionAlongPolyline(mainLine.pts,
      posNow.lat, posNow.lon);
    if (frac != null && Math.abs(frac - prog) <= 0.15) {
      travelledFrac = frac;
    }
  }
  const travelled = travelledPolyline(mainLine.pts || poly, travelledFrac);
  // The travelled overlay follows the same honesty rule as the
  // main line: while the corridor had no dots, the travelled
  // stretch is a chord too, so it draws dashed (not a solid
  // chord over the dashed line) until the heal re-renders it.
  if (travelled.length > 1) L.polyline(travelled, {color: '#0b2a6b', weight: 6,
    ...(mainLine.noDots ? {dashArray: '6 6', opacity: 0.7,
      className: 'approx-segment'} : {})}).addTo(trackLayerGroup);
  // If the corridor had no dots to expand through, this route
  // drew as chords — subscribe to the dots landing and
  // re-render once, instead of waiting for the next poll tick
  // (up to 240s when the signature is unchanged, and the
  // one-shot re-render in renderOtherStationDots only fires
  // for a fetch it started itself). The dots fetch is shared
  // (loadStationDots dedupes), so this costs no extra request;
  // the one-shot flag keeps it to a single re-render per
  // service, so re-renders cannot stack retries. If the fetch
  // failed (a deploy restart returning 502, 12 Dec 2026),
  // retry every 10s until the dots land — no cap, so a long
  // outage cannot strand a chord on screen.
  if (!stationDotsData
      && window._dotsHealFor !== serviceKey(r.service_id)) {
    const myService = r.service_id;
    window._dotsHealFor = serviceKey(myService);
    const heal = () => {
      if (trackMode !== 'train' || trackView !== 'map'
          || !trackData || !trackData.tracked
          || serviceKey(trackData.tracked.service_id)
            !== serviceKey(myService)) {
        if (window._dotsHealFor === serviceKey(myService)) {
          window._dotsHealFor = null;
        }
        return;
      }
      if (window._dotsRerenderedFor
          && serviceKey(window._dotsRerenderedFor)
            === serviceKey(myService)) {
        window._dotsHealFor = null;
        return;
      }
      loadStationDots().then(() => {
        if (stationDotsData && stationDotsData.length) {
          if (window._dotsRerenderedFor
              && serviceKey(window._dotsRerenderedFor)
                === serviceKey(myService)) {
            window._dotsHealFor = null;
            return;
          }
          window._dotsRerenderedFor = myService;
          window._dotsHealFor = null;
          renderTrackView(trackData.tracked, false,
            trackData.others || []);
        } else {
          // No cap on retries: the old 12-attempt cap (~2 min)
          // plus the poll tick backing off to 240s left a
          // confident chord on screen for the whole 22:53-22:57
          // verification window on 12 Dec 2026 (the deploy
          // restart kept the dots fetch failing). One small
          // fetch per 10s while this train is displayed is
          // cheap, and the guard above stops the chain the
          // moment the user navigates away or the train
          // changes, so it cannot run away.
          setTimeout(heal, 10000);
        }
      }).catch(() => {
        setTimeout(heal, 10000);
      });
    };
    heal();
  }
  // Branch lines: only the DIVERGING part of a partial-share
  // train's route, in a lighter blue, joined at the shared
  // station. Same-route trains get no polyline (their dot sits on
  // the main line); no-share trains get no line at all.
  const selStation = trackSelected && trackSelected.kind === 'station' ? trackSelected : null;
  fetched.filter(c => c.drawBranch).forEach(c => {
    (c.drawRuns || c.runs).forEach(run => {
      const forkStation = r.stations[run.fork.mainIdx];
      const runStations = c.route.stations.slice(run.from, run.to + 1);
      // Through the train's actual stops, then via corridor
      // hubs on any long sparse segment — never one straight
      // chord across country. No hub on the corridor = faded
      // dashed approximate.
      const branchStations = run.dir === 'after'
        ? [forkStation].concat(runStations)
        : runStations.concat([forkStation]);
      const rawPts = filledStationPoints(branchStations,
        c.route.country).filter(validLatLon);
      const expanded = expandCorridor(rawPts);
      if (expanded.pts.length >= 2) {
        drawRouteSegments(expanded,
          {color: c.color, weight: 3, opacity: 0.9,
           className: 'branch-line'}, trackLayerGroup,
          {dashNoDots: true});
      }
      // Branch stations are detail: all at the default tier and
      // closer, run endpoints one tier out, none furthest out.
      (showStations ? runStations.filter((s, j) => (tier >= 2
          || (tier === 1 && (j === 0 || j === runStations.length - 1)))
          && s.lat != null && s.lon != null) : [])
        .forEach(s => {
        const isSel = selStation && (s.code === selStation.key || s.name === selStation.name);
        const marker = L.marker([s.lat, s.lon],
          {icon: mapStationIcon(s, !!isSel, false, true),
           zIndexOffset: 1100, title: s.name})
          .bindPopup(stationDotPopup(s))
          .bindTooltip(stationDotTitle(s))
          .on('click', guardedMarkerClick(() => showStationDetails(c.route.country, s)))
          .addTo(trackLayerGroup);
        trackMapStationMarkers.push({marker: marker,
          expectedTs: s.expected_ts != null ? s.expected_ts : s.scheduled_ts,
          name: s.name,
          isSel: !!isSel, isHub: false, small: true,
          passedShown: !!s.passed});
      });
    });
  });
  // The tracked train's own stops are hollow circles, ALWAYS
  // shown at every zoom tier and whatever the Other-stations
  // toggle says — they are the route (3876 Venezia->Trieste
  // showed only the line at fit zoom, 6 Dec 2026). Small at
  // low tiers so a long route stays readable; labels remain
  // LOD-filtered. Clicking one opens its departures and
  // arrivals in the details panel below the map. Drawn above
  // the polyline (zIndexOffset), below the train triangles.
  // Small (17px) numbered markers at and below the default tier,
  // and one zoom step in: on a dense route (Bedford->Brighton,
  // 12 Dec 2026) the 21px numbers spread along the
  // central-London cluster sit on Paddington's and Liverpool
  // Street's dots and block their labels on every side; 17px
  // markers leave a clear side for both. Full size returns
  // when zoomed further in (zoom 10+), where the true gaps
  // are wide enough that the spread stays clear of the dots.
  const ownStopSmall = tier <= LOD_DEFAULT_TIER
    || (trackMap && trackMap.getZoom() <= 9);
  // Numbered stops: calling order 1..N, fixed by the timetable,
  // matching the "#" column in the Stops table.
  const ownStates = stopStates(r, replayClockMs());
  (r.stations || []).forEach((s, i) => {
    // Unmapped stops are in the stops list, never on the map.
    if (s.lat == null || s.lon == null) return;
    const isSel = selStation && (s.code === selStation.key || s.name === selStation.name);
    const marker = L.marker([s.lat, s.lon],
      {icon: mapStationIcon(
         {...s, passed: ownStates[i] && ownStates[i].passed},
         !!isSel, false, ownStopSmall,
         i + 1, ownStates[i] && ownStates[i].isNext),
       // Numbered stops sit in the numberedStopPane (above
       // triangles and labels) with a high offset inside it,
       // so a stop number is never covered — Bedford->Brighton,
       // 12 Dec 2026: #17 under the tracked triangle.
       zIndexOffset: 2500, pane: numberedStopPane()})
      .bindPopup(stationDotPopup(s)
        + '<br>Click the station for departures &amp; arrivals')
      .bindTooltip(stationDotTitle(s))
      .on('click', guardedMarkerClick(() => showStationDetails(r.country, s)))
      .addTo(trackLayerGroup);
    if (tier >= 4 && (i === 0 || i === r.stations.length - 1
        || forkMainIdxs.has(i) || isSel)) {
      marker.bindTooltip(escHtml(s.name), {permanent: true, direction: 'top',
        className: 'lod-label lod-station-label', interactive: false});
    }
    trackMapStationMarkers.push({marker: marker,
      expectedTs: s.expected_ts != null ? s.expected_ts : s.scheduled_ts,
      name: s.name,
      isSel: !!isSel, isHub: false, small: ownStopSmall,
      passedShown: ownStates[i] && ownStates[i].passed,
      stopNumber: i + 1,
      nextShown: ownStates[i] && ownStates[i].isNext});
  });
  // Trains are orange triangles pointing along their route; the
  // tracked one is bigger with a dark outline and ALWAYS drawn
  // (every tier, both toggles, above line/stops/others via
  // zIndexOffset) — if its position is unusable it falls back
  // to its next/first mapped stop rather than vanishing. Other
  // trains: only those that belong on the diagram (same route,
  // or a drawn branch) — no-share trains and trains beyond the
  // branch cap stay in the nearby list. Clicking a triangle
  // tracks that train at once, same as clicking its table row.
  const trains = [{kind: 'tracked', route: r, label: r.uid || trackLabel(r.country, r.service_id), isTracked: true}]
    .concat(fetched.filter(c => c.drawDot)
      .map(c => ({kind: c.cls.kind, route: c.route, label: c.label,
                  isTracked: false,
                  notDeparted: trainNotDeparted(c.route)})));
  // Spread trains that sit on top of each other (e.g. two trains
  // not yet departed from the same station) so each is clickable.
  const displayPos = trains.map(t => {
    let p = displayPosition(t.route);
    if ((!p || !validLatLon([p.lat, p.lon])) && t.isTracked) {
      const sts = t.route.stations || [];
      const anchor = sts.find(s => s.is_next && s.lat != null && s.lon != null)
        || sts.find(s => s.lat != null && s.lon != null);
      if (anchor) {
        p = {lat: anchor.lat, lon: anchor.lon,
          progress: (p && p.progress) || 0};
      }
    }
    return p;
  });
  const mapSpanLat = (() => {
    try {
      const b = trackMap.getBounds();
      return b.getNorth() - b.getSouth();
    } catch (e) { return 0.1; }
  })();
  const spread = spreadTrainPositions(displayPos.map((p, i) =>
    ({position: p || {lat: 0, lon: 0}, isTracked: trains[i].isTracked,
      bearingDeg: trainBearingDeg(trains[i].route,
        (p && p.progress) || 0)})),
    spreadRadiusDeg(mapSpanLat));
  document.getElementById('trackSpreadNote').style.display = spread.spread ? 'block' : 'none';
  const drawOneTrain = (i, display) => {
    const t = trains[i];
    const pos = displayPos[i];
    if (!pos || !validLatLon([pos.lat, pos.lon])) return;
    // Spread can push the triangle off its line: snap it back
    // onto the train's own route (a no-op for the tracked
    // train, whose position already interpolates along it).
    display = snapDisplayToRoute(display, t.route, t.route.country);
    display = separateFromPlacedMarkers(display,
      routeDrawnPoints(t.route, t.route.country));
    const tipText = mapTrainTooltipText(t, tier);
    const marker = L.marker(display,
      {icon: mapTrainIcon(t.route, pos.progress, t.isTracked,
         t.notDeparted),
       // Tracked on top, then same-route (on the main line),
       // then branch trains.
       zIndexOffset: t.isTracked ? 2000 : t.kind === 'same' ? 1500 : 1000})
      .bindTooltip(escHtml(tipText),
        tier >= 3 ? trainLabelTooltipOptions(display, tipText) : {})
      .on('click', guardedMarkerClick(() => trackTrain(t.route.service_id, null,
        hintFromRoute(t.route))))
      .addTo(trackLayerGroup);
    const markerEl = marker.getElement && marker.getElement();
    if (markerEl) markerEl.dataset.serviceId = t.route.service_id;
    trackMapTrainMarkers.push({marker: marker, route: t.route,
      isTracked: t.isTracked, kind: t.kind,
      notDeparted: !!t.notDeparted,
      latLng: [display[0], display[1]],
      spread: [display[0] - pos.lat, display[1] - pos.lon]});
  };
  // Fresh label placement for this render: train labels must
  // not stack on each other (see placedTrainLabelBoxes).
  placedTrainLabelBoxes = [];
  drawSpreadMarkers(spread, i => trains[i].isTracked, drawOneTrain,
    (members, centre) => {
      const labels = members.map(i => trains[i].label).join(', ');
      // A collapsed cluster stands at one station shared by its
      // members: snap its centre onto the first member's line.
      centre = snapDisplayToRoute(centre,
        trains[members[0]].route, trains[members[0]].route.country);
      const marker = L.marker(centre, {icon: clusterMarkerIcon(members.length),
        zIndexOffset: 1000})
        .bindTooltip(members.length + ' trains here (' + escHtml(labels)
          + ') — click to zoom in',
          {direction: 'top', interactive: false})
        .on('click', guardedMarkerClick(() => zoomInOnCluster(centre)))
        .addTo(trackLayerGroup);
      const markerEl = marker.getElement && marker.getElement();
      if (markerEl) {
        markerEl.dataset.serviceIds = members
          .map(i => trains[i].route.service_id).join(',');
      }
      trackMapTrainMarkers.push({marker: marker,
        route: trains[members[0]].route, isTracked: false,
        kind: 'same', notDeparted: false, spread: [0, 0],
        latLng: [centre[0], centre[1]],
        clusterCount: members.length});
    });
  // Own stops are never hidden, so the hint is trains-only.
  // The counter counts triangles actually drawn (tracked
  // included), not the number the code intended to draw —
  // see countDrawnTrainMarkers.
  const drawnMarkers = countDrawnTrainMarkers();
  const totalTrains = 1 + (fetched.totalOthers || 0);
  if (showOthers && drawnMarkers < totalTrains) {
    setLodHint(drawnMarkers, totalTrains, 'trains',
      !showBranches && fetched.hiddenByBranches
        ? 'branches off' : null);
  } else {
    clearLodHint();
  }
  // Fit the bounds when the caller asked for it, or when this route
  // has never been fitted yet: a freshly created Leaflet map has no
  // view (world zoom), and a train first loaded in line view has
  // never been centred — switching to the map must centre it.
  // Refreshes, view switches and dot clicks for the SAME route never
  // re-fit (trackRouteKey records the last fitted route), so the
  // user's pan/zoom is respected afterwards.
  // Zoom subject: the tracked train's current position
  // (origin before it has one).
  const trackedPos = displayPosition(r);
  const firstMapped = (r.stations || [])
    .find(s => s.lat != null && s.lon != null);
  const trainFocus = trackedPos && validLatLon([trackedPos.lat, trackedPos.lon])
    ? [trackedPos.lat, trackedPos.lon]
    : (firstMapped ? [firstMapped.lat, firstMapped.lon] : null);
  if (trainFocus && validLatLon(trainFocus)) mapZoomFocus = trainFocus;
  // Fit points: the corridor-expanded route AND the tracked
  // train itself — the train must always be in frame at the
  // default fit (RJ 84 near Muenchen Ost was off-map while
  // the view sat on Verona-Vicenza, 6 Dec 2026).
  const fitPtsAll = mainLine.pts.filter(validLatLon)
    .concat(trainFocus && validLatLon(trainFocus)
      ? [trainFocus] : []);
  if (!fitting && trackFitSpan && trackFitSpan.key === routeKey
      && fitPtsAll.length) {
    // A partial first payload (one leg of a cross-border
    // stitch) fitted a small span; the enriched full route
    // must re-fit rather than stay zoomed on the first leg.
    const la = fitPtsAll.map(p => p[0]);
    const lo = fitPtsAll.map(p => p[1]);
    const spanLatNow = Math.max(...la) - Math.min(...la);
    const spanLonNow = Math.max(...lo) - Math.min(...lo);
    if (spanLatNow > trackFitSpan.lat * 1.3 + 0.2
        || spanLonNow > trackFitSpan.lon * 1.3 + 0.2) {
      fitting = true;
    }
  }
  if (fitting) {
    const fitPts = fitPtsAll;
    if (fitPts.length) {
      // Container may have been hidden/resized since the map
      // was created (line->map switch, phone rotation):
      // fitBounds against a stale size zooms wrong.
      try { trackMap.invalidateSize(); } catch (e) { /* viewless */ }
      // Whole-route fit normally (Paris->Perpignan reads well);
      // only a very long route caps the span around the train,
      // so it stays visible at a usable zoom.
      const lats = fitPts.map(p => p[0]);
      const lons = fitPts.map(p => p[1]);
      const spanLat = Math.max(...lats) - Math.min(...lats);
      const spanLon = Math.max(...lons) - Math.min(...lons);
      if ((spanLat > 6 || spanLon > 9) && trainFocus) {
        fitMapBounds(fitPts, trainFocus, {lat: 3, lon: 4.5});
      } else {
        fitMapBounds(fitPts);
      }
      trackRouteKey = routeKey;
      trackFitSpan = {key: routeKey, lat: spanLat, lon: spanLon};
      if (mapFitPendingKey === routeKey) mapFitPendingKey = null;
    }
  }
  // A map created in the same tick its container became visible may
  // have measured a zero size: recalculate now so tiles load.
  if (fresh) trackMap.invalidateSize();
  // Spread clustered numbered stops along the route (after the
  // fit, when container points are true) so every number reads
  // — before the dots render, so dot labels clear the spread
  // positions.
  spreadNumberedStopMarkers(r);
  flipOwnStopLabelsClearOfNumbers();
  renderOtherStationDots();
  // A station re-render (chunk landing / refresh tick) must not
  // leave the zoomed-out overlay stale: re-trigger it here
  // (debounced) so the network trains refresh with the board
  // instead of only on pan/zoom.
  if (trackView === 'map') scheduleNetworkOverlay();
}
// Station graph on the map: the same merged network as the line
// view, drawn geographically — each shared segment is ONE
// polyline (through any pruned intermediate stops), shaded by
// traffic, with board trains as rotated triangles at their
// interpolated positions. The Other-trains toggle hides the
// trains only; the route network is the station view itself.
function renderStationLinesMap(fit) {
  const fb = document.getElementById('trackFallback');
  fb.style.display = 'none';
  if (typeof L === 'undefined') return;
  const fresh = !trackMap;
  ensureTrackMap();
  trackLayerGroup.clearLayers(); trackLayerGroup._ferryLabel = null;
  trackMapTrainMarkers = [];
  trackMapStationMarkers = [];
  const hub = stationLines.hub;
  const routeKey = 'station:' + hub.country + ':' + hub.key;
  const fitting = fit || fresh || mapFitPendingKey === routeKey
    || (trackRouteKey !== routeKey && !mapUserZoomed);
  if (fitting) { mapLodTier = LOD_DEFAULT_TIER; mapLodStepsOut = 0; }
  const tier = currentLodTier();
  const tierGraph = stationGraphForTier(tier);
  const graph = tierGraph.graph;
  // Fit FIRST, hub-centred and bounded, so edges can be clipped/
  // faded at the actual viewport edge below. A far terminus
  // (Venezia -> Roma) must never dictate zoom or squeeze the hub
  // to the edge with half the map empty sea (James, 6 Dec 2026):
  // bounds are symmetric around the hub, sized by stations
  // within two hops, capped at ~0.55deg lat / 0.9deg lon. Far
  // legs run off-map faded; zooming out reveals them.
  const hubNode = graph.nodeById.get(graph.hubId);
  const hubPt = hubNode && validLatLon([hubNode.lat, hubNode.lon])
    ? [hubNode.lat, hubNode.lon] : null;
  if (hubPt) mapZoomFocus = hubPt;
  if (fitting && hubPt) {
    let fitPts = graph.nodes
      .filter(n => n.dist <= 2 && validLatLon([n.lat, n.lon]))
      .map(n => [n.lat, n.lon]);
    if (fitPts.length < 2) fitPts = [hubPt];
    fitMapBounds(fitPts, hubPt, {lat: 0.45, lon: 0.75});
    trackRouteKey = routeKey;
    if (mapFitPendingKey === routeKey) mapFitPendingKey = null;
  }
  let viewBounds = null;
  try { viewBounds = trackMap.getBounds(); } catch (e) { /* viewless */ }
  mapGraphRenderBounds = viewBounds;
  const inView = p => !viewBounds
    || viewBounds.pad(0.05).contains(L.latLng(p[0], p[1]));
  // Clip a segment to the viewport (Liang-Barsky in lat/lon).
  const clipSegment = (p, q, pad) => {
    if (!viewBounds) return [p, q];
    const b = viewBounds.pad(pad == null ? 0.05 : pad);
    let t0 = 0, t1 = 1;
    const dLat = q[0] - p[0], dLon = q[1] - p[1];
    const clip = (pk, qk) => {
      if (Math.abs(pk) < 1e-12) return qk >= 0;
      const r = qk / pk;
      if (pk < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
      else { if (r < t0) return false; if (r < t1) t1 = r; }
      return true;
    };
    if (!clip(-dLat, p[0] - b.getSouth())
        || !clip(dLat, b.getNorth() - p[0])
        || !clip(-dLon, p[1] - b.getWest())
        || !clip(dLon, b.getEast() - p[1])) return null;
    return [[p[0] + t0 * dLat, p[1] + t0 * dLon],
            [p[0] + t1 * dLat, p[1] + t1 * dLon]];
  };
  // Shared segments draw ONCE: spine + routed (or two graph
  // edges through the same stops) used to draw parallel
  // doubles Roma-Ladispoli/Latina. Traffic width on the
  // surviving edge already encodes how many trains use it.
  const drawnSegKeys = new Set();
  graph.edges.slice()
    .sort((x, y) => (y.count || 1) - (x.count || 1))
    .forEach(e => {
    const a = graph.nodeById.get(e.a);
    const b = graph.nodeById.get(e.b);
    // Through every intermediate stop of the trains using this
    // segment (e.via), never a sparse-stop chord skipping them.
    // Through every intermediate stop, unmapped ones resolved
    // via dots or interpolated between mapped neighbours —
    // never a sparse-stop chord skipping them (Reggio south
    // via Pellaro/Aeroporto, east via Melito/Bova/Locri).
    const edgeStations = [{name: a.name, code: a.code,
        lat: a.lat, lon: a.lon}]
      .concat(e.via || [])
      .concat([{name: b.name, code: b.code, lat: b.lat, lon: b.lon}]);
    const pts = expandCorridor(
      filledStationPoints(edgeStations, hub.country)).pts;
    if (pts.length < 2) return;
    const far = pts.some(p => !inView(p));
    e.far = far;
    const weight = e.width * (tier < 2 && e.count <= 1 ? 0.6 : 1);
    const clipPts = pad => {
      const out = [];
      for (let i = 1; i < pts.length; i++) {
        const seg = clipSegment(pts[i - 1], pts[i], pad);
        if (!seg) continue;
        if (!out.length
            || Math.abs(out[out.length - 1][0] - seg[0][0]) > 1e-9
            || Math.abs(out[out.length - 1][1] - seg[0][1]) > 1e-9) {
          out.push(seg[0]);
        }
        out.push(seg[1]);
      }
      return out;
    };
    // NO far-edge dashed underlay: even clipped at pad 0.35 it
    // fanned dashed chords west/SW across the sea from Reggio
    // (live 15:47, 6 Dec 2026; routed-payload harness). The
    // solid edge clipped at the viewport already shows the
    // direction continuing off-map.
    const clippedAll = clipPts(0.05);
    if (clippedAll.length < 2) return;
    // Universal guard on station edges too: a long segment
    // crossing sea that corridor expansion could not fix is
    // suppressed, not dashed across the water.
    guardRuns(clippedAll).forEach(clippedRaw => {
    // Drop subsegments already drawn by a busier edge.
    const clippedRuns = [];
    let dedupRun = [clippedRaw[0]];
    for (let i = 1; i < clippedRaw.length; i++) {
      const aKey = clippedRaw[i - 1].map(v => v.toFixed(3)).join(',');
      const bKey = clippedRaw[i].map(v => v.toFixed(3)).join(',');
      const segKey = aKey < bKey ? aKey + '|' + bKey
        : bKey + '|' + aKey;
      if (drawnSegKeys.has(segKey)) {
        if (dedupRun.length >= 2) clippedRuns.push(dedupRun);
        dedupRun = [clippedRaw[i]];
      } else {
        drawnSegKeys.add(segKey);
        dedupRun.push(clippedRaw[i]);
      }
    }
    if (dedupRun.length >= 2) clippedRuns.push(dedupRun);
    clippedRuns.forEach(clipped => {
    // Only the strait subsegment is dashed + labelled; the
    // rest of a Reggio->Palermo edge stays solid coastal.
    let run = [clipped[0]], runFerry = null;
    const flushEdge = () => {
      if (run.length < 2) return;
      const edgeLine = L.polyline(run, {color: e.color,
        weight: weight,
        opacity: tier < 2 && e.count <= 1 ? 0.55 : 0.95,
        ...(runFerry ? {dashArray: '2 7'} : {}),
        className: 'station-graph-edge'
          + (runFerry ? ' ferry-segment' : '')})
        .bindTooltip(escHtml(a.name) + ' — ' + escHtml(b.name) + ' · ' + e.count
          + (e.count === 1 ? ' train' : ' trains'))
        .addTo(trackLayerGroup);
      if (runFerry) {
        edgeLine._ferry = true;
        addFerryLabel(trackLayerGroup);
      }
    };
    for (let i = 1; i < clipped.length; i++) {
      const ferry = isFerryCrossing(clipped[i - 1][0],
        clipped[i - 1][1], clipped[i][0], clipped[i][1]);
      if (runFerry !== null && ferry !== runFerry) {
        flushEdge();
        run = [clipped[i - 1]];
      }
      runFerry = ferry;
      run.push(clipped[i]);
    }
    flushEdge();
    });
    });
  });
  // Ferry label is a geographic feature of the strait: show it
  // whenever the hub is near Messina/Reggio, even if this
  // board has no Sicily train or the ferry edge is tier-pruned
  // / clipped — live Reggio showed no label at all (15:47).
  if (hubPt && Math.hypot(hubPt[0] - 38.20, hubPt[1] - 15.60) < 0.45) {
    addFerryLabel(trackLayerGroup);
  }
  // Station labels are bound after the loop, hub first, so a
  // label never lands on top of another one (Three Bridges,
  // 12 Dec 2026: the hub label half-hidden behind "Crawley",
  // "Horley" over "Gatwick Airport", the London terminals
  // stacked). A label whose box would overlap one already
  // placed stays hover-only — its popup still shows the name
  // on click. Boxes use the same estimate as
  // stationLabelBoxesPx.
  const labelCandidates = [];
  graph.nodes.forEach(n => {
    if (n.lat == null || n.lon == null) return;
    if (!showStations && !n.isHub) return;
    if (showStations && !n.isHub && !graphNodeLodVisible(n, tier)) return;
    const marker = L.marker([n.lat, n.lon],
      {icon: mapStationIcon(n, false, n.isHub, !n.isHub),
       // Above train triangles (1000): the station dot wins
       // the tap where a train waits at that station; the
       // triangle is slid clear along its line (see
       // separateFromPlacedMarkers) so it stays tappable.
       zIndexOffset: n.isHub ? 1200 : 1100, title: n.name})
      .bindPopup('<strong>' + escHtml(n.name) + '</strong>'
        + (n.isHub ? '<br>Routes in and out' : ''))
      .addTo(trackLayerGroup);
    marker._stationSelect = stationSelectClick(marker,
      () => showStationDetails(hub.country, n));
    if (n.isHub || tier >= 4 || (tier >= 3 && (n.endpoint
        || n.degree !== 2))) {
      labelCandidates.push({marker: marker, node: n});
    }
    trackMapStationMarkers.push({marker: marker, expectedTs: null,
      name: n.name,
      isSel: false, isHub: n.isHub, small: !n.isHub,
      passedShown: false});
  });
  placedStationLabelBoxes = [];
  // Labels the dots already placed (dots render on moveend
  // without a graph re-render, so a dot label can already sit
  // where a graph label wants to go — the graph must clear it,
  // not just other graph labels).
  const dotLabelBoxes = permanentLabelBoxesPx();
  labelCandidates
    .sort((a, b) => (b.node.isHub ? 1 : 0) - (a.node.isHub ? 1 : 0))
    .forEach(({marker, node}) => {
      let p;
      try { p = trackMap.latLngToContainerPoint([node.lat, node.lon]); }
      catch (e) { return; }
      if (!p || !isFinite(p.x) || !isFinite(p.y)) return;
      const clear = box => !placedStationLabelBoxes
        .concat(dotLabelBoxes)
        .some(b => boxesOverlapPx(box, b, 2));
      const topBox = stationLabelBoxFor(p, node.name, 'top');
      const bottomBox = stationLabelBoxFor(p, node.name, 'bottom');
      // A station whose label is already on the map (a dot
      // label drawn before the graph landed) needs no second
      // one — skip it outright rather than flipping below and
      // doubling it (Gatwick Airport, 12 Dec 2026).
      if (hasPermanentLabelNamed(node.name, node.lat, node.lon)) {
        marker.bindTooltip(escHtml(node.name),
          {direction: 'top', interactive: false});
        return;
      }
      // A label that would sit on the hub label (Crawley, 12 Dec
      // 2026: half-hidden under Three Bridges) flips below its
      // marker first; only when both sides collide does it drop
      // to hover-only, so the name is never painted half-hidden
      // and never lost entirely.
      let dir = null;
      if (clear(topBox)) dir = 'top';
      else if (clear(bottomBox)) dir = 'bottom';
      if (dir) {
        placedStationLabelBoxes.push(dir === 'top' ? topBox : bottomBox);
        marker.bindTooltip(escHtml(node.name), {permanent: true, direction: dir,
          className: 'lod-label lod-station-label'
            + (node.isHub ? ' lod-hub-label' : ''), interactive: true});
        if (marker._stationSelect) {
          bindStationLabelClick(marker, marker._stationSelect);
        }
      } else {
        marker.bindTooltip(escHtml(node.name),
          {direction: 'top', interactive: false});
      }
    });
  if (showOthers) {
    const trains = tierGraph.trains;
    const displayPos = trains.map(t => displayPosition(t.route));
    // Spread hub-clustered trains by a radius visible at this
    // zoom (~1/50 of the viewport height), not a fixed 200m.
    const spanLat = viewBounds
      ? viewBounds.getNorth() - viewBounds.getSouth() : 0.1;
    const spread = spreadTrainPositions(displayPos.map(
      (p, i) => ({position: p || {lat: 0, lon: 0},
        bearingDeg: trainBearingDeg(trains[i].route,
          (p && p.progress) || 0)})),
      spreadRadiusDeg(spanLat));
    document.getElementById('trackSpreadNote').style.display =
      spread.spread ? 'block' : 'none';
    const drawOneStationTrain = (i, display) => {
      const t = trains[i];
      const pos = displayPos[i];
      if (!pos || !validLatLon([pos.lat, pos.lon])) return;
      // Snap onto the train's own route line first, then clear
      // the hub label ALONG the line — the old drop straight
      // down landed triangles kilometres off their lines
      // (11612518 4.1km off at Three Bridges, 12 Dec 2026).
      const routePts = routeDrawnPoints(t.route, t.route.country);
      display = routePts
        ? nearestPointOnPolyline(display[0], display[1], routePts)
        : display;
      display = routePts
        ? clearOfHubLabelOnLine(display, routePts)
        : clearOfHubLabel(display);
      display = separateFromPlacedMarkers(display, routePts, true);
      const tipText = mapTrainTooltipText(t, tier);
      const marker = L.marker(display,
        {icon: mapTrainIcon(t.route, pos.progress, false),
         zIndexOffset: 1000})
        .bindTooltip(escHtml(tipText),
          tier >= 3 ? trainLabelTooltipOptions(display, tipText) : {})
        .on('click', guardedMarkerClick(() => trackTrain(t.route.service_id, null,
        hintFromRoute(t.route))))
        .addTo(trackLayerGroup);
      const markerEl = marker.getElement && marker.getElement();
      if (markerEl) {
        markerEl.dataset.serviceId = t.route.service_id;
        if (t.fallback) markerEl.dataset.fallback = 'board-spine';
      }
      trackMapTrainMarkers.push({marker: marker, route: t.route,
        isTracked: false, latLng: [display[0], display[1]],
        spread: [display[0] - pos.lat, display[1] - pos.lon]});
    };
    // Fresh label placement for this render: train labels must
    // not stack on each other (see placedTrainLabelBoxes).
    placedTrainLabelBoxes = [];
    drawSpreadMarkers(spread, () => false, drawOneStationTrain,
      (members, centre) => {
        // A collapsed cluster stands at one station shared by
        // its members: snap its centre onto the first member's
        // line, clearing the hub label along it.
        const firstRoute = trains[members[0]].route;
        const routePts = routeDrawnPoints(firstRoute,
          firstRoute.country);
        centre = routePts
          ? nearestPointOnPolyline(centre[0], centre[1], routePts)
          : centre;
        centre = routePts
          ? clearOfHubLabelOnLine(centre, routePts)
          : clearOfHubLabel(centre);
        const labels = members.map(i => trains[i].label).join(', ');
        const marker = L.marker(centre,
          {icon: clusterMarkerIcon(members.length), zIndexOffset: 1000})
          .bindTooltip(members.length + ' trains here (' + escHtml(labels)
            + ') — click to zoom in',
            {direction: 'top', interactive: false})
          .on('click', guardedMarkerClick(() => zoomInOnCluster(centre)))
          .addTo(trackLayerGroup);
        const markerEl = marker.getElement && marker.getElement();
        if (markerEl) {
          markerEl.dataset.serviceIds = members
            .map(i => trains[i].route.service_id).join(',');
        }
        trackMapTrainMarkers.push({marker: marker,
          route: trains[members[0]].route, isTracked: false,
          spread: [0, 0], latLng: [centre[0], centre[1]],
          clusterCount: members.length});
      });
    // Truthful count: triangles actually drawn, not tier pool.
    // Faded lines for route-less other trains (James, 12 Dec
    // 2026: triangles floating with no line under them): a
    // drawn train gets its route drawn faded — thin light blue
    // at 0.4 opacity, clearly fainter than the tracked
    // dark-blue line and the graph edges, so it reads as
    // background, not as a second selected route — but ONLY
    // when none of its route's consecutive station pairs is
    // already covered by a drawn graph edge. Graph edges are
    // compressed (pruned stops ride in e.via), so per-segment
    // comparison would double-draw the same corridor with
    // slightly different geometry. Geometry is the train's
    // real route (filled stops + corridor expansion,
    // sea-guarded, viewport-clipped), never a straight chord;
    // a train with no derivable route (< 2 drawable points)
    // stays lineless, and a train sharing a drawn route with
    // another train draws nothing extra.
    // Pairs are matched on EITHER code or normalised name:
    // the same station can arrive with a code in one route
    // and bare in another (Roma Ostiense is 'S08420' on a
    // train route and code-less on a rep line), and a
    // code-only comparison would call a drawn route
    // uncovered and double-draw it (roma-live regression,
    // 12 Dec 2026: the Fiumicino chain drawn twice).
    const normKey = v => String(v || '').toLowerCase()
      .replace(/[^a-z0-9]/g, '');
    const pairKeysOf = (x, y) => {
      const keys = new Set();
      const cx = normKey(x.code), cy = normKey(y.code);
      if (cx && cy) {
        keys.add(cx < cy ? cx + '|' + cy : cy + '|' + cx);
      }
      const nx = normKey(x.name), ny = normKey(y.name);
      if (nx && ny) {
        keys.add(nx < ny ? nx + '|' + ny : ny + '|' + nx);
      }
      return keys;
    };
    const coveredPairs = new Set();
    (graph.edges || []).forEach(e => {
      const a = graph.nodeById.get(e.a);
      const b = graph.nodeById.get(e.b);
      if (!a || !b) return;
      const seq = [a].concat(e.via || [], [b]);
      // Every pair inside one edge's span is covered, not only
      // consecutive stops: a fast train calling Horsham→Barnham
      // rides the same drawn line as the stopper calling at
      // every station between (Three Bridges, 12 Dec 2026).
      // Consecutive-only coverage drew a second, faded line
      // for the fast train — a straight chord while the dots
      // had not loaded yet, doubling the Arun Valley line.
      for (let i = 0; i < seq.length; i++) {
        for (let j = i + 1; j < seq.length; j++) {
          pairKeysOf(seq[i], seq[j])
            .forEach(k => coveredPairs.add(k));
        }
      }
    });
    const drawnTrainIdx = new Set();
    (trackMapTrainMarkers || []).forEach(m => {
      if (m.clusterCount || !m.route) return;
      const idx = trains.findIndex(t => t.route === m.route);
      if (idx >= 0) drawnTrainIdx.add(idx);
    });
    drawnTrainIdx.forEach(idx => {
      const route = trains[idx].route;
      const stations = (route.stations || [])
        .filter(s => s && (s.code || s.name));
      if (stations.length < 2) return;
      let hasLine = false;
      for (let i = 1; i < stations.length; i++) {
        const keys = pairKeysOf(stations[i - 1], stations[i]);
        for (const k of keys) {
          if (coveredPairs.has(k)) { hasLine = true; break; }
        }
        if (hasLine) break;
      }
      if (hasLine) return;
      const rawPts = filledStationPoints(route.stations,
        hub.country).filter(validLatLon);
      if (rawPts.length < 2) return;
      const expanded = expandCorridor(rawPts);
      const pts0 = (expanded && expanded.pts) || rawPts;
      // Corridor expansion can repeat the first point (the hub
      // emitted twice at the start of a leg): a zero-length
      // segment in the faded line would duplicate the same
      // zero-length segment a graph edge already carries at
      // the hub (roma-live regression, 12 Dec 2026).
      const pts = [];
      pts0.forEach(p => {
        const last = pts[pts.length - 1];
        if (!last || Math.abs(last[0] - p[0]) > 1e-9
            || Math.abs(last[1] - p[1]) > 1e-9) pts.push(p);
      });
      if (pts.length < 2) return;
      const clipped = [];
      for (let i = 1; i < pts.length; i++) {
        const seg = clipSegment(pts[i - 1], pts[i], 0.05);
        if (!seg) continue;
        if (!clipped.length
            || Math.abs(clipped[clipped.length - 1][0] - seg[0][0]) > 1e-9
            || Math.abs(clipped[clipped.length - 1][1] - seg[0][1]) > 1e-9) {
          clipped.push(seg[0]);
        }
        clipped.push(seg[1]);
      }
      if (clipped.length < 2) return;
      guardRuns(clipped).forEach(run => {
        if (run.length < 2) return;
        L.polyline(run, {color: '#60a5fa', weight: 2,
          opacity: 0.4, interactive: false,
          className: 'other-train-faded-line'})
          .addTo(trackLayerGroup);
      });
      for (let i = 1; i < stations.length; i++) {
        pairKeysOf(stations[i - 1], stations[i])
          .forEach(k => coveredPairs.add(k));
      }
    });
    // Plus network-overlay trains, if the overlay has run:
    // otherwise every refresh tick re-rendering the station
    // lines overwrites the overlay's "Showing X of Y" back to
    // hub-only (live 12 Dec 2026: hint stuck at "8 of 16"
    // even after the overlay fetched 12 trains).
    const netDrawn = (window._networkTrains || []).length;
    const netTotal = window._networkTotal || 0;
    // The counter counts triangles actually drawn in view
    // (see countDrawnTrainMarkers), not trains the code
    // intended to draw. Always visible in station view, even
    // when zooming in has revealed every train.
    setLodHint(countDrawnTrainMarkers() + netDrawn,
      (stationLines.trains || []).length + netTotal, 'trains',
      null, true);
  } else {
    document.getElementById('trackSpreadNote').style.display = 'none';
    clearLodHint();
  }
  if (fresh) trackMap.invalidateSize();
  renderOtherStationDots();
  // A station re-render (chunk landing / refresh tick) must not
  // leave the zoomed-out overlay stale: re-trigger it here
  // (debounced) so the network trains refresh with the board
  // instead of only on pan/zoom.
  if (trackView === 'map') scheduleNetworkOverlay();
}
// ------------------------------------------------------------- line view
// One straight main line with branches forking where other
// services join it: the tracked route in dark blue, same-route
// trains as orange triangles ON the main line one after another,
// partial-share trains on a branch segment that forks from the
// join station (triangle on the main line while on the shared
// stretch, on the branch while diverging), no-share trains not
// drawn (they stay in the nearby list). A branch segment extends
// from its fork in the branch train's direction of travel — the
// main line compresses/shifts to make room rather than the
// branch doubling back over the shared stretch. The diagram
// fits the container width; only a very long route scrolls.
// Same click behaviour as the map: a station circle opens its
// departures and arrivals, a train triangle tracks that train.
// When the diagram is wider than its container (very long or
// branching routes — the layout compresses first, widening and
// scrolling only when fitting is impossible), mark it visibly
// scrollable and bring the focus (tracked train / hub) into
// view. Only on train/station change, never on refresh, so it
// does not fight the user's own scrolling.
function renderLineView(r, others) {
  const inner = document.getElementById('trackLineInner');
  inner.innerHTML = '';
  trackLineTrainDots = [];
  trackLineStationDots = [];
  trackLineStationLabels = [];
  const main = r.stations || [];
  const n = main.length;
  const container = document.getElementById('trackLine');
  const containerW = (container && container.clientWidth) || 600;
  // Diagram zoom scales the whole layout: zoomed in the diagram
  // widens past the container and scrolls (more trains, more
  // labels); zoomed out it compresses with only the most
  // relevant trains/stations. Tier 2 (scale 1) is unchanged.
  const tier = currentLodTier();
  const W = Math.round(containerW);  // geometric zoom is the transform
  // PAD keeps the end station circles (and a spread tracked
  // triangle) fully inside the box; end LABELS are clamped as
  // boxes by planStationLabels, so the whole diagram — labels
  // included — fits the diagram width. Only a very long route
  // (or a zoomed-in diagram) scrolls.
  const PAD = 18;
  const DX = 30;  // fork station -> first branch station, px
  const fetched = classifyFetched(r, tier);
  const branches = fetched.filter(c => c.drawBranch);
  const forkMainIdxs = new Set(branches.flatMap(c =>
    (c.drawRuns || c.runs).map(run => run.fork.mainIdx)));
  const selStationEarly = trackSelected && trackSelected.kind === 'station'
    ? trackSelected : null;
  const mainStationVisible = (s, i) => stationLodVisible(i, n, tier,
    forkMainIdxs.has(i),
    !!(selStationEarly && (s.code === selStationEarly.key
      || s.name === selStationEarly.name)),
    !!s.is_next);

  // ---- horizontal layout: main spacing/offset + branch spacing --
  // A branch segment must extend from its fork in the branch
  // train's direction of travel relative to the main line: a
  // diverging run ('after' the fork) continues that way, an
  // approaching run ('before' the fork) lies on the side it
  // approaches from. It must never be shifted back over the
  // shared stretch to fit (James's 23036 branch doubling back
  // leftwards from Cervignano). Instead the main line compresses
  // and/or shifts, and branch spacing compresses, until every
  // segment fits inside the container; only if that is impossible
  // does the diagram widen and scroll, still unclipped.
  const segmentSide = (c, run) =>
    ((run.dir === 'after') === (c.dirSign > 0)) ? 'right' : 'left';
  const branchNeeds = bs => branches.flatMap(c => (c.drawRuns || c.runs).map(run => ({
    forkIdx: run.fork.mainIdx, side: segmentSide(c, run),
    need: DX + Math.max(0, run.to - run.from) * bs})));
  const spacing0 = n > 1
    ? Math.max(28, Math.min(110,
        (W - 2 * PAD) / (n - 1))) : 0;
  const tryLayout = (s, bs) => {
    let lo = PAD;
    let hi = W - PAD - Math.max(0, n - 1) * s;
    if (hi < lo) return null;
    for (const nd of branchNeeds(bs)) {
      if (nd.side === 'right') {
        hi = Math.min(hi, W - PAD - nd.need - nd.forkIdx * s);
      } else {
        lo = Math.max(lo, PAD + nd.need - nd.forkIdx * s);
      }
      if (hi < lo) return null;
    }
    return {spacing: s, branchSpacing: bs,
            mainLeft: Math.max(lo, Math.min(PAD, hi)), width: W};
  };
  let layout = null;
  if (!branches.length || n <= 1) {
    layout = tryLayout(spacing0, 56)
      || {spacing: spacing0, branchSpacing: 56, mainLeft: PAD,
          width: Math.max(W, PAD + Math.max(0, n - 1) * spacing0 + PAD)};
  } else {
    // Search main/branch spacings for the most readable fit:
    // maximise the tighter of the two spacings, then the main
    // spacing. (1824 Villa Opicina -> Udine with 23036 forking
    // near the right end settles around 54px/54px on a phone,
    // the branch continuing right past Udine's x to the edge.)
    let bestScore = null;
    const sCandidates = [spacing0];
    for (let s = Math.floor(spacing0); s >= 28; s--) sCandidates.push(s);
    for (const s of sCandidates) {
      for (let bs = 72;
           bs >= 24; bs -= 2) {
        const cand = tryLayout(s, bs);
        if (!cand) continue;
        const score = [Math.min(s, bs), s, bs];
        if (!bestScore || score[0] > bestScore[0]
            || (score[0] === bestScore[0] && score[1] > bestScore[1])
            || (score[0] === bestScore[0] && score[1] === bestScore[1]
                && score[2] > bestScore[2])) {
          bestScore = score;
          layout = cand;
        }
      }
    }
  }
  let spacing, branchSpacing, mainLeft, width;
  if (layout) {
    spacing = layout.spacing;
    branchSpacing = layout.branchSpacing;
    mainLeft = layout.mainLeft;
    width = layout.width;
  } else {
    // Cannot fit the container even compressed: widen the
    // diagram (it scrolls) so segments still extend in the
    // direction of travel and nothing clips.
    spacing = n > 1 ? 28 : 0;
    branchSpacing = 24;
    mainLeft = PAD;
    let leftmost = mainLeft;
    let rightmost = mainLeft + Math.max(0, n - 1) * spacing;
    branchNeeds(branchSpacing).forEach(nd => {
      const forkX = mainLeft + nd.forkIdx * spacing;
      if (nd.side === 'left') leftmost = Math.min(leftmost, forkX - nd.need);
      else rightmost = Math.max(rightmost, forkX + nd.need);
    });
    if (leftmost < PAD) {
      mainLeft += PAD - leftmost;
      rightmost += PAD - leftmost;
    }
    width = Math.max(W, rightmost + PAD);
  }
  const mainX = i => mainLeft + i * spacing;
  const mainRight = mainX(Math.max(0, n - 1));

  // Branch segment geometry (x only for now; y follows once the
  // label extents are known). Station x positions are in the
  // branch train's travel order and monotonic in its direction
  // of travel: a diverging run's stations continue away from the
  // fork that way; an approaching run's stations step towards
  // the fork from the approach side. The layout search above
  // has already made room, so nothing is shifted back.
  branches.forEach(c => {
    c.segments = (c.drawRuns || c.runs).map(run => {
      const forkX = mainX(run.fork.mainIdx);
      const k = run.to - run.from + 1;
      // Short fork stub only (James 13:09: full branch segments
      // with floating labels were "still a mess"): the whole
      // diverging stretch compresses into <=90px from the fork,
      // endpoint labelled at the stub end, branch train rides
      // the stub. No full-width branch lanes.
      const maxOff = DX + Math.max(0, k - 1) * branchSpacing;
      const stubScale = Math.min(1, 90 / Math.max(1, maxOff));
      const xs = [];
      for (let j = 0; j < k; j++) {
        xs.push(run.dir === 'after'
          ? forkX + c.dirSign * (DX + j * branchSpacing) * stubScale
          : forkX - c.dirSign * (DX + (k - 1 - j) * branchSpacing)
              * stubScale);
      }
      return {run: run, xs: xs, forkX: forkX,
              spacing: branchSpacing * stubScale, y: 0};
    });
  });

  // Branch side/lane assignment to AVOID CROSSINGS (James,
  // 3876 line view: "I don't like the lines crossing over each
  // other"). Connectors are elbows (vertical from the join
  // station to the branch lane, then horizontal into the
  // segment), never long diagonals. Branches are placed in
  // join-position order; each takes the side/lane with zero
  // crossings if one exists: a vertical connector must not
  // cross another branch's segment on the same side, segments
  // on one lane must not overlap, and a segment must not cross
  // an earlier branch's connector. Only when every side/lane
  // crosses something is the least-crossing option taken.
  const branchXRange = c => {
    const xs = c.segments.flatMap(seg => seg.xs.concat([seg.forkX]));
    return [Math.min(...xs), Math.max(...xs)];
  };
  const placedBranches = [];
  branches.slice()
    .sort((a, b) => (a.runs[0].fork.mainIdx - b.runs[0].fork.mainIdx)
      || (a.dirSign - b.dirSign))
    .forEach(c => {
      const [x0, x1] = branchXRange(c);
      const forkXs = c.segments.map(seg => seg.forkX);
      let best = null;
      ['above', 'below'].forEach(side => {
        const sameSide = placedBranches.filter(p => p.side === side);
        const maxRow = sameSide.reduce((m, p) => Math.max(m, p.row), -1);
        for (let row = 0; row <= maxRow + 1; row++) {
          let crossings = 0;
          sameSide.forEach(p => {
            const [px0, px1] = branchXRange(p);
            if (p.row === row && x0 < px1 - 2 && px0 < x1 - 2) {
              crossings += 2;  // segments overlap on one lane
            }
            if (p.row < row && forkXs.some(fx => fx > px0 + 2 && fx < px1 - 2)) {
              crossings++;  // our vertical crosses their segment
            }
            if (row < p.row && p.segments.some(seg =>
                seg.forkX > x0 + 2 && seg.forkX < x1 - 2)) {
              crossings++;  // their vertical crosses our segment
            }
          });
          const score = [crossings, row,
            sameSide.length];
          if (!best || score[0] < best.score[0]
              || (score[0] === best.score[0] && score[1] < best.score[1])
              || (score[0] === best.score[0] && score[1] === best.score[1]
                && score[2] < best.score[2])) {
            best = {side: side, row: row, score: score};
          }
        }
      });
      c.side = best.side;
      c.row = best.row;
      c.crossings = best.score[0];
      placedBranches.push(c);
    });

  // ---- label plans (explicit boxes; see planStationLabels) ----
  const mainPlan = showStations
    ? planStationLabels(main.map((s, i) => ({
        station: s, x: mainX(i), endpoint: i === 0 || i === n - 1}))
        .filter((item, i) => mainStationVisible(main[i], i)),
        {spacing: spacing || 56, diagramWidth: width})
    : {labels: [], aboveH: 0, belowH: 0};
  branches.forEach(c => {
    c.segments.forEach(seg => {
      // Stub branches carry NO intermediate station labels
      // (Codroipo/Pordenone floating far from nodes, 3886):
      // only the endpoint, adjacent to the stub end. The
      // branch route label below names the destination too.
      seg.plan = showStations
        ? planStationLabels(seg.xs.map((x, j) => {
            const idx = seg.run.from + j;
            return {station: c.route.stations[idx], x: x, idx: idx,
              endpoint: idx === 0
                || idx === (c.route.stations || []).length - 1};
          }).filter(item => item.endpoint),
          {spacing: Math.max(56, seg.spacing), diagramWidth: width,
               outward: c.side})
        : {labels: [], aboveH: 0, belowH: 0};
    });
    // Branch route label ("9708 → Milano Centrale") sits in its
    // own band OUTSIDE the branch station labels, so it cannot
    // collide with them or with train-number labels.
    c.labelText = c.label + ' → ' + c.route.destination;
    c.labelWidth = Math.max(56, Math.min(190, width - 4,
      Math.ceil(c.labelText.length * 6.7) + 10));
    c.labelHeight = labelBoxHeight(c.labelText, c.labelWidth, true);
    c.stationExtent = Math.max(0, ...c.segments.map(seg =>
      c.side === 'above' ? seg.plan.aboveH : seg.plan.belowH));
    c.extent = c.stationExtent + 6 + c.labelHeight;
  });
  // Branch segment offsets from the main line: the first branch
  // on a side sits beyond the main station labels; further
  // branches stack beyond the previous branch's labels.
  // Branch segment offsets from the main line: lane (row) 0
  // sits beyond the main station labels; further lanes stack
  // beyond the previous lane's labels. Branches sharing a lane
  // (non-overlapping x ranges, by assignment) share its offset.
  const branchTotal = {above: 0, below: 0};
  ['above', 'below'].forEach(side => {
    const sideBranches = branches.filter(c => c.side === side);
    const rows = [...new Set(sideBranches.map(c => c.row))]
      .sort((a, b) => a - b);
    // Short stub lanes: fixed modest offsets, capped so the
    // connector vertical is a stub, never a full-height line
    // (Roma->Pisa screenshot: pale verticals spanning the
    // whole diagram). Rows beyond the cap share the outer
    // lane; their stubs are short and x-separated.
    rows.forEach(row => {
      const inRow = sideBranches.filter(c => c.row === row);
      const offset = 54 + Math.min(row, 2) * 24;
      inRow.forEach(c => { c.offset = offset; });
      const extent = Math.max(...inRow.map(c => c.extent));
      branchTotal[side] = Math.max(branchTotal[side],
        offset + Math.min(extent, 40));
    });
  });
  // Main label in its own band at the very top, wrapped/clamped
  // to the diagram width like every other label.
  const mainLabelText = r.origin + ' → ' + r.destination;
  const mainLabelWidth = Math.max(56, Math.min(width - 4,
    Math.ceil(mainLabelText.length * 6.7) + 10));
  const mainLabelHeight = labelBoxHeight(mainLabelText, mainLabelWidth, true);
  const aboveExtent = mainLabelHeight + 10
    + Math.max(mainPlan.aboveH, branchTotal.above) + 6;
  const belowExtent = Math.max(mainPlan.belowH,
    branchTotal.below) + 10;
  // Centre the main route vertically: pad the shallower side
  // so mainY sits at mid-height instead of near the top with
  // a huge empty area below (Roma->Pisa screenshot).
  const mainY = aboveExtent
    + Math.max(0, (belowExtent - aboveExtent) / 2);
  const height = mainY + belowExtent
    + Math.max(0, (aboveExtent - belowExtent) / 2);
  branches.forEach(c => {
    c.y = mainY + (c.side === 'above' ? -c.offset : c.offset);
    c.segments.forEach(seg => { seg.y = c.y; });
  });
  inner.style.width = width + 'px';
  inner.style.height = height + 'px';

  const addEl = (cls, styles, text) => {
    const el = document.createElement('div');
    el.className = cls;
    Object.assign(el.style, styles);
    if (text != null) el.textContent = text;
    inner.appendChild(el);
    return el;
  };
  const selStation = selStationEarly;

  // The box scales with --lzc like every other label (see
  // drawPlannedLabel): the font is counter-scaled (11px*--lzc),
  // so a fixed-px box let the text wrap at zoom-out and spill
  // down onto the origin station label ("Bedford" / "Bedford
  // 20:46" / "Brighton" garbled at one spot, Bedford->Brighton
  // line view zoomed out twice, 12 Dec 2026). A scaled box
  // keeps the text on the one line the planner allowed for.
  const mainLab = addEl('line-row-label main-line-label', {
    left: '2px', top: '4px',
    width: 'calc(' + mainLabelWidth + 'px*var(--lzc,1))',
    height: 'calc(' + mainLabelHeight + 'px*var(--lzc,1))',
    color: '#0b2a6b',
    whiteSpace: 'normal', overflowWrap: 'break-word'}, mainLabelText);
  mainLab.dataset.labelKind = 'main-route';
  const mainLabelLzc = lineZoomLzc();
  const mainLabelBox = {l: 2, r: 2 + mainLabelWidth * mainLabelLzc,
    t: 4, b: 4 + mainLabelHeight * mainLabelLzc};
  const fixedLabelBoxes = [mainLabelBox];
  // Branch route-label boxes are fixed before any branch station
  // label is drawn, so station labels can avoid them (and the
  // main-line labels) instead of stacking unreadably.
  branches.forEach(c => {
    const labelAnchorX = c.dirSign > 0
      ? Math.max(...c.segments.flatMap(seg => seg.xs),
                 ...c.segments.map(seg => seg.forkX))
      : Math.min(...c.segments.flatMap(seg => seg.xs),
                 ...c.segments.map(seg => seg.forkX));
    c.labelAnchorX = labelAnchorX;
    let labLeft = c.dirSign > 0
      ? labelAnchorX - c.labelWidth : labelAnchorX;
    c.labLeft = Math.max(2, Math.min(labLeft,
      Math.max(2, width - c.labelWidth - 2)));
    c.labTop = c.side === 'above'
      ? c.y - c.labelHeight - 4
      : c.y + 4;
    fixedLabelBoxes.push({l: c.labLeft, r: c.labLeft + c.labelWidth,
      t: c.labTop, b: c.labTop + c.labelHeight});
  });
  const labelBoxesOverlap = (a, b) => a.l < b.r + 1 && b.l < a.r + 1
    && a.t < b.b + 1 && b.t < a.b + 1;
  // At zoom-out the counter-scaled label boxes are wider than
  // the planner's spacing, so neighbouring labels in a row
  // would overlap: keep the highest-priority ones (endpoints,
  // then the next stop, then calling order) and drop the rest
  // instead of drawing them on top of each other (Bedford->
  // Brighton line view zoomed out, 12 Dec 2026: "Blackfriars"
  // and "Hampstead" wrapped/cut). Dropped names stay in the
  // dot titles and the Stops table.
  const lzcLabels = lineZoomLzc();
  const nextStopIdx = (() => {
    try {
      const st = stopStates(r, replayClockMs());
      return st.findIndex(s => s && s.isNext);
    } catch (e) { return -1; }
  })();
  const keptMainLabels = [];
  if (showStations) {
    const byPriority = mainPlan.labels.slice().sort((a, b) => {
      const pri = l => {
        const i = main.indexOf(l.station);
        if (i === 0 || i === main.length - 1) return 0;
        if (i === nextStopIdx) return 1;
        return 2;
      };
      return pri(a) - pri(b)
        || main.indexOf(a.station) - main.indexOf(b.station);
    });
    // The main route label is seeded too: the keep check used
    // to test station labels only against each other, so the
    // origin label ("Bedford 20:46") could be kept on top of
    // the route label ("Bedford → Brighton") at the origin end
    // (line view zoomed out, 12 Dec 2026). A station label
    // that would overlap the route label is dropped instead —
    // its name stays in the dot title and the Stops table, and
    // the origin name is already in the route label itself.
    const keptBoxes = [mainLabelBox];
    byPriority.forEach(plan => {
      const box = scaledPlannedLabelBox(plan, mainY, lzcLabels);
      if (keptBoxes.some(b => labelBoxesOverlap(box, b))) return;
      keptBoxes.push(box);
      keptMainLabels.push(plan);
    });
  }
  const occupiedLabelBoxes = fixedLabelBoxes.slice();
  if (showStations) {
    keptMainLabels.forEach(plan => occupiedLabelBoxes.push(
      scaledPlannedLabelBox(plan, mainY, lzcLabels)));
  }

  // Branch connectors, segments, station circles and labels
  // first (under the main line's markers).
  branches.forEach(c => {
    c.segments.forEach(seg => {
      const run = seg.run;
      const endX = run.dir === 'after' ? seg.xs[0] : seg.xs[seg.xs.length - 1];
      // Elbow connector, never a long diagonal: vertical from
      // the join station to the branch lane, then horizontal
      // into the segment. It crosses the main line only at the
      // join station itself.
      const conn = addEl('branch-connector branch-connector-vertical', {
        left: (seg.forkX - 1) + 'px',
        top: Math.min(mainY, seg.y) + 'px', width: 'calc(3px*var(--lzc,1))',
        height: Math.abs(seg.y - mainY) + 'px', background: c.color});
      conn.dataset.serviceId = c.route.service_id;
      conn.dataset.forkX = String(seg.forkX);
      conn.dataset.endX = String(endX);
      conn.dataset.y1 = String(mainY);
      conn.dataset.y2 = String(seg.y);
      const elbow = addEl('branch-connector branch-connector-horizontal', {
        left: Math.min(seg.forkX, endX) + 'px', top: (seg.y - 1) + 'px',
        width: Math.abs(endX - seg.forkX) + 'px', height: 'calc(3px*var(--lzc,1))',
        background: c.color});
      elbow.dataset.serviceId = c.route.service_id;
      elbow.dataset.forkX = String(seg.forkX);
      elbow.dataset.endX = String(endX);
      elbow.dataset.y = String(seg.y);
      const segEl = addEl('branch-line', {
        left: Math.min(...seg.xs) + 'px', top: (seg.y - 1) + 'px',
        width: Math.abs(seg.xs[seg.xs.length - 1] - seg.xs[0]) + 'px',
        background: c.color});
      segEl.dataset.serviceId = c.route.service_id;
      segEl.dataset.y = String(seg.y);
      segEl.dataset.forkX = String(seg.forkX);
      segEl.dataset.direction = c.dirSign < 0 ? 'left' : 'right';
      if (showStations) {
        // Stub: endpoint dot only, no intermediate station pile.
        for (let j = 0; j < seg.xs.length; j++) {
          const idx = run.from + j;
          const isEndpoint = idx === 0
            || idx === (c.route.stations || []).length - 1;
          if (!isEndpoint) continue;
          const s = c.route.stations[run.from + j];
          const x = seg.xs[j];
          const isSel = selStation && (s.code === selStation.key || s.name === selStation.name);
          const dot = addEl('line-dot ' + stationMarkerClass(s, !!isSel, false),
            {left: x + 'px', top: seg.y + 'px'});
          dot.title = s.name + ' — scheduled ' + s.scheduled
            + ', expected ' + expectedTime(s);
          dot.dataset.marker = 'station';
          dot.dataset.name = s.name;
          dot.dataset.routeServiceId = c.route.service_id;
          addDotClick(dot, () => showStationDetails(c.route.country, s));
          trackLineStationDots.push({el: dot,
            expectedTs: s.expected_ts != null ? s.expected_ts : s.scheduled_ts,
            isSel: !!isSel, isHub: false, passedShown: !!s.passed});
        }
        // Draw highest-priority labels first (near the branch
        // train, then near the join); suppress any that would
        // collide with a main/route/already-drawn label.
        const joinIdx = run.dir === 'after' ? run.from : run.to;
        seg.plan.labels.slice().sort((a, b) => {
          const pri = p => Math.min(
            c.trainIdx != null ? Math.abs(p.idx - c.trainIdx) : 99,
            Math.abs(p.idx - joinIdx));
          return pri(a) - pri(b);
        }).forEach(plan => {
          const box = scaledPlannedLabelBox(plan, seg.y, lzcLabels);
          if (occupiedLabelBoxes.some(b => labelBoxesOverlap(box, b))) {
            return;
          }
          occupiedLabelBoxes.push(box);
          trackLineStationLabels.push({el: drawPlannedLabel(inner,
            plan, seg.y, 'line-label',
            {name: plan.station.name, labelKind: 'branch-station'})});
        });
      }
    });
    // Branch route label at the far (destination) end; its box
    // was fixed above (c.labLeft/c.labTop) so branch station
    // labels and train-number labels avoid it.
    const lab = addEl('branch-label', {
      left: c.labLeft + 'px', top: c.labTop + 'px',
      width: c.labelWidth + 'px', height: c.labelHeight + 'px',
      color: c.color}, c.labelText);
    lab.dataset.serviceId = c.route.service_id;
    lab.dataset.labelKind = 'branch-route';
    lab.dataset.anchorX = String(c.labelAnchorX);
    trackLineStationLabels.push({el: lab});
  });

  // The main line itself.
  const lineEl = addEl('track-line main-line', {
    left: mainLeft + 'px', width: Math.max(0, mainRight - mainLeft) + 'px',
    top: (mainY - 2) + 'px', height: 'calc(5px*var(--lzc,1))', background: '#0b2a6b', right: 'auto'});
  lineEl.dataset.y = String(mainY);

  // Main station circles: ALWAYS all of them, every tier and
  // whatever the Other-stations toggle says — they are the
  // tracked route (same rule as the map; small at low tiers).
  // Their LABELS (mainPlan) stay LOD/toggle-filtered.
  // Small (17px) numbered markers at and below the default tier:
  // on a dense route (Bedford->Brighton, 12 Dec 2026) the
  // 21px numbers spread along the central-London cluster sit
  // on Paddington's and Liverpool Street's dots and block
  // their labels on every side; 17px markers leave a clear
  // side for both. Full size returns when zoomed further in.
  const ownStopSmall = tier < LOD_DEFAULT_TIER;
  const mainStates = stopStates(r, replayClockMs());
  main.forEach((s, i) => {
    const x = mainX(i);
    const isSel = selStation && (s.code === selStation.key || s.name === selStation.name);
    const isJoin = forkMainIdxs.has(i);
    const dot = addEl('line-dot ' + stationMarkerClass(
      {...s, passed: mainStates[i].passed}, !!isSel, false)
      + (ownStopSmall ? ' line-station-small' : '')
      + ' station-numbered'
      + (mainStates[i].isNext ? ' line-station-next' : ''),
      // Numbered dots sit above the train triangles (tracked
      // is zIndex 5), as on the map — a triangle must never
      // cover a stop number.
      {left: x + 'px', top: mainY + 'px', zIndex: '6'},
      String(i + 1));
    dot.title = s.name + ' — scheduled ' + s.scheduled
      + ', expected ' + expectedTime(s)
      + (isJoin ? ' (branch joins here)' : '');
    dot.dataset.marker = 'station';
    dot.dataset.name = s.name;
    dot.dataset.stopNumber = String(i + 1);
    addDotClick(dot, () => showStationDetails(r.country, s));
    trackLineStationDots.push({el: dot,
      expectedTs: s.expected_ts != null ? s.expected_ts : s.scheduled_ts,
      isSel: !!isSel, isHub: false, small: ownStopSmall,
      passedShown: mainStates[i].passed,
      stopNumber: i + 1, numbered: true,
      nextShown: mainStates[i].isNext});
  });
  if (showStations) {
    keptMainLabels.forEach(plan => {
      trackLineStationLabels.push({el: drawPlannedLabel(inner,
        plan, mainY, 'line-label',
        {name: plan.station.name, labelKind: 'main-station'})});
    });
  }

  // Train triangles. Each train gets a placer: clock -> {x, y,
  // labelDy, labelDx} via anchors (shared stations on the main
  // line, branch stations on their segment), so replay ticks
  // and refreshes move triangles along the same geometry they
  // were drawn with, pointing in their direction of travel
  // throughout. Markers are clamped inside the diagram so a
  // spread group at the origin can never clip the tracked one.
  const anchorsFor = c => {
    const anchors = c.cls.shared.map(x =>
      ({at: x.otherIdx, x: mainX(x.mainIdx), y: mainY}));
    (c.segments || []).forEach(seg => {
      seg.xs.forEach((x, j) => anchors.push(
        {at: seg.run.from + j, x: x, y: seg.y}));
      // Elbow corner: the triangle travels vertical-then-
      // horizontal along the connector, matching the drawn line.
      const cornerAt = seg.run.dir === 'after'
        ? (seg.run.fork.otherIdx + seg.run.from) / 2
        : (seg.run.to + seg.run.fork.otherIdx) / 2;
      anchors.push({at: cornerAt, x: seg.forkX, y: seg.y});
    });
    return anchors.sort((a, b) => a.at - b.at);
  };
  const trains = [{route: r, label: r.uid || trackLabel(r.country, r.service_id),
    isTracked: true, kind: 'tracked', dirSign: 1,
    anchors: main.map((s, i) => ({at: i, x: mainX(i), y: mainY}))}];
  fetched.filter(c => c.drawDot).forEach(c => trains.push({
    route: c.route, label: c.label, isTracked: false, kind: c.cls.kind,
    dirSign: c.dirSign, anchors: anchorsFor(c)}));
  trains.forEach(t => {
    t.labelWidth = Math.max(52, Math.min(110,
      Math.ceil(String(t.label).length * 6.7) + 12));
    t.place = clockMs => {
      const idx = posIndexAt(t.route, clockMs);
      if (idx == null) return null;
      const p = interpAnchors(t.anchors, idx);
      if (!p) return null;
      // Train-number labels sit in the inner band next to the
      // line (station labels start 24px away): above the marker
      // on the main line / a branch below, below it on a branch
      // above — always on the side away from that line's
      // station labels. Offsets are counter-scaled like the
      // label itself (15px*--lzc tall over a 16px*--lzc dot):
      // an unscaled -18 at zoom-out leaves the label sitting
      // on the dot (Bedford->Brighton, 12 Dec 2026).
      const lzc = lineZoomLzc();
      const x = Math.max(13, Math.min(p.x + (t.spreadDx || 0), width - 13));
      // Dot-clear: a triangle sitting on a numbered stop hides
      // the stop's circle (Bedford->Brighton line view zoomed
      // out twice, 12 Dec 2026: orange triangles on dots 2, 6,
      // 8, 9, 10, 12, 13/14, 16, 17 and the blue tracked one on
      // dot 19). The dots already paint above the triangles
      // (z-index 6 over 5/4/3), so the numbers stay legible —
      // but the triangle's shape swallows the circle. Shift the
      // triangle perpendicular to the line, below it (away from
      // the main line for a branch above), just far enough that
      // its top clears the dot's bottom. The shift is computed
      // on every call, so it tracks the train as it moves and
      // clears again once it leaves the dot. The label stays in
      // its normal band: labelDy is computed from the unshifted
      // anchor and reduced by the shift, so p.y + labelDy
      // still lands there.
      const triHalf = (t.isTracked ? 10 : 7.5) * lzc;
      const dotR = 8 * lzc + 1;
      let dotClearDy = 0;
      let dotClearDx = 0;
      for (const d of trackLineStationDots) {
        if (!d || !d.el) continue;
        const dx = parseFloat(d.el.style.left) || 0;
        const dy = parseFloat(d.el.style.top) || 0;
        if (Math.abs(x - dx) < triHalf + dotR + 1
            && Math.abs(p.y - dy) < triHalf + dotR + 1) {
          const dir = p.y < mainY - 4 ? -1 : 1;
          const shift = dir * (dotR + triHalf + 2);
          // The shift clears the dot but can push the triangle
          // onto a station label (line view, 13 Dec 2026: the
          // tracked triangle below stop 17 sat on the start of
          // the "London St Pancras (Intl)" label — the shifted
          // triangle reaches 28*lzc+3 from the line while
          // station labels start 24*lzc away). Keep it clear
          // of the label boxes: first a small sideways nudge
          // along the line to the nearest fully clear slot
          // (bounded, so the train is never misplaced far,
          // and clear of neighbouring dots too), then the
          // other perpendicular direction if that is fully
          // clear — never across the main line for a branch
          // train. If nothing clears, keep the dot clear:
          // the stop number matters more than the label text,
          // and what is left is at most a <=2px graze of the
          // label's edge (the arrow's empty corner), not a
          // cover.
          const triBox = (ddx, ddy) => ({l: x + ddx - triHalf,
            r: x + ddx + triHalf,
            t: p.y + ddy - triHalf, b: p.y + ddy + triHalf});
          const overlaps = (a, b) => a.l < b.r && b.l < a.r
            && a.t < b.b && b.t < a.b;
          const hitsLabel = (ddx, ddy) => occupiedLabelBoxes
            .some(b => overlaps(triBox(ddx, ddy), b));
          const dotBoxes = trackLineStationDots
            .filter(dd => dd && dd.el).map(dd => {
              const ddx = parseFloat(dd.el.style.left) || 0;
              const ddy = parseFloat(dd.el.style.top) || 0;
              return {l: ddx - dotR, r: ddx + dotR,
                t: ddy - dotR, b: ddy + dotR};
            });
          const hitsDot = (ddx, ddy) => dotBoxes
            .some(b => overlaps(triBox(ddx, ddy), b));
          dotClearDy = shift;
          if (hitsLabel(0, shift)) {
            // The sideways nudge must never carry the triangle
            // past the midpoint to a neighbouring stop: at 28px
            // stop spacing the old 40px cap is 1.4 stops, and a
            // reader takes the triangle for the wrong stop. Cap
            // it at half the gap to the nearest stop on the
            // same line (11615337, 13 Dec 2026); if no slot
            // clears inside the cap, the flip below — or the
            // tick hiding the covered label — takes over
            // instead, and the triangle stays on its own stop.
            let nudgeCap = 40;
            for (const dd of trackLineStationDots) {
              if (!dd || !dd.el) continue;
              const ddx = parseFloat(dd.el.style.left) || 0;
              const ddy = parseFloat(dd.el.style.top) || 0;
              if (Math.abs(ddy - p.y) > 4) continue;
              const gap = Math.abs(ddx - x);
              if (gap > 0) {
                nudgeCap = Math.min(nudgeCap, Math.floor(gap / 2));
              }
            }
            let nudged = null;
            for (let nd = 2; nd <= nudgeCap; nd += 2) {
              if (x - nd >= 13 && !hitsLabel(-nd, shift)
                  && !hitsDot(-nd, shift)) {
                nudged = -nd; break;
              }
              if (x + nd <= width - 13 && !hitsLabel(nd, shift)
                  && !hitsDot(nd, shift)) {
                nudged = nd; break;
              }
            }
            if (nudged != null) {
              dotClearDx = nudged;
            } else {
              const flippedY = p.y - shift;
              const sameSide = Math.abs(p.y - mainY) <= 4
                || (flippedY - mainY) * (p.y - mainY) > 0;
              if (sameSide && !hitsLabel(0, -shift)) {
                dotClearDy = -shift;
              }
            }
          }
          break;
        }
      }
      let labelDy;
      if (t.labelDyOverride != null) {
        labelDy = t.labelDyOverride;
      } else {
        labelDy = (p.y < mainY - 4 ? 8 * lzc + 2 : -(23 * lzc + 2))
          - dotClearDy;
      }
      return {x: x + dotClearDx, y: p.y + dotClearDy, labelDy: labelDy,
              labelDx: t.labelDxOverride || 0,
              angleDeg: p.angleDeg, dotClearDy: dotClearDy};
    };
  });
  // Trains at (nearly) the same place — a same-route train
  // coincident with the tracked one (3437 under 3876/17364 at
  // Gorizia), not-yet-departed trains at a terminus — spread
  // horizontally into slots so each stays visible and clickable
  // without leaving the line. Clustering is by proximity
  // (triangles are 18-24px wide, so anything within 24px on
  // the same line overlaps), not rounded buckets, which let
  // near-coincident trains hide under each other. The whole
  // group shifts to stay inside the diagram instead of pushing
  // an end triangle off the edge; the tracked triangle keeps
  // the top z-order.
  const renderClock = othersClockMs();
  trains.forEach(t => {
    const clock = t.isTracked ? replayClockMs() : renderClock;
    t.initial = t.place(clock);
    t.notDeparted = trainNotDeparted(t.route, clock);
  });
  const placedIdx = trains.map((t, i) => i)
    .filter(i => trains[i].initial)
    .sort((a, b) => (trains[a].initial.y - trains[b].initial.y)
      || (trains[a].initial.x - trains[b].initial.x));
  const groups = [];
  placedIdx.forEach(i => {
    const p = trains[i].initial;
    const g = groups[groups.length - 1];
    // Absolute x distance: the list is sorted by (y, x), so a
    // dot-cleared triangle (different y, so sorted after the
    // on-line ones) with a much SMALLER x used to pass the old
    // signed `p.x - last.x < 24` check and join a group of
    // trains over 100px away — the spread then dragged it
    // stops ahead of its true position (11615337 below Purley
    // while at St Pancras, 13 Dec 2026: +89px at fit, +124px
    // zoomed out twice). Only genuinely proximate triangles
    // share a spread group.
    if (g && Math.abs(p.y - trains[g[g.length - 1]].initial.y) <= 4
        && Math.abs(p.x - trains[g[g.length - 1]].initial.x) < 24) {
      g.push(i);
    } else {
      groups.push([i]);
    }
  });
  let spread = false;
  groups.forEach(idx => {
    if (idx.length < 2) return;
    spread = true;
    const centroid = idx.reduce((sum, i) => sum + trains[i].initial.x, 0)
      / idx.length;
    const slotStep = Math.min(26, 48 / Math.max(1, idx.length - 1));
    let targets = idx.map((trainIdx, k) =>
      centroid + (k - (idx.length - 1) / 2) * slotStep);
    let shift = 0;
    if (Math.min(...targets) < 13) shift = 13 - Math.min(...targets);
    if (Math.max(...targets) + shift > width - 13) {
      shift = width - 13 - Math.max(...targets);
    }
    idx.forEach((trainIdx, k) => {
      trains[trainIdx].spreadDx =
        targets[k] + shift - trains[trainIdx].initial.x;
    });
  });
  document.getElementById('trackSpreadNote').style.display = spread ? 'block' : 'none';
  // Train-number labels must not overlap each other or the
  // fixed route labels: try the preferred side, then (on the
  // main line) the other side, then sideways offsets. Station
  // labels need no check — they are in a different band.
  const boxesOverlap = (a, b) => a.l < b.r + 1 && b.l < a.r + 1
    && a.t < b.b + 1 && b.t < a.b + 1;
  // Train labels must clear the numbered station dots as well
  // as each other and the route labels — a label sitting on a
  // stop number hides it (Bedford->Brighton line view zoomed
  // out, 12 Dec 2026). Dot boxes use the counter-scaled size
  // (16px*--lzc), as do the label boxes below.
  const lzcTrain = lineZoomLzc();
  const placedBoxes = fixedLabelBoxes.slice();
  trackLineStationDots.forEach(d => {
    if (!d || !d.el) return;
    const x = parseFloat(d.el.style.left) || 0;
    const y = parseFloat(d.el.style.top) || 0;
    const r = 8 * lzcTrain + 1;
    placedBoxes.push({l: x - r, r: x + r, t: y - r, b: y + r});
  });
  const labelPlacements = trains.filter(t => t.initial)
    .map(t => ({t: t, p: t.place(t.isTracked ? replayClockMs() : renderClock)}));
  // A dot-cleared triangle sits off the line, in the label
  // bands: keep train-number labels off it (13 Dec 2026 — the
  // flip in place() puts the triangle where its own label
  // would otherwise sit, so the label must move to the free
  // side). Only dot-cleared triangles: an on-line triangle's
  // box touches its own label's box by construction, and the
  // label belongs above it.
  labelPlacements.forEach(({t, p}) => {
    if (!p || !p.dotClearDy) return;
    const half = (t.isTracked ? 10 : 7.5) * lzcTrain;
    placedBoxes.push({l: p.x - half, r: p.x + half,
      t: p.y - half, b: p.y + half});
  });
  labelPlacements
    .sort((a, b) => a.p.x - b.p.x)
    .forEach(({t, p}) => {
      const onBranch = Math.abs(p.y - mainY) > 4;
      const dyOptions = onBranch ? [p.labelDy]
        : [p.labelDy, p.labelDy < 0 ? 8 * lzcTrain + 2 : -(23 * lzcTrain + 2)];
      // Sideways search wide enough for long labels (demo ids):
      // step outward until a clear slot is found.
      // Labels stay near their triangle: a wide sideways search
      // left "3886" floating at Trieste with its (spread,
      // faded) triangle slots away and effectively invisible.
      const dxOptions = [0];
      for (let d = 14 * lzcTrain; d <= 56 * lzcTrain; d += 14 * lzcTrain) {
        dxOptions.push(-d, d);
      }
      const labW = t.labelWidth * lzcTrain, labH = 15 * lzcTrain;
      let chosen = null;
      for (const dy of dyOptions) {
        for (const dx of dxOptions) {
          const left = clampLabelLeft(p.x + dx, labW, width);
          const box = {l: left, r: left + labW,
            t: p.y + dy, b: p.y + dy + labH};
          if (!placedBoxes.some(b => boxesOverlap(box, b))) {
            chosen = {dy: dy, dx: left + labW / 2 - p.x, box: box};
            break;
          }
        }
        if (chosen) break;
      }
      if (!chosen) {
        const left = clampLabelLeft(p.x, labW, width);
        chosen = {dy: p.labelDy, dx: left + labW / 2 - p.x,
          box: {l: left, r: left + labW,
            t: p.y + p.labelDy, b: p.y + p.labelDy + labH}};
      }
      t.labelDyOverride = chosen.dy;
      t.labelDxOverride = chosen.dx;
      placedBoxes.push(chosen.box);
    });
  trains.forEach(t => {
    if (!t.initial) return;
    const p = t.place(t.isTracked ? replayClockMs() : renderClock);
    const dot = addEl('line-dot ' + (t.isTracked ? 'line-train-tracked' : 'line-train')
      + (t.notDeparted ? ' train-not-departed' : ''),
      {left: p.x + 'px', top: p.y + 'px',
       // Tracked on top, then same-route, then branch trains.
       zIndex: t.isTracked ? '5' : t.kind === 'same' ? '4' : '3'});
    decorateTrainMarker(dot, t.isTracked, t.dirSign, p.angleDeg);
    dot.title = t.label + ' → ' + t.route.destination
      + (t.notDeparted ? ' (not yet departed)' : '');
    dot.dataset.serviceId = t.route.service_id;
    dot.dataset.kind = t.kind;
    if (t.notDeparted) dot.dataset.status = 'not-yet-departed';
    addDotClick(dot, () => trackTrain(t.route.service_id, null,
        hintFromRoute(t.route)));
    const lab = addEl('line-train-label', {
      left: clampLabelLeft(p.x + p.labelDx,
        t.labelWidth * lineZoomLzc(), width) + 'px',
      top: (p.y + p.labelDy) + 'px',
      width: 'calc(' + t.labelWidth + 'px*var(--lzc,1))', height: 'calc(15px*var(--lzc,1))',
      transform: 'none',
      color: '#c2410c'}, t.label);
    lab.dataset.serviceId = t.route.service_id;
    lab.dataset.labelKind = 'train';
    trackLineTrainDots.push({el: dot, labelEl: lab, route: t.route,
      place: t.place, isTracked: t.isTracked, dirSign: t.dirSign,
      width: width, labelWidth: t.labelWidth});
  });
  // Own stops are never hidden, so the hint is trains-only.
  if (showOthers && fetched.shownOthers < fetched.totalOthers) {
    setLodHint(fetched.shownOthers, fetched.totalOthers, 'trains',
      !showBranches && fetched.hiddenByBranches
        ? 'branches off' : null);
  } else {
    clearLodHint();
  }
  const trackedDot = trackLineTrainDots.find(d => d.isTracked);
  fitLineViewport(
    trackedDot ? parseFloat(trackedDot.el.style.left) : width / 2,
    trackedDot ? parseFloat(trackedDot.el.style.top) : 80,
    'train:' + r.service_id, 620, {minFitScale: 0.92});
  // The transform is fresh now, so pull any train label that
  // sticks out of the viewport's edge into view (11612496 at
  // Fit, 13 Dec 2026). The 1s tick repeats this as trains
  // move; labels for off-screen trains stay with their
  // triangles (see clampTrainLabelLeft).
  try {
    trackLineTrainDots.forEach(dd => {
      if (!dd || !dd.labelEl) return;
      const triX = parseFloat(dd.el.style.left) || 0;
      const labW = (dd.labelWidth || 56) * lineZoomLzc();
      const cur = parseFloat(dd.labelEl.style.left) || 0;
      dd.labelEl.style.left = clampTrainLabelLeft(
        cur + labW / 2, labW, dd.width || width, triX) + 'px';
    });
  } catch (e) { /* labels keep the diagram clamp */ }
  // Hide any station label a dot-cleared triangle already
  // covers at render time; the 1s tick re-checks it live.
  updateLineTrainLabelOverlap();
}
// Station graph, line view: one network diagram. Shared
// segments are single edges, branches fork at shared stations,
// the hub is halo-ringed, edge shading is traffic (darkest =
// busiest), and board trains are orange triangles interpolated
// along their route through the graph, rotated along the
// segment they are on. Clicking a station node opens its
// Station view; clicking a triangle tracks that train. The
// Other-trains toggle hides the triangles only — the route
// network is the station view itself and stays.
function renderStationLinesLine() {
  const inner = document.getElementById('trackLineInner');
  inner.innerHTML = '';
  trackLineTrainDots = [];
  trackLineStationDots = [];
  const hub = stationLines.hub;
  // Zoom tier picks the graph: busiest routes + most relevant
  // trains zoomed out, minor branches + more trains zoomed in.
  const tier = currentLodTier();
  const tierGraph = stationGraphForTier(tier);
  const graph = tierGraph.graph;
  const container = document.getElementById('trackLine');
  const containerW = (container && container.clientWidth) || 390;
  const W = Math.round(containerW);  // geometric zoom is the transform
  // Geographic schematic positions (see buildStationGraph):
  // sx/sy are hub-relative, north up, distance-compressed.
  // Scale to the box, de-overlap clustered dots, and PIN every
  // placed node per hub+tier+width: progressive chunks and
  // board refreshes add nodes without moving existing ones
  // (Milano jumping / Roma reshuffle).
  // Uniform-ish scale phone/desktop (desktop used to stretch
  // x 1.5x into a horizontal spine); bounded extent so far
  // termini never dominate — zoom/pan explores beyond.
  let kx = Math.max(0.72, Math.min(1.15, W / 430));
  let ky = kx * 0.92;
  const rawX = graph.nodes.map(n => n.sx * kx);
  const rawY = graph.nodes.map(n => n.sy * ky);
  const extentX = Math.max(...rawX) - Math.min(...rawX);
  const extentY = Math.max(...rawY) - Math.min(...rawY);
  if (extentX > W - 70) kx *= (W - 70) / extentX;
  const maxH = containerW >= 700 ? 620 : 540;
  if (extentY > maxH - 124) ky *= (maxH - 124) / extentY;
  const nodeKey = n => n.code
    || (n.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const layoutKey = hub.country + ':' + hub.key + ':' + tier
    + ':' + Math.round(W / 40);
  if (!window._stationLineLayouts) window._stationLineLayouts = {};
  let layout = window._stationLineLayouts[layoutKey];
  const pos = new Map();
  const pinned = new Set();
  let hubX, hubY, height;
  if (layout) {
    hubX = layout.hubX; hubY = layout.hubY; height = layout.height;
    graph.nodes.forEach(n => {
      const saved = layout.pos[nodeKey(n)];
      if (saved) { pos.set(n.id, {x: saved.x, y: saved.y}); pinned.add(n.id); }
    });
  } else {
    const xs = graph.nodes.map(n => n.sx * kx);
    const ys = graph.nodes.map(n => n.sy * ky);
    // Hub near centre; extent-centring only within the middle
    // band so a one-sided graph (Trieste) still uses the box.
    hubX = Math.max(W * 0.34, Math.min(W * 0.66,
      W / 2 - (Math.min(...xs) + Math.max(...xs)) / 2));
    hubY = 62 - Math.min(...ys);
    height = Math.max(320, Math.max(...ys) - Math.min(...ys) + 124);
    layout = {hubX: hubX, hubY: hubY, height: height, pos: {}};
    window._stationLineLayouts[layoutKey] = layout;
    // Bound retained layouts (hubs visited this session).
    const keys = Object.keys(window._stationLineLayouts);
    if (keys.length > 12) delete window._stationLineLayouts[keys[0]];
  }
  graph.nodes.forEach(n => {
    if (pos.has(n.id)) return;
    pos.set(n.id, {
      x: Math.max(26, Math.min(W - 26, hubX + n.sx * kx)),
      y: Math.max(34, hubY + n.sy * ky),
    });
  });
  // De-overlap: gentle only. 30px separation shoved clustered
  // local stops into W/M zigzags (Venezia Mestre 12:58);
  // smaller circles need less, and displacement from the
  // geographic position is capped so corridors stay monotonic.
  const minSep = tier >= 4 ? 20 : 16;
  const geoPos = new Map([...pos].map(([id, p]) =>
    [id, {x: p.x, y: p.y}]));
  const ordered = graph.nodes.slice().sort((a, b) => a.id - b.id);
  for (let iter = 0; iter < 70; iter++) {
    let movedAny = false;
    for (let i = 0; i < ordered.length; i++) {
      for (let j = i + 1; j < ordered.length; j++) {
        const a = ordered[i], b = ordered[j];
        const pa = pos.get(a.id), pb = pos.get(b.id);
        let dx = pb.x - pa.x, dy = pb.y - pa.y;
        let d = Math.hypot(dx, dy);
        if (d >= minSep) continue;
        if (d < 0.01) { dx = (b.id - a.id) || 1; dy = 0.37; d = Math.hypot(dx, dy); }
        const push = (minSep - d) / d;
        const aFree = !a.isHub && !pinned.has(a.id);
        const bFree = !b.isHub && !pinned.has(b.id);
        if (!aFree && !bFree) continue;
        const aShare = aFree && bFree ? 0.5 : (aFree ? 1 : 0);
        const bShare = aFree && bFree ? 0.5 : (bFree ? 1 : 0);
        pa.x -= dx * push * aShare; pa.y -= dy * push * aShare;
        pb.x += dx * push * bShare; pb.y += dy * push * bShare;
        [[a, pa], [b, pb]].forEach(([n, q]) => {
          const g = geoPos.get(n.id);
          if (g && !pinned.has(n.id)) {
            q.x = Math.max(g.x - 13, Math.min(g.x + 13, q.x));
            q.y = Math.max(g.y - 13, Math.min(g.y + 13, q.y));
          }
          q.x = Math.max(24, Math.min(W - 24, q.x));
          q.y = Math.max(32, q.y);
        });
        movedAny = true;
      }
    }
    if (!movedAny) break;
  }
  // Height grows (never shrinks) to fit southern nodes; the
  // monotonic floor below keeps the page from jumping.
  const maxY = Math.max(...graph.nodes.map(n => pos.get(n.id).y));
  height = Math.max(height, Math.min(maxH, maxY + 58));
  graph.nodes.forEach(n => {
    const q = pos.get(n.id);
    q.y = Math.min(q.y, height - 30);
    layout.pos[nodeKey(n)] = {x: q.x, y: q.y};
  });
  layout.height = height;
  // Box height is monotonic for a given hub: progressive chunks
  // growing/shrinking the diagram shoved the page around
  // (Milano jumping). Floor resets when the hub changes.
  const floorKey = hub.country + ':' + hub.key;
  if (!window._stationLineFloor
      || window._stationLineFloor.key !== floorKey) {
    window._stationLineFloor = {key: floorKey, height: 0};
  }
  height = Math.max(height, window._stationLineFloor.height);
  window._stationLineFloor.height = height;
  inner.style.width = W + 'px';
  inner.style.height = height + 'px';
  const frag = document.createDocumentFragment();
  const addEl = (cls, styles, text) => {
    const el = document.createElement('div');
    el.className = cls;
    Object.assign(el.style, styles);
    if (text != null) el.textContent = text;
    frag.appendChild(el);
    return el;
  };

  // Edges first (under nodes, labels and trains): one element
  // per shared segment, however many routes use it.
  graph.edges.forEach(e => {
    const a = graph.nodeById.get(e.a);
    const b = graph.nodeById.get(e.b);
    const pa = pos.get(e.a), pb = pos.get(e.b);
    const dx = pb.x - pa.x, dy = pb.y - pa.y;
    // Quiet routes fade/thin at default tier so busiest
    // corridors read first; zooming in restores them.
    const quiet = tier <= 2 && e.count <= 1;
    const mid = tier <= 2 && !quiet && graph.maxCount > 2
      && e.count < graph.maxCount;
    const el = addEl('station-graph-edge', {
      left: pa.x + 'px', top: (pa.y - e.width / 2) + 'px',
      width: Math.hypot(dx, dy) + 'px',
      height: 'calc(' + (e.width * (quiet ? 0.55 : 1)) + 'px*var(--lzc,1))',
      background: e.color,
      opacity: quiet ? '0.38' : mid ? '0.72' : '1',
      transform: 'rotate(' + Math.atan2(dy, dx) + 'rad)'});
    el.dataset.from = a.name;
    el.dataset.to = b.name;
    el.dataset.count = String(e.count);
    const viaPts = [[a.lat, a.lon]]
      .concat((e.via || []).map(s => [s.lat, s.lon]),
        [[b.lat, b.lon]]);
    const ferry = viaPts.some((pt, i) => i > 0
      && pt[0] != null && viaPts[i - 1][0] != null
      && isFerryCrossing(viaPts[i - 1][0], viaPts[i - 1][1],
        pt[0], pt[1]))
      || crossesStrait(a.lat, a.lon, b.lat, b.lon);
    if (ferry) {
      // Messina traghetto: dashed + labelled, over water is
      // correct here and only here.
      el.dataset.ferry = 'true';
      el.classList.add('ferry-segment');
      el.style.background = 'repeating-linear-gradient(90deg, '
        + e.color + ' 0 6px, transparent 6px 12px)';
      const lab = addEl(
        'station-graph-label ferry-label ferry-label-visible', {
        left: ((pa.x + pb.x) / 2 - 62) + 'px',
        top: ((pa.y + pb.y) / 2 - 26) + 'px',
        width: '124px', height: '20px'}, FERRY_LABEL);
      lab.dataset.labelKind = 'ferry';
    }
    el.title = (ferry ? FERRY_LABEL + ' · ' : '')
      + a.name + ' — ' + b.name + ' · ' + e.count
      + (e.count === 1 ? ' train' : ' trains')
      + (e.routeLabels.length ? ' · ' + e.routeLabels.join(', ') : '');
  });

  // Board trains on the graph. Anchors are the train's calling
  // points that are graph nodes; pruned/unmapped stops
  // interpolate between the neighbouring anchors by station
  // index, so a triangle travels along the compressed edge.
  const trains = showOthers ? tierGraph.trains : [];
  const clock = replayClockMs();
  const trainObjs = trains.map(t => {
    const anchors = [];
    (t.route.stations || []).forEach((s, i) => {
      const node = stationGraphNodeFor(graph, s);
      if (node && pos.has(node.id)) {
        anchors.push({at: i, x: pos.get(node.id).x,
                      y: pos.get(node.id).y});
      }
    });
    const obj = {train: t, route: t.route, label: t.label,
      anchors: anchors, spreadX: 0, spreadY: 0,
      labelWidth: Math.max(52, Math.min(110,
        Math.ceil(String(t.label).length * 6.7) + 12))};
    obj.place = clockMs => {
      const idx = posIndexAt(obj.route, clockMs);
      if (idx == null || !anchors.length) return null;
      const p = interpAnchors(anchors, idx);
      if (!p) return null;
      const angleDeg = anchors.length > 1 ? p.angleDeg
        : trainBearingDeg(obj.route,
            (displayPosition(obj.route) || {}).progress || 0);
      return {
        x: Math.max(13, Math.min(p.x + obj.spreadX, W - 13)),
        y: Math.max(13, Math.min(p.y + obj.spreadY, height - 13)),
        labelDy: obj.labelDyOverride != null ? obj.labelDyOverride : -18,
        labelDx: obj.labelDxOverride || 0,
        angleDeg: angleDeg,
      };
    };
    obj.initial = obj.place(clock);
    return obj;
  }).filter(o => o.initial);
  // Truthful count: triangles actually placed, not tier pool.
  // Always visible in station view, even when all are drawn.
  if (showOthers) {
    setLodHint(trainObjs.length,
      (stationLines.trains || []).length, 'trains', null, true);
  } else {
    clearLodHint();
  }
  // Spread coincident triangles ALONG their segment so each
  // stays visible, clickable and on the line (perpendicular
  // spread pushed hub triangles off-route).
  const groups = {};
  trainObjs.forEach((o, i) => {
    const key = Math.round(o.initial.x / 12) + ','
      + Math.round(o.initial.y / 12);
    (groups[key] = groups[key] || []).push(i);
  });
  let spread = false;
  Object.values(groups).forEach(idx => {
    if (idx.length < 2) return;
    spread = true;
    idx.forEach((trainIdx, k) => {
      const o = trainObjs[trainIdx];
      const rad = (o.initial.angleDeg || 0) * Math.PI / 180;
      const step = Math.min(12, 22 / Math.max(1, idx.length - 1));
      const off = (k - (idx.length - 1) / 2) * step;
      o.spreadX = Math.cos(rad) * off;
      o.spreadY = Math.sin(rad) * off;
    });
  });
  document.getElementById('trackSpreadNote').style.display =
    spread ? 'block' : 'none';
  // Label collision boxes seeded with train triangles + hub
  // marker: station labels (Venezia/Latina/Campoleone, hub)
  // must never sit under a marker (desktop Roma check).
  const placedBoxes = [{l: hubX - 11, r: hubX + 11,
    t: hubY - 11, b: hubY + 11}];
  trainObjs.forEach(o => {
    const p = o.place(clock);
    if (p) placedBoxes.push({l: p.x - 11, r: p.x + 11,
      t: p.y - 11, b: p.y + 11});
  });
  const markerSeedCount = placedBoxes.length;
  // Station labels as planned boxes, thinned hard at default
  // tier (Roma clutter): hub + major endpoints (busiest
  // termini) + near-hub branches only; more endpoints/branches
  // at tier 3, everything at tier 4. A label that cannot be
  // placed collision-free is omitted (dot title still names
  // it) — never forced into an overlap.
  const boxesOverlap = (a, b) => a.l < b.r + 1 && b.l < a.r + 1
    && a.t < b.b + 1 && b.t < a.b + 1;
  const majorEndpoints = new Set(graph.nodes
    .filter(n => n.endpoint && !n.isHub)
    .sort((a, b) => b.traffic - a.traffic || b.dist - a.dist)
    .slice(0, tier <= 1 ? 4 : tier === 2 ? 6 : tier === 3 ? 9 : 99)
    .map(n => n.id));
  const labelPriority = n => n.isHub ? 0
    : majorEndpoints.has(n.id) ? 1
    : (n.degree !== 2 || n.endpoint) ? 2 : 3;
  const labelEligible = n => {
    if (!showStations && !n.isHub) return false;
    if (n.isHub || majorEndpoints.has(n.id)) return true;
    if (tier >= 4) return true;
    if (tier === 3) return n.degree !== 2 || n.endpoint;
    if (tier === 2) return (n.degree !== 2 && n.dist <= 2)
      || (n.bend || 0) >= 0.18;
    return false;
  };
  const labelNodes = graph.nodes.filter(labelEligible)
    .sort((a, b) => labelPriority(a) - labelPriority(b)
      || b.traffic - a.traffic || a.dist - b.dist);
  labelNodes.forEach(n => {
    const p = pos.get(n.id);
    const width = Math.max(48, Math.min(88,
      Math.ceil(n.name.length * 6.0) + 8));
    const h = labelBoxHeight(n.name, width, n.isHub);
    // Prefer the side away from the hub so labels fan outward.
    const aboveFirst = p.y <= hubY;
    const sideFirst = p.x >= hubX ? 1 : -1;
    const gap = n.isHub ? 16 : 9;
    const candidates = [
      {dx: -width / 2, dy: aboveFirst ? -h - gap : gap},
      {dx: -width / 2, dy: aboveFirst ? gap : -h - gap},
      {dx: sideFirst > 0 ? 9 : -width - 9, dy: -h / 2},
      {dx: sideFirst > 0 ? -width - 9 : 9, dy: -h / 2},
      {dx: -width / 2, dy: aboveFirst ? -h - 22 : 22},
      {dx: -width / 2, dy: aboveFirst ? 22 : -h - 22},
      {dx: -width - 18, dy: -h - 18}, {dx: 18, dy: -h - 18},
      {dx: -width - 18, dy: 18}, {dx: 18, dy: 18},
      {dx: -width / 2, dy: -h - 40}, {dx: -width / 2, dy: 40},
    ];
    let chosen = null;
    if (n.isHub) {
      const c = candidates[0];
      chosen = {
        l: Math.max(2, Math.min(p.x + c.dx, W - width - 2)),
        t: Math.max(2, Math.min(p.y + c.dy, height - h - 2))};
      chosen.r = chosen.l + width;
      chosen.b = chosen.t + h;
    }
    for (const c of candidates) {
      if (chosen) break;
      const box = {
        l: Math.max(2, Math.min(p.x + c.dx, W - width - 2)),
        t: Math.max(2, Math.min(p.y + c.dy, height - h - 2)),
      };
      box.r = box.l + width;
      box.b = box.t + h;
      if (!placedBoxes.some(b => boxesOverlap(box, b))) {
        chosen = box;
        break;
      }
    }
    if (!chosen && n.isHub) {
      // Hub label is mandatory: halo + top z-order keep it
      // readable even in a dense cluster; offset above marker.
      const c = candidates[0];
      chosen = {
        l: Math.max(2, Math.min(p.x + c.dx, W - width - 2)),
        t: Math.max(2, Math.min(p.y + c.dy, height - h - 2))};
      chosen.r = chosen.l + width;
      chosen.b = chosen.t + h;
    }
    if (!chosen) return;
    placedBoxes.push(chosen);
    const el = addEl('station-graph-label'
      + (n.isHub ? ' station-graph-label-hub' : ''), {
      left: chosen.l + 'px', top: chosen.t + 'px',
      width: 'calc(' + width + 'px*var(--lzc,1))', height: 'calc(' + h + 'px*var(--lzc,1))'}, n.name);
    el.dataset.name = n.name;
    el.dataset.labelKind = 'station-graph';
  });

  // Triangle seeds were for station labels only; train number
  // labels plan against station labels + each other.
  placedBoxes.splice(1, markerSeedCount - 1);
  // Station nodes (hollow circles; hub halo-ringed).
  graph.nodes.forEach(n => {
    if (!showStations && !n.isHub) return;
    if (showStations && !graphNodeLodVisible(n, tier)) return;
    const p = pos.get(n.id);
    const dot = addEl('line-dot station-graph-node '
      + stationMarkerClass(n, false, n.isHub),
      {left: p.x + 'px', top: p.y + 'px'});
    dot.dataset.marker = 'station';
    dot.dataset.name = n.name;
    if (n.code) dot.dataset.code = n.code;
    dot.title = n.name + (n.isHub ? ' — routes in and out' : '');
    addDotClick(dot, () => showStationDetails(hub.country, n));
    trackLineStationDots.push({el: dot, expectedTs: null,
      isSel: false, isHub: n.isHub, passedShown: false});
  });

  // Number labels planned against station labels and each
  // other, in relevance order (trainObjs is ranked), capped
  // per tier and omitted when there is no collision-free
  // space — hub-clustered numbers piling up was half the Roma
  // clutter. The triangle + title always remain.
  const trainLabelCap = tier <= 1 ? 4 : tier === 2 ? 8
    : tier === 3 ? 12 : 18;
  let trainLabelsPlaced = 0;
  trainObjs.forEach(o => {
    o.showLabel = false;
    if (trainLabelsPlaced >= trainLabelCap) return;
    const p = o.place(clock);
    const candidates = [
      {dx: 0, dy: -18}, {dx: 0, dy: 8},
      {dx: -34, dy: -18}, {dx: 34, dy: -18},
      {dx: -34, dy: 8}, {dx: 34, dy: 8},
      {dx: 0, dy: -34}, {dx: 0, dy: 24},
    ];
    for (const c of candidates) {
      const left = clampLabelLeft(p.x + c.dx, o.labelWidth, W);
      const box = {l: left, r: left + o.labelWidth,
        t: Math.max(2, Math.min(p.y + c.dy, height - 17)), b: 0};
      box.b = box.t + 15;
      if (!placedBoxes.some(b => boxesOverlap(box, b))) {
        o.labelDxOverride = left + o.labelWidth / 2 - p.x;
        o.labelDyOverride = box.t - p.y;
        o.showLabel = true;
        trainLabelsPlaced++;
        placedBoxes.push(box);
        break;
      }
    }
  });
  trainObjs.forEach(o => {
    const p = o.place(clock);
    const dot = addEl('line-dot line-train',
      {left: p.x + 'px', top: p.y + 'px'});
    decorateTrainMarker(dot, false,
      Math.cos((p.angleDeg || 0) * Math.PI / 180) < 0 ? -1 : 1,
      p.angleDeg);
    dot.title = o.label + ' → ' + o.route.destination;
    dot.dataset.serviceId = o.route.service_id;
    dot.dataset.kind = o.train.kind;
    if (o.train.fallback) dot.dataset.fallback = 'board-spine';
    addDotClick(dot, () => trackTrain(o.route.service_id, null,
        hintFromRoute(o.route)));
    let lab = null;
    if (o.showLabel) {
      lab = addEl('line-train-label', {
        left: clampLabelLeft(p.x + p.labelDx, o.labelWidth, W) + 'px',
        top: (p.y + p.labelDy) + 'px',
        width: 'calc(' + o.labelWidth + 'px*var(--lzc,1))', height: 'calc(15px*var(--lzc,1))',
        transform: 'none', color: '#c2410c'}, o.label);
      lab.dataset.serviceId = o.route.service_id;
      lab.dataset.labelKind = 'train';
    }
    trackLineTrainDots.push({el: dot, labelEl: lab, route: o.route,
      place: o.place, isTracked: false,
      dirSign: Math.cos((p.angleDeg || 0) * Math.PI / 180) < 0 ? -1 : 1,
      width: W, labelWidth: o.labelWidth});
  });
  inner.appendChild(frag);
  fitLineViewport(hubX, hubY, 'station:' + hub.country + ':' + hub.key, 560);
}
// ---------------------------------------------------------- Station view
// Station view is the old station panel promoted to a first-class
// view: station graph in the shared diagram above, then departures and
// arrivals with To / From filters. Clicking a board row switches
// to Train view; the station selection and boards stay retained.
function trackDetailsBox() {
  const d = document.getElementById('trackDetails');
  if (trackMode === 'station') d.style.display = 'block';
  return d;
}
function boardDateLabel(s) {
  // Tonight/tomorrow trains on a sparse-station board carry their
  // date, so a 23:58 after the morning trains does not read as
  // last night's (San Dona report, 6 Dec 2026). Board-local date
  // comes from the service's scheduled_date vs the board anchor:
  // compare against today in the board's timezone via the
  // scheduled timestamp when present.
  if (!s.scheduled_date) return '';
  const board = stationBoardState;
  const tz = board && REPLAY_TIMEZONES[board.country];
  if (!tz) return '';
  const anchorMs = replay ? replay.atMs : Date.now();
  const dayKey = ms => new Intl.DateTimeFormat('en-CA',
    {timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit'})
    .format(new Date(ms));
  const anchorDay = dayKey(anchorMs);
  if (s.scheduled_date === anchorDay) return '';
  const tomorrow = dayKey(anchorMs + 86400000);
  const yesterday = dayKey(anchorMs - 86400000);
  if (s.scheduled_date === tomorrow) return 'tomorrow';
  if (s.scheduled_date === yesterday) return 'yesterday';
  const d = new Date(s.scheduled_date + 'T12:00:00');
  return d.toLocaleDateString('en-GB', {weekday: 'short', day: 'numeric',
    month: 'short'});
}
function boardRowHtml(country, s, kind) {
  const other = kind === 'arrival' ? s.origin : s.destination;
  const dateLabel = boardDateLabel(s);
  const cls = delayClass(s);
  const status = s.cancelled ? 'Cancelled' : delayLabel(s.delay_minutes);
  const occ = country === 'be' ? occupancyLabel(s.occupancy) : '';
  // Four fixed-layout columns fit a phone card: scheduled,
  // expected and status stack in Time; the operator sits under
  // the destination/origin instead of taking a column of its own.
  // Nothing is dropped, and the whole row remains the click target.
  return '<tr class="detail-row" data-service-id="'
    + String(s.service_id).replace(/"/g, '&quot;')
    + '" data-kind="' + kind + '">'
    + '<td><strong>' + (boardServiceLabel(s) || '—') + '</strong></td>'
    + '<td>' + s.scheduled
    + (dateLabel ? '<span class="board-sub board-date">'
      + dateLabel + '</span>' : '')
    + '<span class="board-sub ' + cls + '">exp. '
    + expectedTime(s) + '</span>'
    + '<span class="board-sub board-status ' + cls + '">'
    + status + occ + '</span></td>'
    + '<td>' + other
    + (s.operator ? '<span class="board-sub">' + s.operator
      + '</span>' : '') + '</td>'
    + '<td>' + (s.platform || '—') + '</td></tr>';
}
function boardClockLabel(board, cacheAt) {
  const ms = board && board.generated_at
    ? Date.parse(board.generated_at) : NaN;
  const at = isNaN(ms) ? cacheAt : ms;
  if (!at) return '';
  const d = new Date(at);
  return String(d.getHours()).padStart(2, '0') + ':'
    + String(d.getMinutes()).padStart(2, '0');
}
function boardErrorDetail(kind, error) {
  if (kind === 'timeout') return 'timed out';
  if (kind === 'upstream') {
    return 'upstream error' + (error && /502/.test(error) ? ' (502)' : '');
  }
  if (kind === 'network') return 'network error';
  return error || 'error';
}
function stationBoardTable(board, kind, error) {
  const state = stationBoardState;
  if (!state || state.noPastBoards) return '';
  const staleAt = kind === 'departure' ? state.depStaleAt : state.arrStaleAt;
  const errKind = kind === 'departure' ? state.depErrKind : state.arrErrKind;
  const staleNote = board && staleAt
    ? '<p class="loading-note">Showing last ' + kind + 's — last update '
      + boardClockLabel(board, staleAt)
      + ' (refresh failed: ' + boardErrorDetail(errKind, error)
      + '; retrying automatically).</p>'
    : '';
  if (!board && (kind === 'departure' ? state.loadingDeps
      : state.loadingArrs)) {
    // Clear words in the box while this board is still loading,
    // with skeleton rows so the shape of what's coming is clear.
    return '<p class="loading-note">Loading ' + kind + 's…</p>'
      + '<div class="skeleton-row"></div>'
      + '<div class="skeleton-row"></div>'
      + '<div class="skeleton-row"></div>';
  }
  if (!board) {
    return '<p style="color:#c00">Could not load ' + kind + 's ('
      + boardErrorDetail(errKind, error) + '): '
      + error + '</p>'
      + '<button type="button" class="board-retry">Try again</button>';
  }
  const filter = (kind === 'departure'
    ? stationToFilter : stationFromFilter).trim().toLowerCase();
  const all = board.services || [];
  const services = filter ? all.filter(s => {
    const other = kind === 'arrival' ? s.origin : s.destination;
    const code = kind === 'arrival' ? s.origin_crs : s.destination_crs;
    return String(other || '').toLowerCase().indexOf(filter) >= 0
      || String(code || '').toLowerCase().indexOf(filter) >= 0;
  }) : all.slice(0, 10);
  if (!services.length) {
    return staleNote + '<p>No ' + kind + 's'
      + (filter ? ' matching “' + filter + '”' : ' right now') + '.</p>';
  }
  return staleNote + '<table class="board-table"><colgroup>'
    + '<col class="board-col-train"><col class="board-col-time">'
    + '<col class="board-col-place"><col class="board-col-platform">'
    + '</colgroup><tr><th>Train</th><th>Time</th><th>'
    + (kind === 'arrival' ? 'From' : 'To')
    + '</th><th>Plat.</th></tr>'
    + services.map(s => boardRowHtml(state.country, s, kind)).join('')
    + '</table>';
}
function renderStationTables() {
  const state = stationBoardState;
  if (!state) return;
  const depBox = document.getElementById('stationDepartures');
  const arrBox = document.getElementById('stationArrivals');
  if (depBox) depBox.innerHTML = stationBoardTable(
    state.deps, 'departure', state.depErr);
  if (arrBox) arrBox.innerHTML = stationBoardTable(
    state.arrs, 'arrival', state.arrErr);
  document.querySelectorAll('.board-retry').forEach(btn => {
    btn.addEventListener('click',
      () => showStationDetails(state.country, state.key, state.name, true));
  });
  // Board rows: click tracks with an optimistic header from the
  // row's own data; hover/touch prefetches the route (and warms
  // the server nearby cache) so the click itself is instant.
  const byId = {};
  [state.deps, state.arrs].forEach(b => {
    (b && b.services || []).forEach(svc => {
      byId[svc.service_id] = svc;
    });
  });
  document.querySelectorAll(
    '#stationDepartures .detail-row, #stationArrivals .detail-row'
  ).forEach(row => {
    const svc = byId[row.dataset.serviceId];
    if (!svc) return;
    const kind = row.dataset.kind || 'departure';
    const country = countryFromServiceId(svc.service_id) || state.country;
    row.addEventListener('click', () => trackTrain(svc.service_id, null,
      hintFromBoardService(svc, kind, state.titleName || state.name)));
    attachPrefetch(row, () => {
      prefetchRoute(country, svc.service_id, false);
      prefetchNearby(country, svc.service_id);
    });
  });
  // Idle: the next few departures are the most likely clicks.
  // (The station graph already fetches most of these routes;
  // prefetch dedupes/coalesces with it.)
  const upcoming = ((state.deps && state.deps.services) || [])
    .filter(svc => svc.service_id && !svc.cancelled).slice(0, 3);
  upcoming.forEach(svc => prefetchRoute(
    countryFromServiceId(svc.service_id) || state.country,
    svc.service_id, true));
}
function setStationBoardFilter(kind, value) {
  if (kind === 'departure') stationToFilter = value;
  else stationFromFilter = value;
  // Only the tables re-render: the filter input keeps focus and
  // the loaded boards are filtered client-side, with no fetch.
  renderStationTables();
}
function renderStationPanel(country, key, name, deps, arrs, depErr, arrErr,
                            noPastBoards, loading, meta) {
  const box = trackDetailsBox();
  const titleName = knownStationName(country, key,
    (deps && deps.station_name && deps.station_name !== key
      ? deps.station_name : null)
    || (arrs && arrs.station_name && arrs.station_name !== key
      ? arrs.station_name : null) || name);
  stationBoardState = {country: country, key: key, name: name,
    titleName: titleName, deps: deps, arrs: arrs,
    depErr: depErr || '', arrErr: arrErr || '',
    depErrKind: (meta && meta.depErrKind) || '',
    arrErrKind: (meta && meta.arrErrKind) || '',
    depStaleAt: (meta && meta.depStaleAt) || null,
    arrStaleAt: (meta && meta.arrStaleAt) || null,
    retryNote: (meta && meta.retryNote) || '',
    loadingDeps: !!(loading && loading.dep),
    loadingArrs: !!(loading && loading.arr),
    noPastBoards: !!noPastBoards};
  // Retained station is not the shown view: a late board/graph
  // completion after picking a train must not rebuild the panel,
  // overwrite the search box/hash, or start the general graph
  // over the picked train. State above is retained for toggle.
  if (trackMode !== 'station') return;
  if (trackSelected && trackSelected.key === key
      && trackSelected.country === country) {
    trackSelected.name = titleName;
    trackSearchStation = {country: country, key: key, name: titleName};
    // Keep the search box showing the name, not the code it may
    // have been restored with on reload.
    const searchInput = document.getElementById('trackSearchInput');
    if (searchInput && document.activeElement !== searchInput
        && searchInput.value !== titleName) {
      searchInput.value = titleName;
      syncTrackSearchClear();
    }
    updateHash();
  }
  renderStationHeading();
  updateBanner();
  const stillLoading = stationBoardState.loadingDeps
    || stationBoardState.loadingArrs;
  const bothFailed = !deps && !arrs && !noPastBoards && !stillLoading;
  const activeId = document.activeElement && document.activeElement.id;
  const activeSelection = document.activeElement
    && document.activeElement.selectionStart;
  box.innerHTML = '';
  if (bothFailed) {
    const p = document.createElement('p');
    p.style.color = '#c00';
    p.textContent = 'Could not load departures or arrivals ('
      + boardErrorDetail(stationBoardState.depErrKind
          || stationBoardState.arrErrKind, depErr || arrErr)
      + '). Try again.';
    const retry = document.createElement('button');
    retry.id = 'stationRetryBtn';
    retry.textContent = 'Try again';
    retry.addEventListener('click',
      () => showStationDetails(country, key, name, true));
    box.appendChild(p);
    box.appendChild(retry);
  } else if (noPastBoards) {
    const p = document.createElement('p');
    p.textContent = 'Replay isn’t available for station boards yet — '
      + 'the railway only gives live boards, so there’s nothing to '
      + 'rewind to. Open a train to replay its journey.';
    box.appendChild(p);
  } else {
    if (stillLoading && !(deps && arrs)) {
      // The clear in-box message, updated as stages complete.
      // (Both boards already on screen = a refresh; the
      // Updating… indicator covers that, no status line.)
      const status = document.createElement('p');
      status.id = 'stationStatus';
      status.className = 'loading-note';
      status.setAttribute('aria-live', 'polite');
      status.textContent = stationBoardState.retryNote
        || (!deps && !arrs
        ? 'Looking for trains at ' + titleName + '…'
        : deps && stationBoardState.loadingArrs
          ? 'Found departures — still looking for arrivals…'
          : arrs && stationBoardState.loadingDeps
            ? 'Found arrivals — still looking for departures…'
            : 'Looking for trains at ' + titleName + '…');
      box.appendChild(status);
    }
    const filters = document.createElement('div');
    filters.className = 'board-filters';
    const makeFilter = (label, id, value, kind, placeholder) => {
      const wrap = document.createElement('label');
      wrap.appendChild(document.createTextNode(label + ' '));
      const input = document.createElement('input');
      input.id = id;
      input.placeholder = placeholder;
      input.value = value;
      input.addEventListener('input',
        () => setStationBoardFilter(kind, input.value));
      wrap.appendChild(input);
      return wrap;
    };
    filters.appendChild(makeFilter('Departures to', 'stationToFilter',
      stationToFilter, 'departure', 'destination'));
    filters.appendChild(makeFilter('Arrivals from', 'stationFromFilter',
      stationFromFilter, 'arrival', 'origin'));
    box.appendChild(filters);
    const depHead = document.createElement('h4');
    depHead.textContent = 'Departures';
    const depBox = document.createElement('div');
    depBox.id = 'stationDepartures';
    const arrHead = document.createElement('h4');
    arrHead.textContent = 'Arrivals';
    const arrBox = document.createElement('div');
    arrBox.id = 'stationArrivals';
    box.appendChild(depHead);
    box.appendChild(depBox);
    box.appendChild(arrHead);
    box.appendChild(arrBox);
    renderStationTables();
  }
  applyTrackModeVisibility();
  if ((activeId === 'stationToFilter' || activeId === 'stationFromFilter')
      && document.getElementById(activeId)) {
    const input = document.getElementById(activeId);
    input.focus();
    if (activeSelection != null && input.setSelectionRange) {
      input.setSelectionRange(activeSelection, activeSelection);
    }
  }
  // The station graph is part of Station view whether or not a
  // train is retained in Train view. Boards render first and
  // never wait for it; the diagram area says what it is doing.
  if (deps || arrs) {
    if (!stationLines || !stationLines.hub
        || stationLines.hub.key !== key
        || stationLines.hub.country !== country) {
      setDiagramStatus(deps && stationBoardState.loadingArrs
        ? 'Found departures — still drawing routes…'
        : 'Drawing the routes…');
    }
    clearTimeout(window._graphComputeTimer);
    computeStationLines(country, key, titleName, deps, arrs);
  } else if (stillLoading) {
    setDiagramStatus('Looking for trains at ' + titleName + '…');
  } else if (noPastBoards) {
    // No past boards: never leave the previous live graph on the
    // map as if it were the replay state. Clear to the hub
    // placeholder; the seq bump invalidates any live graph
    // compute still in flight.
    if (stationLines) { stationLines = null; stationLinesSeq++; }
    setDiagramStatus('Station replay isn’t available — '
      + 'the railway only gives live boards.');
    renderTrackView(null, false, []);
  }
}
async function showStationDetails(country, station, nameArg, force) {
  // A route station on a merged cross-border journey carries its
  // own country (Austrian stops on an Italy-opened RJ 84) — its
  // boards come from that country's provider.
  if (station && typeof station === 'object' && station.country
      && HASH_COUNTRIES.indexOf(station.country) >= 0) {
    country = station.country;
  }
  // station may be a route station object {name, code} or a bare key.
  // Selecting a station anywhere switches to Station view; the
  // selected train is retained for the toggle.
  const key = typeof station === 'string'
    ? station : stationKeyFor(country, station);
  const name = knownStationName(country, key,
    typeof station === 'string'
      ? (nameArg || station) : (station.name || ''));
  const changedStation = !trackSelected
    || trackSelected.key !== key || trackSelected.country !== country;
  if (changedStation) {
    // New station: replay set for another selection ends here.
    clearReplayUnlessFor(selectionKeyForStation(country, key));
    // New station: the map must centre on IT (live bug 6 Dec
    // 2026: Paris -> Venezia kept the map over northern France,
    // EC 14 -> Zürich zoomed out to the world). Refresh ticks
    // call this with the same station and do not re-centre.
    mapFitPendingKey = 'station:' + country + ':' + key;
    stationToFilter = '';
    stationFromFilter = '';
    restoreStationLines(country, key);
    stationLinesSeq++;
    stationBoardState = null;
  }
  trackMode = 'station';
  trackSelected = {kind: 'station', key: key, name: name, country: country,
    lat: station && typeof station === 'object' ? station.lat : null,
    lon: station && typeof station === 'object' ? station.lon : null};
  trackSearchStation = {country: country, key: key, name: name};
  const searchInput = document.getElementById('trackSearchInput');
  if (searchInput && document.activeElement !== searchInput) {
    searchInput.value = name;
    syncTrackSearchClear();
  }
  document.getElementById('trackSearchResults').innerHTML = '';
  applyTrackModeVisibility();
  renderStationHeading();
  updateReplayControls();
  updateHash();
  updateBanner();
  maybeLoadBeDisturbances();
  const box = trackDetailsBox();
  // Deferred a tick so a station-circle click completes before its
  // layer is destroyed and recreated.
  setTimeout(() => renderTrackView(
    trackData ? trackData.tracked : null, false,
    trackData ? trackData.others || [] : []), 0);
  // Live UK boards have no past: in replay the server 501s every
  // board request ("Past boards aren't available for live UK
  // data"), and the old code then kept the stale live board on
  // screen — live ~16:00 trains parked at their origins while the
  // replay clock said 10:49, never moving (12 Dec 2026). Say so
  // plainly instead of fetching. Demo mode is exempt: with no
  // Darwin key the server synthesises boards and does not 501.
  const noPastBoards = replay && (country === 'be' || country === 'de'
    || (country === 'uk' && ukDataSource !== 'demo'));
  if (noPastBoards) {
    renderStationPanel(country, key, name, null, null, '', '', true);
    return;
  }
  const rows = 30;
  const depsHit = cacheLookup(boardCache,
    boardCacheKey(country, key, 'departure', rows), BOARD_CACHE_TTL_MS);
  const arrsHit = cacheLookup(boardCache,
    boardCacheKey(country, key, 'arrival', rows), BOARD_CACHE_TTL_MS);
  let deps = depsHit ? depsHit.value : null;
  let arrs = arrsHit ? arrsHit.value : null;
  const needDeps = force || !depsHit || !depsHit.fresh;
  const needArrs = force || !arrsHit || !arrsHit.fresh;
  const stillSelected = () => trackMode === 'station' && trackSelected
    && trackSelected.kind === 'station' && trackSelected.key === key
    && trackSelected.country === country;
  // Heading is already up. Boards render progressively: cached
  // boards at once, otherwise the panel skeleton with clear
  // "Looking for trains at …" wording in the box from this
  // instant — never a blank box while the boards load, and
  // departures never wait for arrivals (or the graph).
  let depErr = '', arrErr = '';
  let depErrKind = '', arrErrKind = '';
  let depStaleAt = null, arrStaleAt = null;
  let retryNote = '';
  // A 501 in replay means the provider has no past boards at all
  // (live UK Darwin) — not a transient failure. The panel must
  // say so and drop any stale board, never present live trains
  // as the replay state.
  let pastBoards501 = false;
  let depsSettled = !needDeps, arrsSettled = !needArrs;
  const render = () => {
    if (!stillSelected()) return;
    renderStationPanel(country, key, name, deps, arrs,
      depErr, arrErr, pastBoards501,
      {dep: needDeps && !depsSettled, arr: needArrs && !arrsSettled},
      {depErrKind: depErrKind, arrErrKind: arrErrKind,
       depStaleAt: depStaleAt, arrStaleAt: arrStaleAt,
       retryNote: retryNote});
  };
  if (deps || arrs || !stationBoardState
      || stationBoardState.key !== key || changedStation) {
    render();
  }
  if (!needDeps && !needArrs) return;
  // Refresh over boards already on screen: keep them visible,
  // say "Updating…" instead of blanking.
  const refreshing = !!(deps || arrs);
  if (refreshing) setUpdating(1);
  const onRetry = kind => (attempt, e) => {
    retryNote = 'Still looking for ' + kind + 's at ' + name
      + ' — retrying (' + boardErrorDetail(e.kind, e.message) + ')…';
    render();
  };
  const jobs = [];
  let depsJob = null;
  if (needDeps) {
    depsJob = fetchBoard(country, key, 'departure', rows, null,
        {onRetry: onRetry('departure')})
      .then(b => { deps = b; depErr = ''; depStaleAt = null; },
        e => {
          depErr = e.message; depErrKind = e.kind || '';
          if (e.status === 501 && replay) {
            pastBoards501 = true;
            deps = null; arrs = null; depErr = ''; arrErr = '';
            depStaleAt = null; arrStaleAt = null;
          } else if (deps && depsHit) {
            // Last good board beats an error: keep stale deps
            // on screen with a "last update HH:MM" note.
            depStaleAt = depsHit.at;
          }
        })
      .finally(() => { depsSettled = true; retryNote = ''; render(); });
    jobs.push(depsJob);
  }
  if (needArrs) {
    // Departures priority: arrivals start after a short delay
    // (or as soon as departures settle) instead of both boards
    // + graph + search saturating free Render at once — that
    // burst is part of why boards timed out (Lecce).
    const startArrs = () => fetchBoard(country, key, 'arrival', rows,
        null, {onRetry: onRetry('arrival')})
      .then(b => { arrs = b; arrErr = ''; arrStaleAt = null; },
        e => {
          arrErr = e.message; arrErrKind = e.kind || '';
          if (e.status === 501 && replay) {
            pastBoards501 = true;
            deps = null; arrs = null; depErr = ''; arrErr = '';
            depStaleAt = null; arrStaleAt = null;
          } else if (arrs && arrsHit) arrStaleAt = arrsHit.at;
        })
      .finally(() => { arrsSettled = true; retryNote = ''; render(); });
    jobs.push(needDeps
      ? Promise.race([depsJob,
          new Promise(r => setTimeout(r, 400))]).then(startArrs)
      : startArrs());
  }
  try {
    await Promise.all(jobs);
  } finally {
    if (refreshing) setUpdating(-1);
  }
  notePollData(boardPollSignature(deps, arrs));
  render();
}
// ------------------------------------------------------------ shareable URL
// The current view is encoded in the URL hash, e.g.
//   #pane=track&mode=train&country=it&serviceId=IT:S02593:16016:...&view=line&station=S02593
//   #pane=track&mode=station&country=it&station=S02593&view=line
// mode is Train/Station; view remains the diagram style (map/line).
// Old links without mode still work: a serviceId opens Train view
// (retaining any station for the toggle), a station alone opens
// Station view. history.replaceState avoids history spam.
const HASH_PANES = ['live', 'service', 'history', 'it', 'be', 'de', 'track'];
const HASH_COUNTRIES = ['uk', 'it', 'be', 'de', 'at', 'es', 'fr', 'ch'];
function updateHash() {
  if (!hashReady) return;
  try {
    const p = new URLSearchParams();
    const active = document.querySelector('.pane.active');
    const pane = active ? active.id.replace('pane-', '') : 'live';
    p.set('pane', pane);
    if (pane === 'live') {
      const st = document.getElementById('crs').value.trim().toUpperCase();
      if (st) p.set('station', st);
    } else if (pane === 'it' || pane === 'be' || pane === 'de') {
      const st = document.getElementById(pane + 'Station').value.trim();
      if (st) p.set('station', st);
    } else if (pane === 'track') {
      p.set('mode', trackMode);
      const c = trackMode === 'station'
        ? (trackSelected && trackSelected.country)
        : (trackCurrent && trackCurrent.country)
          || (trackSelected && trackSelected.country) || '';
      if (c) p.set('country', c);
      if (trackCurrent) p.set('serviceId', trackCurrent.serviceId);
      p.set('view', trackView);
      p.set('others', showOthers ? 'on' : 'off');
      p.set('branches', showBranches ? 'on' : 'off');
      p.set('stations', showStations ? 'on' : 'off');
      p.set('labels', showLabels ? 'on' : 'off');
      if (trackSelected && trackSelected.kind === 'station') {
        p.set('station', trackSelected.key);
        // Carry the display name so a reload/shared link shows
        // "Treviso C.", never the raw code "S02712".
        if (trackSelected.name && trackSelected.name !== trackSelected.key) {
          p.set('stationName', trackSelected.name);
        }
      } else if (trackSearchStation && trackSearchStation.key) {
        p.set('station', trackSearchStation.key);
        if (trackSearchStation.name
            && trackSearchStation.name !== trackSearchStation.key) {
          p.set('stationName', trackSearchStation.name);
        }
      }
      if (replay) {
        p.set('replay', new Date(replay.atMs).toISOString());
        p.set('speed', String(replay.speed));
      }
    }
    const nextHash = '#' + p.toString();
    if (location.hash !== nextHash) {
      history.replaceState(null, '', nextHash);
    }
    lastHashWritten = nextHash;
  } catch (e) { /* hash is best-effort; never break the page */ }
}
function clearRetainedTrain() {
  if (!trackCurrent && !trackData) return;
  trackCurrent = null;
  trackData = null;
  trackRouteKey = null;
  nearbySeq++;
  if (nearbyCtrl) nearbyCtrl.abort();
  nearbyCtrl = null;
  nearbyInFlightKey = null;
  nearbyFailed = false;
  trackBranches = [];
  trackBranchKey = null;
  trackBranchSourceKey = null;
  trackBranchPendingKey = null;
  clearStopsList();
  document.getElementById('nearbyList').innerHTML =
    '<p>No train selected yet.</p>';
}
function setRetainedTrain(country, serviceId) {
  const changed = !trackCurrent
    || trackCurrent.country !== country
    || serviceKey(trackCurrent.serviceId) !== serviceKey(serviceId);
  if (changed) {
    trackRouteKey = null;
    nearbySeq++;
    if (nearbyCtrl) nearbyCtrl.abort();
    nearbyCtrl = null;
    nearbyInFlightKey = null;
    nearbyFailed = false;
    trackBranches = [];
    trackBranchKey = null;
    trackBranchSourceKey = null;
    trackBranchPendingKey = null;
    trackData = null;
    clearStopsList();
  }
  trackCurrent = {country: country, serviceId: serviceId};
  return changed;
}
function clearRetainedStation() {
  clearTrackSelection();
  trackSearchStation = null;
}
function setRetainedStation(country, key, nameArg) {
  const changed = !trackSelected
    || trackSelected.country !== country
    || trackSelected.key !== key;
  const name = knownStationName(country, key,
    nameArg || (changed ? key : (trackSelected.name || key)));
  if (changed) {
    stationToFilter = '';
    stationFromFilter = '';
    restoreStationLines(country, key);
    stationLinesSeq++;
    stationBoardState = null;
  }
  trackSelected = {kind: 'station', key: key, name: name,
    country: country};
  trackSearchStation = {country: country, key: key, name: name};
  return changed;
}
function setReplayFromHash(params) {
  const replayParam = params.get('replay');
  const atMs = replayParam ? Date.parse(replayParam) : NaN;
  clearReplayCommit();
  replayScrub = null;
  if (!isNaN(atMs)) {
    let speed = parseInt(params.get('speed') || '1', 10) || 1;
    if ([1, 5, 15, 60].indexOf(speed) < 0) speed = 1;
    // A shared link to a past date cannot be replayed (today
    // only): say so plainly and stay live instead of adopting
    // a replay that shows nothing.
    if (atMs < startOfZonedDayMs(Date.now(), replayTimeZone())) {
      showReplayDateNote();
      stopReplayTimer();
      replay = null;
      replaySelectionKey = null;
      updateReplayControls();
      return true;
    }
    hideReplayDateNote();
    const changed = !replay || replay.atMs !== atMs
      || replay.speed !== speed || replay.playing;
    stopReplayTimer();
    replay = {atMs: atMs, speed: speed, playing: false,
      timer: null, hashTicks: 0};
    // Adopted for the link's selection in applyHashState, once
    // the selections are applied.
    replaySelectionKey = null;
    document.getElementById('replaySpeed').value = String(speed);
    syncReplayInputs(atMs);
    updateReplayControls();
    refreshPositions();
    return changed;
  }
  const changed = !!replay;
  stopReplayTimer();
  replay = null;
  replaySelectionKey = null;
  document.getElementById('replaySpeed').value = '1';
  updateReplayControls();
  return changed;
}
// Apply a hash state, on first load or on hashchange when a link
// is pasted/clicked while the app is already open. Selections in
// the hash are exact (no serviceId = no retained train, no
// station = no retained station), but all client caches survive:
// switching back to a train/station seen before renders from
// cache. App-written hashes are recorded in lastHashWritten and
// ignored by the listener, so normalising a link cannot loop.
function applyHashState(hashString, initial) {
  if (applyingHash) return;
  applyingHash = true;
  try {
    lastHashWritten = hashString || '';
    let params;
    try { params = new URLSearchParams((hashString || '').replace(/^#/, '')); }
    catch (e) { params = new URLSearchParams(); }
    const countryParam = params.get('country');
    const countryOk = countryParam
      && HASH_COUNTRIES.indexOf(countryParam) >= 0 ? countryParam : null;
    const serviceId = params.get('serviceId') || params.get('preview') || null;
    const stationParam = params.get('station');
    const trainCountry = serviceId
      ? (countryFromServiceId(serviceId) || countryOk) : null;
    const stationCountry = stationParam
      ? (countryOk || countryFromStationKey(stationParam)) : null;
    const modeParam = params.get('mode');
    // View/mode stickiness: only an explicit mode/view in the
    // hash (or first load, where old links without mode infer
    // from their selection) may change them. A partial hash
    // arriving via hashchange must never flip Map->Line or
    // Station->Train under the user.
    // Old Journey-mode links (mode=journey&from=…&to=…) degrade
    // gracefully: the journey UI is gone, so they open Train
    // view and their from/to/when params are ignored.
    const desiredMode = (modeParam === 'train' || modeParam === 'station')
      ? modeParam
      : modeParam === 'journey'
        ? 'train'
        : initial
          ? (serviceId ? 'train' : stationParam ? 'station' : 'train')
          : trackMode;
    const view = params.get('view');
    if (view === 'line' || view === 'map') trackView = view;
    if (initial || params.get('others') != null) {
      showOthers = params.get('others') !== 'off';
    }
    // Branches off by default; only branches=on opts in.
    if (initial || params.get('branches') != null) {
      showBranches = params.get('branches') === 'on';
    }
    if (initial || params.get('stations') != null) {
      showStations = params.get('stations') !== 'off';
    }
    if (initial || params.get('labels') != null) {
      showLabels = params.get('labels') !== 'off';
    }
    document.getElementById('showOthersToggle').checked = showOthers;
    document.getElementById('showBranchesToggle').checked = showBranches;
    document.getElementById('showStationsToggle').checked = showStations;
    document.getElementById('showLabelsToggle').checked = showLabels;
    const replayChanged = setReplayFromHash(params);
    // Suppress updateHash until the incoming selections replace
    // the old ones; otherwise showPane would write the old state
    // back over the link being applied.
    hashReady = false;
    showPane('track', document.getElementById('tab-track'));

    if (stationParam && stationCountry) {
      setRetainedStation(stationCountry, stationParam,
        params.get('stationName') || null);
    } else if (trackSelected || trackSearchStation) {
      clearRetainedStation();
    }
    const trainChanged = serviceId && trainCountry
      ? (!trackCurrent || trackCurrent.country !== trainCountry
        || serviceKey(trackCurrent.serviceId) !== serviceKey(serviceId))
      : !!trackCurrent;
    trackMode = desiredMode;
    hashReady = true;

    if (desiredMode === 'station') {
      if (serviceId && trainCountry) {
        setRetainedTrain(trainCountry, serviceId);
      } else {
        clearRetainedTrain();
      }
      applyTrackModeVisibility();
      setTrackView(trackView);
      if (trackSelected) {
        showStationDetails(trackSelected.country, trackSelected.key,
          trackSelected.name);
      } else {
        document.getElementById('trackInfo').innerHTML =
          '<p>Search for a station — e.g. Treviso.</p>';
        clearTrackRender();
      }
      // Retained train loads in the background for an instant
      // toggle; station heading/diagram keep ownership of the view.
      if (trackCurrent && (initial || trainChanged || replayChanged
          || !trackData)) {
        loadRoute(true);
      }
    } else if (serviceId && trainCountry) {
      if (initial || trainChanged || replayChanged) {
        startTracking(trainCountry, serviceId);
      } else {
        setTrackMode('train');
      }
      setTrackView(trackView);
    } else {
      clearRetainedTrain();
      trackMode = 'train';
      applyTrackModeVisibility();
      setTrackView(trackView);
      document.getElementById('trackInfo').innerHTML =
        '<p>Search for a station or train number — e.g. Treviso, or RJ 84 Venezia.</p>';
      clearTrackRender();
    }
    if (desiredMode === 'train' && showOthers && trackData
        && trackData.tracked && trackCurrent) {
      loadBranches(trackData.tracked, trackData.others || [], false);
    }
    applyTrackModeVisibility();
    updateBanner();
    maybeLoadBeDisturbances();
    // A shared link's replay belongs to the link's selection:
    // toggling views keeps it, picking something else ends it.
    if (replay) replaySelectionKey = currentSelectionKey();
    updateReplayControls();
    if (replay) refreshPositions();
    updateHash();
  } finally {
    applyingHash = false;
  }
}
function restoreFromHash() {
  applyHashState(initialHashString, true);
}
window.addEventListener('hashchange', () => {
  if (applyingHash || location.hash === lastHashWritten) return;
  applyHashState(location.hash, false);
});
document.getElementById('histDate').value = new Date().toISOString().slice(0, 10);
// Diagram zoom gestures (line/graph): ctrl/cmd+wheel and
// two-finger pinch step the LOD zoom; plain wheel/touch still
// scrolls, and a pinch suppresses the dot click it ends on.
(function initDiagramZoomGestures() {
  const el = document.getElementById('trackLine');
  if (!el) return;
  el.addEventListener('wheel', e => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    diagramZoomStep(e.deltaY < 0 ? 1 : -1);
  }, {passive: false});
  let pinchDist = null;
  el.addEventListener('touchstart', e => {
    if (e.touches.length === 2) {
      pinchDist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY);
    }
  }, {passive: true});
  el.addEventListener('touchmove', e => {
    if (e.touches.length !== 2 || pinchDist == null) return;
    const d = Math.hypot(
      e.touches[0].clientX - e.touches[1].clientX,
      e.touches[0].clientY - e.touches[1].clientY);
    if (Math.abs(d - pinchDist) > 40) {
      diagramZoomStep(d > pinchDist ? 1 : -1);
      pinchDist = d;
      suppressMarkerClickUntil = Date.now() + 400;
    }
  }, {passive: true});
  el.addEventListener('touchend', () => { pinchDist = null; },
    {passive: true});
})();
updateZoomButtons();
maybeShowTrackHint();
restorePersistedCaches();
restoreFromHash();
updateReplayControls();
// One-second clock for the live thumb/readout and the advancing
// slider maximum. It never fetches; replay playback has its own
// timer and also updates these controls on each tick. The live
// tick also advances the tracked train's header, stops and
// markers from the clock (tickLiveTrack) — without it the
// position froze between polls (11597350, 12 Dec 2026).
replayClockTimer = setInterval(() => {
  updateReplayControls();
  tickLiveTrack();
}, 1000);
maybeLoadBeDisturbances();
loadStatus(); loadBoard('departure'); loadWatchlist();
// Adaptive polling (James, 6 Dec 2026: check periodically if
// trains are late/on time, don't pull all the time). Base poll
// 60s (was 30s): only the tracked train / station board
// revalidates, and server+client caches (board 90s, route 90s,
// nearby 120s, details 300s) mean most polls are cache hits
// upstream. Unchanged delay/status signature backs off
// 60->90->135->180->240s; a change resets to 60s, so a delay
// change surfaces within about a minute of the poll that sees
// it. Hidden tab: no polling at all (checked again shortly,
// and immediately on return if due). Nearby revalidates every
// 4min, station graph every 5min (gates above).
let pollDelayMs = POLL_BASE_MS;
let pollSignature = null;
let pollDueAt = 0;
function nextPollDelay(changed) {
  pollDelayMs = changed ? POLL_BASE_MS
    : Math.min(POLL_MAX_MS, Math.round(pollDelayMs * 1.5));
  return pollDelayMs;
}
function routePollSignature(r) {
  if (!r) return '';
  const pos = r.position || {};
  const next = r.next_stop || {};
  return 'route:' + (r.service_id || '') + '|' + r.delay_minutes
    + '|' + (r.status || '') + '|' + (next.name || '') + '@'
    + (next.expected || '') + '|' + (pos.at_station || '')
    + '|' + ((pos.between || []).join('>'));
}
function boardPollSignature(deps, arrs) {
  const sig = b => ((b && b.services) || []).map(svc =>
    svc.uid + ':' + svc.delay_minutes + ':' + (svc.platform || '')
    + ':' + (svc.status || '')).join(',');
  return 'board:' + sig(deps) + '|' + sig(arrs);
}
function notePollData(sig) {
  if (!sig) return;
  if (pollSignature === null) { pollSignature = sig; return; }
  if (sig !== pollSignature) {
    pollSignature = sig;
    pollDelayMs = POLL_BASE_MS;
    if (pollDueAt - Date.now() > POLL_BASE_MS) {
      schedulePoll(POLL_BASE_MS);
    }
  }
}
function schedulePoll(ms) {
  clearTimeout(refreshTimer);
  pollDueAt = Date.now() + ms;
  refreshTimer = setTimeout(pollTick, ms);
}
function pollTick() {
  if (document.hidden) {
    schedulePoll(15000);
    return false;
  }
  checkAppVersion();
  if (document.getElementById('autoRefresh').checked
      && document.getElementById('pane-live').classList.contains('active')) loadBoard();
  for (const c of ['it', 'be', 'de']) {
    if (document.getElementById(c + 'AutoRefresh').checked
        && document.getElementById('pane-' + c).classList.contains('active')) countryLoadBoard(c);
  }
  if (!replay && document.getElementById('pane-track').classList.contains('active')) {
    if (trackMode === 'train' && trackCurrent) loadRoute(false, true);
    else if (trackMode === 'station' && trackSelected) {
      showStationDetails(trackSelected.country, trackSelected.key,
        trackSelected.name, true);
    }
  }
  schedulePoll(nextPollDelay(false));
  return true;
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && pollDueAt && pollDueAt <= Date.now()) {
    pollTick();
  }
  if (!document.hidden) checkAppVersion();
});
// A tab loaded just before a deploy keeps running the old JS
// (and the old corridor/seeds) while the server serves the new
// build — the live site then "fails" a fix the fixtures pass,
// exactly as the 21:50 verification on 12 Dec 2026 did (the
// deploy landed mid-verification). Check the served shell's
// JS hash against the one this tab loaded, at most every five
// minutes, and offer a reload when they differ. A failed
// check is silent: the banner only appears on a definite
// mismatch. No check when the script was inlined (harness)
// or the hash is unreadable.
const loadedJsHash = (() => {
  try {
    const s = document.querySelector(
      'script[src*="/static/dashboard.js"]');
    const m = s && /[?&]v=([0-9a-f]+)/.exec(s.src);
    return m ? m[1] : null;
  } catch (e) { return null; }
})();
let lastVersionCheckAt = 0;
let versionBannerShown = false;
function checkAppVersion() {
  if (!loadedJsHash || versionBannerShown) return;
  const now = Date.now();
  if (now - lastVersionCheckAt < 300000) return;
  lastVersionCheckAt = now;
  try {
    fetch('/', {cache: 'no-store'}).then(r => r.text()).then(html => {
      const m = /\/static\/dashboard\.js\?v=([0-9a-f]+)/.exec(html);
      if (m && m[1] !== loadedJsHash) {
        versionBannerShown = true;
        const b = document.getElementById('versionBanner');
        if (b) b.style.display = 'block';
      }
    }).catch(() => {});
  } catch (e) { /* never break the poll for a version check */ }
}
schedulePoll(POLL_BASE_MS);
let resizeTimer = null;
let lastResizeWidth = window.innerWidth;
window.addEventListener('resize', () => {
  // Ignore scrollbar appear/disappear width wobble (<24px):
  // diagram height growth toggled the page scrollbar, which
  // resized the container, which re-rendered the diagram at a
  // new height... Milano Centrale jumped in a loop (6 Dec 2026).
  if (Math.abs(window.innerWidth - lastResizeWidth) < 24) return;
  lastResizeWidth = window.innerWidth;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (trackView !== 'line') return;
    if (!document.getElementById('pane-track').classList.contains('active')) return;
    renderTrackView(trackData ? trackData.tracked : null, false,
      trackData ? trackData.others || [] : []);
  }, 200);
});
