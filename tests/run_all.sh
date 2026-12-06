#!/bin/sh
# Single CI-ready entry point: Python unit tests (stdlib only,
# no network — upstreams stubbed) + JS jsdom harnesses
# (skipped with a message if jsdom is not installed).
set -e
cd "$(dirname "$0")/.."
echo "== python unit tests"
python3 -W ignore -m unittest discover -s tests -v
echo "== js harnesses"
if command -v node >/dev/null 2>&1; then
  node tests/js/run.js
else
  echo "SKIP js harnesses: node not found"
fi
echo "ALL TESTS PASSED"
