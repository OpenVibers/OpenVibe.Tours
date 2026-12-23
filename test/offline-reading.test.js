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

/** Load the worker against the server at base. net.online = false makes every fetch fail like a dropped connection. */
function worker(base) {
    const handlers = {};
    const caches = fakeCaches();
    const net = { online: true, cookie: '' };
    const fetchImpl = async (input, init) => {
        if (!net.online) throw new TypeError('Failed to fetch');
        const url = typeof input === 'string' ? input : input.url;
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
        };
        handlers.fetch(event);
        return answered;
    }
    return { request, caches, net };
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
            assert.ok(pages(w).has(`${t.base}/routes`));
            const files = [...w.caches.stores.get('tours-offline-files-v1').m.keys()];
            assert.ok(files.some((u) => /\/css\/tours\.css\?v=[0-9a-f]+$/.test(u)), 'the page style is kept');
        });

        await check('a page drawn for a signed-in person is never kept', async () => {
            w.net.cookie = t.signIn(t.network.addUser('offline-reader'));
            const res = await w.request('/cities');
            assert.strictEqual(res.status, 200);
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
    } finally { await t.close(); }
    done();
})().catch((e) => { process.stderr.write(String((e && e.stack) || e) + '\n'); process.exit(1); });
