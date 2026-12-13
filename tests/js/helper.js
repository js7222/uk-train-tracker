// Shared jsdom harness helper. The page under test is assembled
// fresh from static/dashboard.html + static/dashboard.js on every
// run, so the JS regression tests always exercise the committed
// frontend — never a stale snapshot (the old /tmp harnesses loaded
// a page.html copy that silently aged, and the pre-extraction
// helper parsed app.py's DASHBOARD_HTML, which no longer exists).
const fs = require('fs');
const path = require('path');

let failures = 0, checks = 0;
function check(name, ok, extra) {
  checks++;
  console.log((ok ? '  ok ' : '  FAIL ') + name
    + (ok ? '' : ' :: ' + (extra || '')));
  if (!ok) failures++;
}
function summary(label) {
  console.log(label + ': ' + (checks - failures) + '/' + checks
    + ' passed');
  if (failures) process.exitCode = 1;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function dashboardHtml() {
  // Shell + script from static/, with the asset cache-buster
  // resolved the same way app.py does (SHA-256 of css+js).
  const crypto = require('crypto');
  const root = path.join(__dirname, '..', '..');
  const css = fs.readFileSync(path.join(root, 'static', 'dashboard.css'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'static', 'dashboard.js'), 'utf8');
  const digest = crypto.createHash('sha256')
    .update(css).update(js).digest('hex').slice(0, 10);
  let html = fs.readFileSync(
    path.join(root, 'static', 'dashboard.html'), 'utf8');
  html = html.replace(/__ASSET_V__/g, digest);
  if (!html.includes('trackLineInner') || !js.includes('trackLineInner')) {
    throw new Error('static dashboard extraction failed');
  }
  return html;
}

function loadPage({fetch: fetchStub, hash, width, height,
  sessionStorageSeed}) {
  const {JSDOM} = require('jsdom');
  let html = dashboardHtml();
  const leaflet = fs.readFileSync(
    path.join(__dirname, 'vendor', 'leaflet.js'), 'utf8');
  html = html.replace(/<script src="https:[^"]*leaflet[^"]*"><\/script>/,
    () => '<script>' + leaflet.replace(/<\/script>/g, '<\\/script>')
      + '</script>');
  html = html.replace(/<link[^>]*leaflet[^>]*>/, '');
  // jsdom does not fetch external scripts: inline the dashboard
  // JS (same file the server serves at /static/dashboard.js).
  const js = fs.readFileSync(
    path.join(__dirname, '..', '..', 'static', 'dashboard.js'), 'utf8');
  html = html.replace(
    /<script src="\/static\/dashboard\.js[^"]*"><\/script>/,
    () => '<script>' + js.replace(/<\/script>/g, '<\\/script>')
      + '</script>');
  const dom = new JSDOM(html, {
    url: 'http://localhost/' + (hash || ''),
    runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      window.fetch = fetchStub;
      // Pre-seed sessionStorage before the page script runs
      // (a tab that cached an older dots dataset, or a stale
      // board) — the page reads it during init.
      if (sessionStorageSeed) {
        for (const [k, v] of Object.entries(sessionStorageSeed)) {
          try { window.sessionStorage.setItem(k, v); } catch (e) {}
        }
      }
      window.HTMLCanvasElement.prototype.getContext = () => null;
      Object.defineProperty(window.HTMLElement.prototype, 'clientWidth',
        {get() { return width || 800; }});
      Object.defineProperty(window.HTMLElement.prototype, 'clientHeight',
        // Phone viewports are much shorter than a desktop map:
        // a 390px-wide phone map is ~420px tall, and the
        // numbered-stop spread collapses there while it fits at
        // 600px (Bedford->Brighton, 12 Dec 2026: stops 21/22/23
        // stacked on one point). Harnesses must be able to run
        // at phone height, so the height is a load option.
        {get() { return height || 600; }});
      window.matchMedia = window.matchMedia
        || (() => ({matches: false, addEventListener() {},
          removeEventListener() {}}));
      window.scrollTo = () => {};
      if (!window.CSS) window.CSS = {escape: s => s};
    }});
  return dom;
}
module.exports = {loadPage, check, summary, sleep, dashboardHtml};
