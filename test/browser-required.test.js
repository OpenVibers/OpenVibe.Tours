'use strict';
// Every browser test makes one decision (test/helpers/chrome.js noBrowser): with no Chrome, or OV_SKIP_BROWSER=1, it
// skips green, unless a browser is required (OV_REQUIRE_BROWSER=1, or the shared CI job's OV_REQUIRE_CHROME=1): then any
// skip is a failure, OV_SKIP_BROWSER=1 included. Each real browser test file is started with a Chrome that cannot be
// found (fixtures/no-chrome.js) and its exit code is judged; none of them reaches a browser or a database here.
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const NO_CHROME = path.join(__dirname, 'fixtures', 'no-chrome.js');
const FILES = ['share-gate-chrome.test.js', 'home-search-art.test.js'];
const base = Object.fromEntries(Object.entries(process.env)
    .filter(([k]) => !['OV_SKIP_BROWSER', 'OV_REQUIRE_BROWSER', 'OV_REQUIRE_CHROME', 'CHROME_BIN', 'NODE_OPTIONS'].includes(k)));

function runFile(file, env) {
    const r = spawnSync(process.execPath, ['-r', NO_CHROME, path.join(__dirname, file)], { env: { ...base, ...env }, encoding: 'utf8', timeout: 60000 });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const cases = [
    [{}, 0, /skipped \(no Chrome/],
    [{ OV_SKIP_BROWSER: '1' }, 0, /skipped \(OV_SKIP_BROWSER=1\)/],
    [{ OV_REQUIRE_BROWSER: '1' }, 1, /browser is required|requires Chrome/],
    [{ OV_REQUIRE_CHROME: '1' }, 1, /browser is required|requires Chrome/],
    [{ OV_REQUIRE_BROWSER: '1', OV_SKIP_BROWSER: '1' }, 1, /OV_SKIP_BROWSER=1/],
    [{ OV_REQUIRE_CHROME: '1', OV_SKIP_BROWSER: '1' }, 1, /OV_SKIP_BROWSER=1/],
];
for (const file of FILES) {
    for (const [env, code, says] of cases) {
        const r = runFile(file, env);
        const label = `${file} with ${JSON.stringify(env)} and no Chrome`;
        assert.equal(r.code, code, `${label}: exit ${code}, got ${r.code}\n${r.out}`);
        assert.match(r.out, says, `${label}: says why\n${r.out}`);
    }
}
console.log(`browser tests: ${FILES.length} files × ${cases.length} settings, a required browser is never skipped`);
