'use strict';
/**
 * The few things Tours' real-Chrome tests do on top of openvibe-shared/browser-harness: decide whether a browser runs
 * (OV_SKIP_BROWSER=1 skips on purpose, OV_REQUIRE_BROWSER=1 makes any skip an error, else no Chrome skips) and
 * start one that reaches nothing but this machine. The shared CI job's require-chrome sets OV_REQUIRE_CHROME=1, which
 * counts the same. No library is loaded from anyone's own folder: Chrome is CHROME_BIN or the usual paths.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');

const say = (s) => fs.writeSync(1, s + '\n');
const required = () => process.env.OV_REQUIRE_BROWSER === '1' || process.env.OV_REQUIRE_CHROME === '1';

/**
 * Why no browser runs here ('' when one does), and whether that is an error. Every browser test asks this one question
 * (needChrome below, home-search-art's motion check): a required browser is never skipped, OV_SKIP_BROWSER=1 included,
 * as the shared CI job's OV_REQUIRE_CHROME=1 means ("fail skipped Chrome tests").
 */
function noBrowser() {
    const why = process.env.OV_SKIP_BROWSER === '1' ? 'OV_SKIP_BROWSER=1' : h.findChrome() ? '' : 'no Chrome; set CHROME_BIN';
    return { why, error: !!why && required() };
}

/** Exits now when no browser is to run: 0 for a skip, 1 when a browser is required and none runs. */
function needChrome(name) {
    const { why, error } = noBrowser();
    if (!why) return;
    if (error) { fs.writeSync(2, `${name}: a browser is required (OV_REQUIRE_BROWSER=1) and none runs (${why})\n`); process.exit(1); }
    say(`${name}: skipped (${why})`);
    process.exit(0);
}

/**
 * What the harness recorded that means the page is broken: a script the CSP refused, or any uncaught exception (the
 * harness records a SyntaxError as "SyntaxError: …", never "Uncaught SyntaxError"). A failed request to a host this
 * browser cannot reach is not one.
 */
const CSP_REFUSED = /Content Security Policy|Refused to (?:load|execute|apply)/i;
const broken = (errors) => errors.filter((e) => e.source === 'exception' || CSP_REFUSED.test(e.text)).map((e) => e.text);

/** Headless Chrome in a temporary profile; every host but this machine fails to resolve. close() removes the profile. */
async function start() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tours-chrome-'));
    const b = await h.launch({ tmpDir, args: ['--no-proxy-server', '--disable-dev-shm-usage', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'] });
    const close = b.close;
    b.close = async () => { await close(); fs.rmSync(tmpDir, { recursive: true, force: true }); };
    return b;
}

/** Waits for the expression to be truthy in the page and answers its value. */
async function until(p, expression, { timeout = 15000, why = expression } = {}) {
    return h.eventually(async () => {
        const v = await p.evaluate(expression);
        if (!v) throw new Error(`never became true: ${why}`);
        return v;
    }, { timeout });
}

const setCookie = (p, name, value, url) => p.send('Network.setCookie', { name, value, url, path: '/' });

module.exports = { noBrowser, needChrome, broken, start, until, setCookie, say };
