'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { assertNoHomeLoads } = require('openvibe-shared/home-paths');

// openvibe-shared counts a script its tokenizer cannot read as "not JavaScript" and passes it, home loads and all.
// Node runs some of those (an async function expression divided on the next line), so here an unread script fails.
function check(dir) {
    const r = assertNoHomeLoads(dir);
    assert.deepEqual(r.unreadable, [], 'a test script the home-path guard could not read, so nothing in it was checked:\n'
        + r.unreadable.join('\n'));
    return r;
}

// A script Node runs whose home load the tokenizer never sees must fail the check, not pass it.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tours-home-paths-'));
try {
    const dir = path.join(tmp, 'test');
    fs.mkdirSync(dir);
    const home = ['', 'home', 'dev', 'work', 'Other', 'node_modules', 'lib'].join('/');
    fs.writeFileSync(path.join(dir, 'unread.test.js'),
        `'use strict';\nconst later = async function () {}\n/2/1;\nconst lib = require(${JSON.stringify(home)});\n`);
    assert.throws(() => check(dir), /could not read[\s\S]*test\/unread\.test\.js/, 'an unread script fails the guard');
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}

check(__dirname);
