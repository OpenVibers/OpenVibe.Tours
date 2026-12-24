/* OpenVibe.Tours: read city guides, places and routes with no connection (plan 215, low-bandwidth mode).
 *
 * Served at /tours-offline-sw.js (scope "/") only while TOURS_OFFLINE is on; tours.js registers it, and unregisters it
 * and drops its caches when the switch is off. The rules (the same care as openvibe-shared/openvibe-sw.js):
 *
 *   - Only reading pages are kept: /, /cities, /city/…, /place/…, /routes, /routes/…. Never trips, sign-in, the API.
 *   - Only a public copy is kept: Cache-Control public, not private or no-store, not redirected. A page drawn for a
 *     signed-in person is private, so nothing personal is ever written to this device.
 *   - The network always goes first and is never cut short, and never waits for a copy to be saved. The saved copy
 *     answers only when the network fails or the site answers 5xx, with a line that says so and a Try again link.
 *   - A page the site says is gone (404, 410) is dropped, so a withdrawn route is neither shown nor listed offline.
 *   - The page's own content-hashed styles and scripts are kept with it, so the copy reads as it did online.
 *   - The newest answer for a page wins: a copy still being read when the site says the page is gone is not saved.
 *   - A page that does not carry <meta name="tours-offline" content="on"> says the switch is off: nothing is kept, the
 *     saved copies are dropped and the worker unregisters itself (it may still control a tab tours.js cleaned).
 *   - Switching off (that page, or tours.js saying "forget") ends every save still under way: none puts a page or a
 *     file back after the clean-up.
 */
'use strict';

const PAGES = 'tours-offline-pages-v1';
const FILES = 'tours-offline-files-v1';
const MAX_PAGES = 60;
const MAX_FILES = 200;
const READABLE = /^\/(?:$|cities$|city\/[^/]+(?:\/free)?$|place\/[^/]+$|routes(?:\/[^/]+)?$)/;
const HASHED_REF = /(?:href|src)="(\/[^"?#]+\?v=[0-9a-f]{8,64})"/g;
const SWITCH_ON = /<meta name="tours-offline" content="on">/i;

const self_ = typeof self !== 'undefined' ? self : globalThis;

function readable(url) { return url.origin === self_.location.origin && READABLE.test(url.pathname); }
function hashed(url) { return url.origin === self_.location.origin && /^[0-9a-f]{8,64}$/.test(url.searchParams.get('v') || ''); }

/** A copy may be kept only when it is a whole, public HTML page. */
function keepable(res) {
    if (!res || !res.ok || res.redirected || res.type !== 'basic') return false;
    const cc = String(res.headers.get('cache-control') || '');
    if (!/\bpublic\b/i.test(cc) || /\b(?:private|no-store)\b/i.test(cc)) return false;
    return /^text\/html\b/i.test(String(res.headers.get('content-type') || ''));
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function trim(cache, max) {
    const keys = await cache.keys();
    for (let i = 0; i < keys.length - max; i++) await cache.delete(keys[i]);
}

/**
 * The newest answer per page, by path (a 404 for /routes/x also stops a save of /routes/x?from=…). Each answer that saves or drops a copy takes
 * a stamp when it arrives; a save whose stamp is no longer the newest gives up, so a 200 still being read never puts
 * back a copy that a later 404 dropped. A stamp also carries the era its request was sent in (taken before the
 * fetch, not when the answer comes): switching off starts a new era, so every save of a request sent before it gives
 * up too, whatever page it is for, even when its answer only arrives after the clean-up.
 */
const stamps = new Map();
let clock = 0;
let era = 0;
const pathOf = (url) => new URL(url).pathname;
function stamp(url, sentIn) {
    const n = ++clock;
    if (sentIn === era) stamps.set(pathOf(url), n);   // an answer to a request sent before a switch-off stamps nothing
    return { n, era: sentIn };
}
const newest = (url, s) => s.era === era && stamps.get(pathOf(url)) === s.n;

/** The site says the switch is off: end every save under way, drop every copy, and this worker. */
async function switchedOff() {
    era++;                                            // before any await: a save checks this right before each put
    await caches.delete(PAGES);
    await caches.delete(FILES);
    if (self_.registration && typeof self_.registration.unregister === 'function') await self_.registration.unregister();
}

/** Keep the page and the hashed files it needs. One failed file never stops the page from being kept. */
async function save(url, res, n) {
    const html = await res.text();
    if (n.era !== era) return;                        // switched off while this copy was read
    if (!SWITCH_ON.test(html)) return switchedOff();
    if (!newest(url, n)) return;
    const title = ((/<title>([^<]*)<\/title>/i.exec(html) || [])[1] || url).trim();
    const headers = new Headers(res.headers);
    headers.set('x-tours-saved-at', String(Date.now()));
    headers.set('x-tours-title', encodeURIComponent(title));
    const pages = await caches.open(PAGES);
    await pages.delete(url);                          // put back last: the oldest copy is the first one trimmed
    if (!newest(url, n)) return;                      // the site answered again while this copy was read
    await pages.put(url, new Response(html, { status: 200, headers }));
    await trim(pages, MAX_PAGES);
    if (n.era !== era) return;
    const files = await caches.open(FILES);
    for (const m of html.matchAll(HASHED_REF)) {
        if (n.era !== era) return;
        const ref = new URL(m[1], self_.location.origin).href;
        try { if (!(await files.match(ref))) { const f = await fetch(ref); if (f.ok && n.era === era) await files.put(ref, f); } } catch { /* read online next time */ }
    }
    if (n.era !== era) return;
    await trim(files, MAX_FILES);
}

/** Put a short status line at the top of <main>, or replace what <main> holds. */
function intoMain(html, inner, replace) {
    const open = html.search(/<main\b/i);
    const start = open < 0 ? -1 : html.indexOf('>', open) + 1;
    const end = html.search(/<\/main>/i);
    if (start <= 0 || end < start) return null;
    return html.slice(0, start) + inner + html.slice(replace ? end : start);
}

function when(ms) {
    try { return new Date(Number(ms)).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); } catch { return 'earlier'; }
}

