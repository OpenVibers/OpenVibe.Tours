'use strict';
/**
 * Offline reading (plan 215): the switch is off by default, and while it is on the worker keeps only public reading
 * pages, answers with the saved copy only when the network fails, and says so with a way back.
 * The worker runs in a vm with a small Cache Storage and the real test server behind fetch.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { boot, check, done } = require('./helpers/boot');
const { stableId } = require('../server/store');

const SW = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'tours-offline-sw.js'), 'utf8');

function fakeCaches() {
    const stores = new Map();
    const key = (k) => (typeof k === 'string' ? k : k.url);
    const open = async (name) => {
        if (!stores.has(name)) {
            const m = new Map();
            stores.set(name, {
                m,
                async match(k) { const r = m.get(key(k)); return r ? r.clone() : undefined; },
                async put(k, res) { m.set(key(k), res.clone()); },
                async delete(k) { return m.delete(key(k)); },
                async keys() { return [...m.keys()].map((url) => ({ url })); },
            });
        }
        return stores.get(name);
    };
    return { stores, open, async delete(name) { return stores.delete(name); }, async keys() { return [...stores.keys()]; } };
}

/** A made-up answer that the worker sees as the site's own (a constructed Response is not "basic"). */
const basic = (body, init) => Object.defineProperty(new Response(body, init), 'type', { value: 'basic' });

/**
 * Load the worker against the server at base. net.online = false makes every fetch fail like a dropped connection;
 * net.answer(url) may answer instead of the server; net.hold(url) keeps a fetch waiting until net.release().
 */
function worker(base) {
    const handlers = {};
    const caches = fakeCaches();
    const waits = [];
    const held = [];
    const net = { online: true, cookie: '', answer: null, hold: null, held, release() { held.splice(0).forEach((go) => go()); } };
    const fetchImpl = async (input, init) => {
        if (!net.online) throw new TypeError('Failed to fetch');
        const url = typeof input === 'string' ? input : input.url;
        if (net.hold && net.hold(url)) await new Promise((go) => held.push(go));
        const made = net.answer && net.answer(url);
        if (made) return made;
        const headers = new Headers(init && init.headers);
        if (net.cookie) headers.set('cookie', net.cookie);
        return fetch(new URL(url, base).href, { headers, redirect: 'manual' });
    };
    const self = {
        location: new URL('/tours-offline-sw.js', base),
        addEventListener: (type, fn) => { handlers[type] = fn; },
        skipWaiting() {}, clients: { claim: async () => {} },
    };
    vm.runInNewContext(SW, { self, caches, fetch: fetchImpl, Headers, Response, URL, console });
    async function request(p, o = {}) {
        let answered = null;
        const event = {
            request: { url: new URL(p, base).href, method: o.method || 'GET', mode: o.mode || 'navigate', headers: new Headers(o.headers || {}) },
            respondWith(pr) { answered = Promise.resolve(pr); },
            waitUntil(pr) { waits.push(Promise.resolve(pr).catch(() => {})); },
        };
        handlers.fetch(event);
        return answered;
    }
    /** Wait for the work a request left running (saving a page and its files). */
    async function idle() { while (waits.length) await waits.shift(); }
    return { request, idle, caches, net };
}

const pages = (w) => (w.caches.stores.get('tours-offline-pages-v1') || { m: new Map() }).m;

