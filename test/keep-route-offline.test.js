'use strict';
/**
 * Keep a route for offline (plan 228): the switch is off by default; while it is on, a route page offers the button,
 * and the worker keeps that route's public page and its stops' licensed audio only when asked, answers with them when
 * the network fails (audio by range, so the player can seek), says how many files it kept, and drops them on request.
 * The worker runs in a vm with a small Cache Storage and the real test server behind fetch.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { boot, check, done } = require('./helpers/boot');
const { stableId } = require('../server/store');

const SW = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'tours-route-keep-sw.js'), 'utf8');
const SHARED = 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Alfama_walk.ogg';
const NO_CORS = 'https://audio.example.org/belem.mp3';
const BYTES = Buffer.from('OggS-narration-bytes-0123456789');
const ODD = 'https://cdn.example.net/narration/oops.mp3';      // answers 200 with an HTML page, CORS allowed
const HUGE = 'https://big.example.net/narration/huge.ogg';     // streams 60 MiB with no Content-Length
const STALL = 'https://slow.example.net/narration/stall.mp3';  // takes the request and never answers
const MIB = 1024 * 1024;
const audio = (url) => ({ url, sourceUrl: 'https://commons.wikimedia.org/wiki/File:Alfama_walk.ogg', licence: 'CC BY-SA 4.0', credit: 'Ana Guide', transcript: 'Below the castle walls.' });

function fakeCaches() {
    const stores = new Map();
    const fail = { put: null };   // fail.put(key) true: the device is full
    const key = (k) => (typeof k === 'string' ? k : k.url);
    return {
        stores, fail,
        async open(name) {
            if (!stores.has(name)) {
                const m = new Map();
                stores.set(name, {
                    m,
                    async match(k) { const r = m.get(key(k)); return r ? r.clone() : undefined; },
                    async put(k, res) {
                        if (fail.put && fail.put(key(k))) throw new Error('QuotaExceededError');
                        m.set(key(k), res.clone());
                    },
                });
            }
            return stores.get(name);
        },
        async has(name) { return stores.has(name); },
        async delete(name) { return stores.delete(name); },
        async keys() { return [...stores.keys()]; },
    };
}

/** The worker against the server at base. A shared host answers with CORS; any other host refuses, as a browser would. */
function worker(base) {
    const handlers = {};
    const caches = fakeCaches();
    const net = { online: true, cookie: '', status: 0, pulled: 0, stalled: null };
    let stallStarted;
    net.stalled = new Promise((resolve) => { stallStarted = resolve; });
    const timers = new Map();
    let timerId = 0;
    const fetchImpl = async (input, init = {}) => {
        if (!net.online) throw new TypeError('Failed to fetch');
        const url = typeof input === 'string' ? input : input.url;
        if (url.startsWith('https://upload.wikimedia.org/')) return new Response(BYTES, { headers: { 'content-type': 'audio/ogg' } });
        if (url === ODD) return new Response('<!doctype html><title>Sign in to continue</title>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
        if (url === HUGE) {
            const chunk = new Uint8Array(MIB);
            return new Response(new ReadableStream({
                pull(c) { if (net.pulled >= 60) { c.close(); return; } net.pulled += 1; c.enqueue(chunk); },
            }), { headers: { 'content-type': 'audio/ogg' } });
        }
        if (url === STALL) {
            stallStarted();
            return new Promise((_resolve, reject) => {
                if (init.signal) init.signal.addEventListener('abort', () => reject(new Error('aborted')));
            });
        }
        if (net.status && url.startsWith(base)) return new Response('<!doctype html><title>Bad gateway</title>', { status: net.status, headers: { 'content-type': 'text/html' } });
        if (!url.startsWith(base)) throw new TypeError('Failed to fetch (CORS)');
        const headers = new Headers(typeof input === 'string' ? init.headers : input.headers);
        if (net.cookie && init.credentials !== 'omit') headers.set('cookie', net.cookie);
        return fetch(url, { headers, redirect: 'manual' });
    };
    const self = {
        location: new URL('/routes/keep-sw.js', base),
        addEventListener: (type, fn) => { handlers[type] = fn; },
        skipWaiting() {}, clients: { claim: async () => {} },
    };
    // Timers are the test's: fire() runs every one that is waiting, as if that much time had passed.
    const setTimeout = (fn) => { timerId += 1; timers.set(timerId, fn); return timerId; };
    const clearTimeout = (n) => { timers.delete(n); };
    const fire = () => { const due = [...timers.values()]; timers.clear(); due.forEach((fn) => fn()); return due.length; };
    vm.runInNewContext(SW, { self, caches, fetch: fetchImpl, Headers, Response, URL, Blob, AbortController, setTimeout, clearTimeout, console });
    const later = [];
    function request(url, o = {}) {
        let answered = null;
        handlers.fetch({
            request: { url: new URL(url, base).href, method: 'GET', mode: o.mode || 'navigate', headers: new Headers(o.headers || {}) },
            respondWith(p) { answered = Promise.resolve(p); },
            waitUntil(p) { later.push(p); },
        });
        return answered;
    }
    const settle = () => Promise.all(later.splice(0));
    function start(msg) {
        let reply; let job = Promise.resolve();
        handlers.message({ data: msg, ports: [{ postMessage: (m) => { reply = JSON.parse(JSON.stringify(m)); } }], waitUntil(p) { job = p; } });
        return job.then(() => reply);
    }
    const ask = (msg) => start(msg);
    return { request, ask, start, caches, net, fire, settle };
}

(async () => {
    const off = await boot();
    try {
        await check('off by default: no worker, no switch in the page, no button', async () => {
            assert.strictEqual(off.config.offlineRoutes, false);
            const sw = await off.get('/routes/keep-sw.js');
            assert.notStrictEqual(sw.status, 200);
            assert.doesNotMatch(String(sw.headers.get('content-type')), /javascript/);
            const home = (await off.get('/')).text;
            assert.ok(!home.includes('tours-keep-routes'));
        });
    } finally { await off.close(); }

    const t = await boot({ env: { TOURS_OFFLINE_ROUTES: 'on' } });
    try {
        const db = t.ctx.s.db;
        const cityId = stableId('cty', 'Q597');
        await db.exec(`INSERT INTO tours_cities (id, slug, name, country, lat, lon, wikidata_id, source_url, fetched_at)
            VALUES ($1, 'lisbon', 'Lisbon', 'Portugal', 38.72, -9.13, 'Q597', 'https://www.wikidata.org/wiki/Q597', now())
            ON CONFLICT (id) DO NOTHING`, [cityId]);
        const stop = (n, extra) => ({ title: `Stop ${n}`, note: `Note ${n}.`, lat: 38.71 + n / 1000, lon: -9.13, ...extra });
        const walk = (key, title, stops) => ({ key, slug: key.toLowerCase().replace(/[^a-z0-9]+/g, '-'), title, sourceUrl: 'https://en.wikivoyage.org/wiki/Lisbon', distanceM: 1200, durationMin: 20, stops });
        await t.ctx.store.replaceRoutesForCity(cityId, [
            walk('Q597:keep', 'Lisbon: a walk to keep', [stop(1, { audio: audio(SHARED) }), stop(2, { audio: audio(NO_CORS) }), stop(3), stop(4, { audio: { ...audio(SHARED), licence: 'CC BY-NC 4.0' } })]),
            walk('Q597:other', 'Lisbon: another walk', [stop(5), stop(6), stop(7), stop(8)]),
            walk('Q597:odd', 'Lisbon: a walk whose host answers a page', [stop(9, { audio: audio(ODD) }), stop(10), stop(11), stop(12)]),
            walk('Q597:huge', 'Lisbon: a walk with a huge file', [stop(13, { audio: audio(HUGE) }), stop(14), stop(15), stop(16)]),
            walk('Q597:stall', 'Lisbon: a walk with a silent host', [stop(17, { audio: audio(SHARED) }), stop(18, { audio: audio(STALL) }), stop(19), stop(20)]),
            walk('Q597:full', 'Lisbon: a walk on a full device', [stop(21, { audio: audio(SHARED) }), stop(22), stop(23), stop(24)]),
        ]);
        const keepId = stableId('rte', 'Q597:keep');
        const otherId = stableId('rte', 'Q597:other');
        const oddId = stableId('rte', 'Q597:odd');
        const hugeId = stableId('rte', 'Q597:huge');
        const stallId = stableId('rte', 'Q597:stall');
        const fullId = stableId('rte', 'Q597:full');
        const CSS = /\/css\/tours\.css\?v=[0-9a-f]+$/;

        await check('on: the worker is served at /routes/ with its own narrow CSP, and the route page offers the button', async () => {
            const sw = await t.get('/routes/keep-sw.js');
            assert.strictEqual(sw.status, 200);
            assert.match(sw.headers.get('content-type'), /javascript/);
            assert.strictEqual(sw.headers.get('cache-control'), 'no-cache');
            assert.strictEqual(sw.headers.get('content-security-policy'), "default-src 'none'; connect-src 'self' https:");
            const page = await t.get(`/routes/${keepId}`);
            assert.ok(page.text.includes('<meta name="tours-keep-routes" content="on">'));
            assert.ok(page.text.includes(`<section class="tr-keep" id="tr-keep" data-route="${keepId}" hidden>`), 'hidden until the script finds a worker');
            assert.match(page.text, /<button class="tr-btn tr-btn-quiet" type="button" data-keep-act>Keep this route for offline<\/button>/);
            assert.match(page.headers.get('content-security-policy'), /media-src 'self' https:/, 'a stop\'s narration may play from its host');
        });

        const w = worker(t.base);
        await check('nothing is kept until a person asks', async () => {
            assert.deepStrictEqual(await w.ask({ type: 'status', route: keepId }), { ok: true, kept: false });
            const res = await w.request(`/routes/${keepId}`);
            assert.strictEqual(res.status, 200);
            assert.strictEqual(w.caches.stores.size, 0);
            assert.deepStrictEqual(await w.ask({ type: 'keep', route: '../trips/x' }), { ok: false });
        });

        await check('keep: the public page, its style, and the licensed audio its host shares; the count is honest', async () => {
            w.net.cookie = t.signIn(t.network.addUser('walker'));
            const r = await w.ask({ type: 'keep', route: keepId });
            assert.strictEqual(r.ok, true);
            assert.strictEqual(r.kept, true);
            assert.deepStrictEqual(r.audio, { saved: 1, total: 2 }, 'the NC stop is not listed; the no-CORS host is not kept');
            const kept = w.caches.stores.get(`tours-route-${keepId}-v1`).m;
            assert.ok(kept.has(SHARED));
            assert.ok(!kept.has(NO_CORS));
            assert.ok([...kept.keys()].some((u) => /\/css\/tours\.css\?v=[0-9a-f]+$/.test(u)), 'the page style is kept');
            const html = await kept.get(`${t.base}/routes/${keepId}`).clone().text();
            assert.ok(!html.includes('Signed in as'), 'kept without cookies: nothing personal on the device');
            assert.strictEqual((await w.ask({ type: 'status', route: keepId })).audio.saved, 1);
        });

        await check('a page drawn for a signed-in person never replaces the kept copy', async () => {
            const res = await w.request(`/routes/${keepId}`);
            assert.ok((await res.text()).includes('Signed in as'));
            const html = await w.caches.stores.get(`tours-route-${keepId}-v1`).m.get(`${t.base}/routes/${keepId}`).clone().text();
            assert.ok(!html.includes('Signed in as'));
        });

        await check('Tours answering 5xx: the kept copy answers and says why; a route nobody kept gets the error', async () => {
            w.net.cookie = '';
            w.net.status = 502;
            try {
                const res = await w.request(`/routes/${keepId}`);
                assert.strictEqual(res.status, 200);
                const html = await res.text();
                assert.match(html, /<p class="tr-keep-offline" role="status">OpenVibe\.Tours could not be reached\. This is the copy kept on this device on /);
                assert.ok(html.includes('Below the castle walls.'));
                assert.strictEqual((await w.request(`/routes/${otherId}`)).status, 502);
            } finally { w.net.status = 0; }
        });

        await check('after a deploy, the refreshed kept copy keeps the styles and scripts it now names', async () => {
            const kept = w.caches.stores.get(`tours-route-${keepId}-v1`).m;
            const css = [...kept.keys()].find((u) => CSS.test(u));
            const before = css.replace(/\?v=[0-9a-f]+$/, '?v=00000000');   // kept under the previous release
            kept.set(before, kept.get(css));
            kept.delete(css);
            const res = await w.request(`/routes/${keepId}`);
            assert.strictEqual(res.status, 200);
            await res.text();
            await w.settle();
            assert.ok(kept.has(css), 'the style the refreshed page names is on the device');
        });

        await check('offline: the kept page says so, and the audio plays from the device, by range', async () => {
            w.net.online = false;
            const res = await w.request(`/routes/${keepId}`);
            assert.strictEqual(res.status, 200);
            const html = await res.text();
            assert.match(html, /<main [^>]*><p class="tr-keep-offline" role="status">You are offline\. This is the copy kept on this device on /);
            assert.ok(html.includes('Below the castle walls.'), 'the text version is in the copy');
            const whole = await w.request(SHARED, { mode: 'no-cors' });
            assert.strictEqual(whole.status, 200);
            assert.deepStrictEqual(Buffer.from(await whole.arrayBuffer()), BYTES);
            const part = await w.request(SHARED, { mode: 'no-cors', headers: { range: 'bytes=4-7' } });
            assert.strictEqual(part.status, 206);
            assert.strictEqual(part.headers.get('content-range'), `bytes 4-7/${BYTES.length}`);
            assert.strictEqual(Buffer.from(await part.arrayBuffer()).toString(), BYTES.subarray(4, 8).toString());
            assert.strictEqual((await w.request(SHARED, { mode: 'no-cors', headers: { range: 'bytes=999-' } })).status, 416);
            await assert.rejects(w.request(`/routes/${otherId}`), /Failed to fetch/, 'a route nobody kept is not invented');
            await assert.rejects(w.request(NO_CORS, { mode: 'no-cors' }), /Failed to fetch/);
        });

        await check('remove: the route leaves the device', async () => {
            assert.deepStrictEqual(await w.ask({ type: 'forget', route: keepId }), { ok: true, kept: false, left: 0 });
            assert.strictEqual(w.caches.stores.size, 0);
            await assert.rejects(w.request(`/routes/${keepId}`), /Failed to fetch/);
            assert.deepStrictEqual(await w.ask({ type: 'status', route: keepId }), { ok: true, kept: false });
        });

        await check('a host that answers a web page instead of audio: not kept, not counted', async () => {
            const v = worker(t.base);
            const r = await v.ask({ type: 'keep', route: oddId });
            assert.strictEqual(r.ok, true);
            assert.deepStrictEqual(r.audio, { saved: 0, total: 1 });
            assert.ok(!v.caches.stores.get(`tours-route-${oddId}-v1`).m.has(ODD));
        });

        await check('a huge file with no Content-Length: reading stops at the limit, not at the end', async () => {
            const v = worker(t.base);
            const r = await v.ask({ type: 'keep', route: hugeId });
            assert.deepStrictEqual(r.audio, { saved: 0, total: 1 });
            // 51 MiB passes the limit; the stream may have one more part queued ahead of the reader.
            assert.ok(v.net.pulled <= 52, `read ${v.net.pulled} MiB of a 60 MiB file over a 50 MB limit`);
        });

        await check('a host that never answers: the wait ends, the other files are kept and the count says so', async () => {
            const v = worker(t.base);
            const job = v.start({ type: 'keep', route: stallId });
            await v.net.stalled;
            assert.ok(v.fire() > 0, 'the worker waits for a silent host with a deadline');
            const r = await job;
            assert.strictEqual(r.ok, true);
            assert.deepStrictEqual(r.audio, { saved: 1, total: 2 });
        });

        await check('a full device: a keep that fails leaves nothing behind, and a half-written copy is never served', async () => {
            const v = worker(t.base);
            v.caches.fail.put = (k) => k.endsWith('/kept.json');
            assert.deepStrictEqual(await v.ask({ type: 'keep', route: fullId }), { ok: false });
            assert.ok(!v.caches.stores.has(`tours-route-${fullId}-v1`), 'the page and audio it wrote are dropped');
            v.caches.fail.put = null;
            // A worker stopped mid-keep leaves a page with no record that it was kept: never answer with it.
            const half = await v.caches.open(`tours-route-${otherId}-v1`);
            await half.put(`${t.base}/routes/${otherId}`, new Response((await t.get(`/routes/${otherId}`)).text, { headers: { 'content-type': 'text/html' } }));
            v.net.online = false;
            await assert.rejects(v.request(`/routes/${fullId}`), /Failed to fetch/);
            await assert.rejects(v.request(`/routes/${otherId}`), /Failed to fetch/);
            assert.deepStrictEqual(await v.ask({ type: 'status', route: otherId }), { ok: true, kept: false });
        });
    } finally {
        await t.close();
    }
    done();
})();