/** The saved copy, with a line that says why it answers: offline, or the site's status (5xx). */
async function savedCopy(url, status) {
    const pages = await caches.open(PAGES);
    const hit = await pages.match(url, { ignoreVary: true });
    if (!hit) return null;
    const html = await hit.text();
    const why = status ? `OpenVibe.Tours did not answer (${Number(status)}).` : 'You are offline.';
    const line = `<p class="tr-offline" role="status"><span>${why} This is the copy saved ${esc(when(hit.headers.get('x-tours-saved-at')))}.</span> <a href="${esc(new URL(url).pathname + new URL(url).search)}">Try again</a></p>`;
    const body = intoMain(html, line, false) || html;
    const headers = new Headers(hit.headers);
    headers.set('cache-control', 'no-store');
    headers.delete('refresh');                        // a page saved while its city was gathering: a copy never reloads itself
    return new Response(body, { status: 200, headers });
}

/** The page is gone: drop its copy under every query it was read with. */
async function forget(url, n) {
    if (n.era !== era) return;                        // switched off: nothing is left to drop, and nothing is made again
    const pages = await caches.open(PAGES);
    const gone = pathOf(url);
    for (const k of await pages.keys()) if (pathOf(k.url) === gone) await pages.delete(k);
}

/** Not saved: the newest saved page's frame with a short list of what can be read. */
async function notSaved(url) {
    const pages = await caches.open(PAGES);
    const keys = await pages.keys();
    const items = [];
    for (const k of keys.slice().reverse().slice(0, 20)) {
        const r = await pages.match(k);
        const t = r ? decodeURIComponent(r.headers.get('x-tours-title') || '') : '';
        const u = new URL(k.url);
        items.push(`<li><a href="${esc(u.pathname + u.search)}">${esc(t || u.pathname)}</a></li>`);
    }
    const here = new URL(url);
    const inner = `<div class="tr-wrap tr-page-pad tr-narrow tr-offline-page"><h1>You are offline</h1>
<p class="tr-muted">This page is not saved on this device.${items.length ? ' You can read these:' : ''}</p>
${items.length ? `<ul class="tr-offline-list">${items.join('')}</ul>` : ''}
<p><a class="tr-offline-again" href="${esc(here.pathname + here.search)}">Try again</a></p></div>`;
    const frame = keys.length ? await (await pages.match(keys[keys.length - 1])).text() : '';
    const html = (frame && intoMain(frame, inner, true)) || `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>You are offline</title><main id="main">${inner}</main></html>`;
    return new Response(html.replace(/<title>[^<]*<\/title>/i, '<title>You are offline · OpenVibe.Tours</title>'), { status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

async function page(event, req, url) {
    const sentIn = era;                               // a switch-off while this request waits ends its save too
    let res;
    try { res = await fetch(req); } catch (err) {
        const copy = await savedCopy(url.href);
        if (copy) return copy;
        if (req.mode === 'navigate') return notSaved(url.href);
        throw err;                                    // a boosted move falls back to a normal page load
    }
    if (res.status >= 500) {                          // the site is down or restarting: the copy beats an error page
        const copy = await savedCopy(url.href, res.status).catch(() => null);
        return copy || res;
    }
    // Saving reads the whole page and fetches its files: the page is answered first and is never held by that.
    if (keepable(res)) { const n = stamp(url.href, sentIn); event.waitUntil(save(url.href, res.clone(), n).catch(() => { /* full or gone */ })); }
    else if (res.status === 404 || res.status === 410) { const n = stamp(url.href, sentIn); event.waitUntil(forget(url.href, n).catch(() => {})); }
    return res;
}

async function file(req) {
    const files = await caches.open(FILES);
    const hit = await files.match(req, { ignoreVary: true });
    return hit || fetch(req);
}

self_.addEventListener('install', () => self_.skipWaiting());
self_.addEventListener('activate', (event) => event.waitUntil(self_.clients.claim()));

self_.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET' || req.headers.get('range')) return;
    let url;
    try { url = new URL(req.url); } catch { return; }
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) return;
    const asPage = req.mode === 'navigate' || req.headers.get('x-ov-boost') === '1';
    if (asPage && readable(url)) return event.respondWith(page(event, req, url));
    if (!asPage && hashed(url)) return event.respondWith(file(req));
});

self_.addEventListener('message', (event) => {
    const data = event.data && typeof event.data === 'object' ? event.data : {};
    // The page that turned the worker on was read before the worker ran: keep it too (the browser's cache serves it).
    if (data.type === 'keep' && typeof data.url === 'string') {
        event.waitUntil((async () => {
            let url;
            try { url = new URL(data.url, self_.location.origin); } catch { return; }
            if (!readable(url)) return;
            const sentIn = era;
            try { const res = await fetch(url.href, { credentials: 'same-origin' }); if (keepable(res)) await save(url.href, res, stamp(url.href, sentIn)); } catch { /* offline now */ }
        })());
    }
    // tours.js read a page with the switch off: the same clean-up as a page that comes through here without it.
    if (data.type === 'forget') event.waitUntil(switchedOff());
});

