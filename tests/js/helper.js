// Shared jsdom harness helper. The page under test is extracted
// fresh from app.py's DASHBOARD_HTML on every run, so the JS
// regression tests always exercise the committed frontend —
// never a stale snapshot (the old /tmp harnesses loaded a
// page.html copy that silently aged).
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
  // Evaluate the Python string literal properly (escapes and
  // all) instead of slicing raw source, which corrupts \' etc.
  const {execFileSync} = require('child_process');
  const appPy = path.join(__dirname, '..', '..', 'app.py');
  const code = 'import ast,sys;'
    + 'tree=ast.parse(open(sys.argv[1]).read());'
    + '[sys.stdout.write(ast.literal_eval(n.value))'
    + ' for n in tree.body if isinstance(n,ast.Assign)'
    + ' and any(getattr(t,"id","")=="DASHBOARD_HTML"'
    + ' for t in n.targets)]';
  const html = execFileSync('python3', ['-W', 'ignore', '-c', code, appPy],
    {encoding: 'utf8', maxBuffer: 8 * 1024 * 1024});
  if (!html.includes('trackLineInner')) {
    throw new Error('DASHBOARD_HTML extraction failed');
  }
  return html;
}

function loadPage({fetch: fetchStub, hash, width}) {
  const {JSDOM} = require('jsdom');
  let html = dashboardHtml();
  const leaflet = fs.readFileSync(
    path.join(__dirname, 'vendor', 'leaflet.js'), 'utf8');
  html = html.replace(/<script src="https:[^"]*leaflet[^"]*"><\/script>/,
    () => '<script>' + leaflet.replace(/<\/script>/g, '<\\/script>')
      + '</script>');
  html = html.replace(/<link[^>]*leaflet[^>]*>/, '');
  const dom = new JSDOM(html, {
    url: 'http://localhost/' + (hash || ''),
    runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      window.fetch = fetchStub;
      window.HTMLCanvasElement.prototype.getContext = () => null;
      Object.defineProperty(window.HTMLElement.prototype, 'clientWidth',
        {get() { return width || 800; }});
      Object.defineProperty(window.HTMLElement.prototype, 'clientHeight',
        {get() { return 600; }});
      window.matchMedia = window.matchMedia
        || (() => ({matches: false, addEventListener() {},
          removeEventListener() {}}));
      window.scrollTo = () => {};
      if (!window.CSS) window.CSS = {escape: s => s};
    }});
  return dom;
}
module.exports = {loadPage, check, summary, sleep, dashboardHtml};
