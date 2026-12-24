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
const SW_ON = /<meta name="tours-offline" content="on">/;
const TOURS_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'tours.js'), 'utf8');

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
    const registration = { unregistered: 0, async unregister() { registration.unregistered++; return true; } };
    const self = {
        location: new URL('/tours-offline-sw.js', base),
        addEventListener: (type, fn) => { handlers[type] = fn; },
        skipWaiting() {}, clients: { claim: async () => {} }, registration,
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
    /** A message from a page, as tours.js sends it; returns the work it started. */
    function message(data) {
        let work = Promise.resolve();
        handlers.message({ data, waitUntil(pr) { work = Promise.resolve(pr).catch(() => {}); waits.push(work); } });
        return work;
    }
    /** Wait for the work a request left running (saving a page and its files). */
    async function idle() { while (waits.length) await waits.shift(); }
    return { request, message, idle, waits, caches, net, registration };
}

/** Run public/js/tours.js once after the load, with the switch as given and these registrations and caches. */
async function runToursJs({ on, regs, caches, controller = null }) {
    const navigator = { serviceWorker: { controller, getRegistrations: async () => regs, register: async () => ({}), ready: Promise.resolve({}) } };
    const document = {
        readyState: 'complete', getElementById: () => null, addEventListener() {},
        querySelector: (sel) => (on && sel === 'meta[name="tours-offline"]' ? { getAttribute: () => 'on' } : null),
    };
    const window = { isSecureContext: true, caches, addEventListener() {} };
    vm.runInNewContext(TOURS_JS, { window, document, navigator, caches, location: { pathname: '/routes', search: '' }, URL });
    for (let i = 0; i < 5; i++) await new Promise((ok) => setImmediate(ok));
}
const sw = (script) => ({ scriptURL: `https://openvibe.tours${script}`, posted: [], postMessage(m) { this.posted.push(m); } });
const reg = (script) => ({ active: sw(script), unregistered: 0, unregister() { this.unregistered++; return Promise.resolve(true); } });

const pages = (w) => (w.caches.stores.get('tours-offline-pages-v1') || { m: new Map() }).m;