(async () => {
    const off = await boot();
    try {
        await check('off by default: no worker route and no switch in the page', async () => {
            assert.strictEqual(off.config.offline, false);
            assert.strictEqual((await off.get('/tours-offline-sw.js')).status, 404);
            assert.ok(!(await off.get('/')).text.includes('name="tours-offline"'));
        });
    } finally { await off.close(); }

    const t = await boot({ env: { TOURS_OFFLINE: 'on' } });
    try {
        await check('on: the worker is served at the root, never cached by the browser, and the page says so', async () => {
            const r = await t.get('/tours-offline-sw.js');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /javascript/);
            assert.strictEqual(r.headers.get('cache-control'), 'no-cache');
            assert.ok((await t.get('/')).text.includes('<meta name="tours-offline" content="on">'));
        });

        const w = worker(t.base);
        await check('online: a public reading page comes from the network and is kept with its hashed files', async () => {
            const res = await w.request('/routes');
            assert.strictEqual(res.status, 200);
            assert.ok(!(await res.text()).includes('You are offline'));
            await w.idle();
            assert.ok(pages(w).has(`${t.base}/routes`));
            const files = [...w.caches.stores.get('tours-offline-files-v1').m.keys()];
            assert.ok(files.some((u) => /\/css\/tours\.css\?v=[0-9a-f]+$/.test(u)), 'the page style is kept');
        });

        await check('a page drawn for a signed-in person is never kept', async () => {
            w.net.cookie = t.signIn(t.network.addUser('offline-reader'));
            const res = await w.request('/cities');
            assert.strictEqual(res.status, 200);
            await w.idle();
            assert.ok(!pages(w).has(`${t.base}/cities`));
            w.net.cookie = '';
        });

        await check('trips, sign-in, the API and writes are left to the browser', async () => {
            assert.strictEqual(await w.request('/trips'), null);
            assert.strictEqual(await w.request('/auth/login'), null);
            assert.strictEqual(await w.request('/api/v1/cities', { mode: 'cors' }), null);
            assert.strictEqual(await w.request('/routes', { method: 'POST' }), null);
        });

        await check('offline: the saved copy answers, says it is saved, and links back to the live page', async () => {
            w.net.online = false;
            const res = await w.request('/routes');
            assert.strictEqual(res.status, 200);
            assert.strictEqual(res.headers.get('cache-control'), 'no-store');
            const html = await res.text();
            assert.match(html, /<main[^>]*>\s*<p class="tr-offline" role="status"><span>You are offline\. This is the copy saved [^<]+\.<\/span> <a href="\/routes">Try again<\/a><\/p>/);
            assert.ok(html.includes('Self-guided routes'), 'the page itself is still there');
            const css = [...w.caches.stores.get('tours-offline-files-v1').m.keys()].find((u) => u.includes('/css/tours.css?v='));
            const file = await w.request(css.slice(t.base.length), { mode: 'no-cors' });
            assert.strictEqual(file.status, 200, 'the style comes from the device');
        });

        await check('offline and not saved: a short page lists what can be read, and a boosted move falls back', async () => {
            const res = await w.request('/city/nowhere');
            assert.strictEqual(res.status, 503);
            const html = await res.text();
            assert.ok(html.includes('<title>You are offline · OpenVibe.Tours</title>'));
            assert.ok(html.includes('This page is not saved on this device. You can read these:'));
            assert.match(html, /<li><a href="\/routes">[^<]+<\/a><\/li>/);
            assert.ok(html.includes('<a class="tr-offline-again" href="/city/nowhere">Try again</a>'));
            await assert.rejects(w.request('/city/nowhere', { mode: 'cors', headers: { 'X-OV-Boost': '1' } }));
            w.net.online = true;
        });

        await check('a slow file never holds the page: the page answers first and its files are kept afterwards', async () => {
            w.caches.stores.delete('tours-offline-files-v1');
            w.net.hold = (u) => /\?v=[0-9a-f]+$/.test(u);
            let first = false;
            const seen = new Promise((ok) => { const was = w.net.held.push.bind(w.net.held); w.net.held.push = (go) => { const n = was(go); ok(); return n; }; });
            try {
                const res = await Promise.race([w.request('/routes'), seen.then(() => new Promise((ok) => setImmediate(() => ok('held'))))]);
                first = res !== 'held';
                assert.ok(first, 'the page waited for a file it does not need to show');
                assert.strictEqual(res.status, 200);
                assert.ok((await res.text()).includes('Self-guided routes'));
            } finally {
                w.net.hold = null;
                delete w.net.held.push;
                w.net.release();
            }
            await w.idle();
            const files = [...w.caches.stores.get('tours-offline-files-v1').m.keys()];
            assert.ok(files.some((u) => /\/css\/tours\.css\?v=[0-9a-f]+$/.test(u)), 'the style is still kept, after the page');
        });

        await check('a withdrawn route: the 404 drops the saved copy, so it is neither shown nor listed offline', async () => {
            const db = t.ctx.s.db;
            const cityId = stableId('cty', 'Q1492');
            await db.exec(`INSERT INTO tours_cities (id, slug, name, country, lat, lon, wikidata_id, source_url, fetched_at)
                VALUES ($1, 'barcelona', 'Barcelona', 'Spain', 41.38, 2.17, 'Q1492', 'https://www.wikidata.org/wiki/Q1492', now())
                ON CONFLICT (id) DO NOTHING`, [cityId]);
            const stop = (n) => ({ title: `Stop ${n}`, note: `Note ${n}.`, lat: 41.38 + n / 1000, lon: 2.17 });
            await t.ctx.store.replaceRoutesForCity(cityId, [{
                key: 'Q1492:offline', slug: 'barcelona-offline', title: 'Barcelona: a walk to withdraw', sourceUrl: 'https://en.wikivoyage.org/wiki/Barcelona',
                distanceM: 1500, durationMin: 25, stops: [stop(1), stop(2), stop(3), stop(4)],
            }]);
            const routeId = stableId('rte', 'Q1492:offline');
            assert.strictEqual((await w.request(`/routes/${routeId}`)).status, 200);
            await w.idle();
            assert.ok(pages(w).has(`${t.base}/routes/${routeId}`), 'kept while it exists');

            await t.ctx.store.replaceRoutesForCity(cityId, []);
            assert.strictEqual((await w.request(`/routes/${routeId}`)).status, 404);
            await w.idle();
            assert.ok(!pages(w).has(`${t.base}/routes/${routeId}`), 'the withdrawn route is not kept');

            w.net.online = false;
            try {
                const res = await w.request(`/routes/${routeId}`);
                assert.strictEqual(res.status, 503);
                const html = await res.text();
                assert.ok(html.includes('This page is not saved on this device.'));
                assert.ok(!html.includes('a walk to withdraw'), 'nor listed among what can be read');
            } finally { w.net.online = true; }
        });

        await check('a saved copy never reloads itself: a Refresh header of the page it was is dropped', async () => {
            const live = await fetch(`${t.base}/routes`);
            const headers = new Headers(live.headers);
            headers.set('refresh', '15');
            w.net.answer = (u) => (u === `${t.base}/routes` ? basic(live.body, { status: 200, headers }) : null);
            try {
                assert.strictEqual((await w.request('/routes')).headers.get('refresh'), '15');
                await w.idle();
            } finally { w.net.answer = null; }
            w.net.online = false;
            try {
                const res = await w.request('/routes');
                assert.strictEqual(res.status, 200);
                assert.ok((await res.text()).includes('class="tr-offline"'));
                assert.strictEqual(res.headers.get('refresh'), null, 'offline, the copy would reload every 15 s');
            } finally { w.net.online = true; }
        });

        await check('the site answers 5xx: the saved copy answers and says the site did not; with no copy, the error stands', async () => {
            for (const status of [500, 502, 503, 504]) {
                w.net.answer = (u) => (u.startsWith(`${t.base}/`) && !u.includes('?v=') ? basic('<h1>Bad gateway</h1>', { status, headers: { 'content-type': 'text/html' } }) : null);
                try {
                    const res = await w.request('/routes');
                    assert.strictEqual(res.status, 200, `the saved copy on ${status}`);
                    const html = await res.text();
                    assert.match(html, new RegExp(`<p class="tr-offline" role="status"><span>OpenVibe\\.Tours did not answer \\(${status}\\)\\. This is the copy saved [^<]+\\.</span> <a href="/routes">Try again</a></p>`));
                    assert.ok(html.includes('Self-guided routes'));
                    assert.ok(pages(w).has(`${t.base}/routes`), 'an error never replaces the copy');
                    const boosted = await w.request('/routes', { mode: 'cors', headers: { 'X-OV-Boost': '1' } });
                    assert.strictEqual(boosted.status, 200, 'a boosted move gets the copy too');
                    const none = await w.request('/city/never-saved');
                    assert.strictEqual(none.status, status, 'no copy: the error page is the answer');
                    assert.ok((await none.text()).includes('Bad gateway'));
                } finally { w.net.answer = null; }
            }
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { process.stderr.write(String((e && e.stack) || e) + '\n'); process.exit(1); });
