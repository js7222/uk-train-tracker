// JS regression runner: every harness-*.js in this directory,
// each in its own process (fresh jsdom + page from app.py).
// Skips gracefully (exit 0, clear message) when jsdom is not
// installed — run `npm install` here once to enable.
const fs = require('fs');
const path = require('path');
const {spawnSync} = require('child_process');

try {
  require.resolve('jsdom');
} catch (e) {
  console.log('SKIP js harnesses: jsdom not installed '
    + '(cd tests/js && npm install)');
  process.exit(0);
}
const only = process.argv[2];
const files = fs.readdirSync(__dirname)
  .filter(f => f.startsWith('harness-') && f.endsWith('.js'))
  .filter(f => !only || f.includes(only))
  .sort();
let failed = 0;
for (const f of files) {
  console.log('== ' + f);
  const res = spawnSync(process.execPath, [path.join(__dirname, f)],
    {stdio: 'inherit', timeout: 180000});
  if (res.status !== 0) {
    failed++;
    console.log('FAIL ' + f + ' (exit ' + res.status + ')');
  }
}
console.log('js harnesses: ' + (files.length - failed) + '/'
  + files.length + ' files passed');
process.exit(failed ? 1 : 0);