(async () => {
    const off = await boot();
    try {
        await check('off by default: no worker route and no switch in the page', async () => {
            assert.strictEqual(off.config.offline, false);
            assert.strictEqual((await off.get('/tours-offline-sw.js')).status, 404);
            assert.ok(!(await off.get('/')).text.includes('name="tours-offline"'));
        });

        await check('switched off: a worker still in a tab keeps nothing, drops its copies and unregisters itself', async () => {
            // tours.js unregistered it, but the tab it was in stays its client: every boosted move still goes through it.
            const w = worker(off.base);
            await (await w.caches.open('tours-offline-pages-v1')).put(`${off.base}/cities`, new Response('<main>old</main>'));
            const res = await w.request('/routes', { mode: 'cors', headers: { 'X-OV-Boost': '1' } });
            assert.strictEqual(res.status, 200);
            await w.idle();
            assert.deepStrictEqual([...w.caches.stores.keys()], [], 'nothing saved, nothing left');
            assert.strictEqual(w.registration.unregistered, 1);
        });

        await check('switched off: tours.js drops the copies even when no registration is left to find them by', async () => {
            const caches = fakeCaches();
            await (await caches.open('tours-offline-pages-v1')).put('https://openvibe.tours/routes', new Response('x'));
            await (await caches.open('tours-offline-files-v1')).put('https://openvibe.tours/css/tours.css?v=0123456789', new Response('x'));
            await caches.open('another-site-cache');
            await runToursJs({ on: false, regs: [], caches });
            assert.deepStrictEqual([...caches.stores.keys()], ['another-site-cache']);

            const mine = reg('/tours-offline-sw.js');
            const shared = reg('/openvibe-sw.js');
            await runToursJs({ on: false, regs: [mine, shared], caches });
            assert.strictEqual(mine.unregistered, 1, 'the offline worker goes');
            assert.strictEqual(shared.unregistered, 0, "the shared worker (push) is not Tours' to remove");
            assert.strictEqual(JSON.stringify(mine.active.posted), '[{"type":"forget"}]', 'the offline worker is told, so a save it is still making is dropped');
            assert.deepStrictEqual(shared.active.posted, [], 'the shared worker is not told');

            // A worker tours.js already unregistered still controls this tab and is listed nowhere: it is told too.
            const left = sw('/tours-offline-sw.js');
            await runToursJs({ on: false, regs: [], caches, controller: left });
            assert.strictEqual(JSON.stringify(left.posted), '[{"type":"forget"}]');

            const kept = fakeCaches();
            await kept.open('tours-offline-pages-v1');
            await runToursJs({ on: true, regs: [], caches: kept });
            assert.deepStrictEqual([...kept.stores.keys()], ['tours-offline-pages-v1'], 'switched on, the copies stay');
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

        await check('late or twice: a copy still being read when the site says the route is gone is not saved after all', async () => {
            const cityId = stableId('cty', 'Q1492');
            const stop = (n) => ({ title: `Stop ${n}`, note: `Note ${n}.`, lat: 41.38 + n / 1000, lon: 2.17 });
            const route = { key: 'Q1492:late', slug: 'barcelona-late', title: 'Barcelona: a walk read late', sourceUrl: 'https://en.wikivoyage.org/wiki/Barcelona', distanceM: 1500, durationMin: 25, stops: [stop(1), stop(2), stop(3), stop(4)] };
            await t.ctx.store.replaceRoutesForCity(cityId, [route]);
            const routeId = stableId('rte', 'Q1492:late');
            const live = await fetch(`${t.base}/routes/${routeId}`);
            const html = await live.text();
            assert.ok(html.includes('a walk read late'));
            // The first answer's body comes slowly (a weak connection): the page is answered, its copy is still being read.
            let body;
            const slow = new ReadableStream({ start(c) { body = c; } });
            w.net.answer = (u) => (u === `${t.base}/routes/${routeId}` ? basic(slow, { status: 200, headers: live.headers }) : null);
            try { assert.strictEqual((await w.request(`/routes/${routeId}`)).status, 200); } finally { w.net.answer = null; }
            // Meanwhile the route is withdrawn and the reader opens it again: 404.
            await t.ctx.store.replaceRoutesForCity(cityId, []);
            assert.strictEqual((await w.request(`/routes/${routeId}`)).status, 404);
            body.enqueue(new TextEncoder().encode(html));
            body.close();
            await w.idle();
            assert.ok(!pages(w).has(`${t.base}/routes/${routeId}`), 'the late copy of the withdrawn route came back');
        });

        /**
         * A copy of /routes is still being read (a slow body) when the site says the switch is off: by another page that
         * comes through the worker without the switch, or by tours.js telling it. Either way that save must not put the
         * old page back after the clean-up, nor bring back its files.
         */
        const pendingSave = async (switchOff) => {
            const w2 = worker(t.base);
            assert.strictEqual((await w2.request('/routes')).status, 200);
            await w2.idle();
            assert.ok(pages(w2).has(`${t.base}/routes`), 'an old copy is saved');
            const live = await fetch(`${t.base}/routes`);
            const html = await live.text();
            assert.ok(SW_ON.test(html));
            let body;
            const slow = new ReadableStream({ start(c) { body = c; } });
            w2.net.answer = (u) => (u === `${t.base}/routes` ? basic(slow, { status: 200, headers: live.headers }) : null);
            try { assert.strictEqual((await w2.request('/routes')).status, 200); } finally { w2.net.answer = null; }
            await switchOff(w2);
            assert.deepStrictEqual([...w2.caches.stores.keys()], [], 'the switch-off clean-up ran');
            assert.strictEqual(w2.registration.unregistered, 1);
            body.enqueue(new TextEncoder().encode(html));
            body.close();
            await w2.idle();
            assert.deepStrictEqual([...w2.caches.stores.keys()], [], 'the pending save put the old page back after the switch went off');
        };

        await check('off-during-pending-save: another page reports the switch off, the pending save is dropped too', async () => {
            await pendingSave(async (w2) => {
                const offPage = '<!doctype html><title>Cities</title><main id="main">switched off</main>';
                w2.net.answer = (u) => (u === `${t.base}/cities` ? basic(offPage, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60' } }) : null);
                try { assert.strictEqual((await w2.request('/cities')).status, 200); } finally { w2.net.answer = null; }
                await w2.waits[w2.waits.length - 1];
            });
        });

        await check('off-during-pending-save: tours.js says forget, the pending save is dropped too', async () => {
            await pendingSave((w2) => w2.message({ type: 'forget' }));
        });

        /**
         * The request for /routes is sent while the switch is on, the switch goes off while it waits, and only then does
         * its answer (still a page that says on) come back: that save must not put a copy back after the clean-up.
         * start sends the request (a navigation, or tours.js asking to keep the page) and returns what it started.
         */
        const offBeforeResponse = async (start, switchOff) => {
            const w2 = worker(t.base);
            assert.strictEqual((await w2.request('/routes')).status, 200);
            await w2.idle();
            assert.ok(pages(w2).has(`${t.base}/routes`), 'an old copy is saved');
            w2.net.hold = (u) => u === `${t.base}/routes`;
            const pending = start(w2);
            assert.strictEqual(w2.net.held.length, 1, 'the request is out and waiting');
            w2.net.hold = null;
            await switchOff(w2);
            assert.deepStrictEqual([...w2.caches.stores.keys()], [], 'the switch-off clean-up ran');
            w2.net.release();
            await pending;
            await w2.idle();
            assert.deepStrictEqual([...w2.caches.stores.keys()], [], 'an answer to a request sent before the switch-off put a copy back');
        };
        const offPageSays = async (w2) => {
            const offPage = '<!doctype html><title>Cities</title><main id="main">switched off</main>';
            w2.net.answer = (u) => (u === `${t.base}/cities` ? basic(offPage, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60' } }) : null);
            try { assert.strictEqual((await w2.request('/cities')).status, 200); } finally { w2.net.answer = null; }
            await w2.waits[w2.waits.length - 1];
        };
        const toursJsSays = (w2) => w2.message({ type: 'forget' });
        const navigate = async (w2) => { const res = await w2.request('/routes'); assert.strictEqual(res.status, 200, 'the page is still answered'); };
        const keep = (w2) => w2.message({ type: 'keep', url: '/routes' });

        await check('off-before-response: a page request out when tours.js says forget saves nothing when it answers', async () => {
            await offBeforeResponse((w2) => navigate(w2), toursJsSays);
        });
        await check('off-before-response: a page request out when another page reports the switch off saves nothing', async () => {
            await offBeforeResponse((w2) => navigate(w2), offPageSays);
        });
        await check('off-before-response: a keep request out when the switch goes off saves nothing', async () => {
            await offBeforeResponse(keep, toursJsSays);
            await offBeforeResponse(keep, offPageSays);
        });
        await check('off-before-response: after the clean-up a new request is kept again (a late answer does not block it)', async () => {
            const w2 = worker(t.base);
            w2.net.hold = (u) => u === `${t.base}/routes`;
            const late = w2.request('/routes');
            w2.net.hold = null;
            await toursJsSays(w2);
            // The switch is back on and the reader opens the page again; the first answer arrives while this one is read.
            const live = await fetch(`${t.base}/routes`);
            const html = await live.text();
            let body;
            const slow = new ReadableStream({ start(c) { body = c; } });
            w2.net.answer = (u) => (u === `${t.base}/routes` ? basic(slow, { status: 200, headers: live.headers }) : null);
            try { assert.strictEqual((await w2.request('/routes')).status, 200); } finally { w2.net.answer = null; }
            w2.net.release();
            assert.strictEqual((await late).status, 200);
            body.enqueue(new TextEncoder().encode(html));
            body.close();
            await w2.idle();
            assert.ok(pages(w2).has(`${t.base}/routes`), 'the page read after the clean-up is kept');
        });

        await check('a withdrawn route read with a query is dropped too, so it is not listed offline', async () => {
            const cityId = stableId('cty', 'Q1492');
            const stop = (n) => ({ title: `Stop ${n}`, note: `Note ${n}.`, lat: 41.38 + n / 1000, lon: 2.17 });
            await t.ctx.store.replaceRoutesForCity(cityId, [{ key: 'Q1492:query', slug: 'barcelona-query', title: 'Barcelona: a walk from a feed', sourceUrl: 'https://en.wikivoyage.org/wiki/Barcelona', distanceM: 1500, durationMin: 25, stops: [stop(1), stop(2), stop(3), stop(4)] }]);
            const routeId = stableId('rte', 'Q1492:query');
            assert.strictEqual((await w.request(`/routes/${routeId}?from=feed`)).status, 200);
            await w.idle();
            assert.ok(pages(w).has(`${t.base}/routes/${routeId}?from=feed`), 'kept while it exists');
            await t.ctx.store.replaceRoutesForCity(cityId, []);
            assert.strictEqual((await w.request(`/routes/${routeId}`)).status, 404);
            await w.idle();
            assert.deepStrictEqual([...pages(w).keys()].filter((k) => k.includes(routeId)), []);
            w.net.online = false;
            try { assert.ok(!(await (await w.request('/city/never-saved')).text()).includes('a walk from a feed'), 'listed offline'); }
            finally { w.net.online = true; }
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
