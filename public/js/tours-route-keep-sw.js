/* OpenVibe.Tours: keep one route for walking with no signal (plan 228, sourced stop narration).
 *
 * Served at /routes/keep-sw.js (scope "/routes/") only while TOURS_OFFLINE_ROUTES is on, and registered only when a
 * person presses "Keep this route for offline" on a route page. The rules:
 *
 *   - It keeps only what that person asked for: the public copy of the route page (fetched without cookies, so
 *     nothing personal is written to the device), the page's own hashed styles and scripts, and the licensed audio
 *     files of its stops, as the route API lists them. A file its host will not share with Tours (no CORS) or one
 *     over 50 MB is not kept, and the page says how many were kept.
 *   - The route page still asks the network first. Only when that fails does the kept copy answer, with a line that
 *     says so. A kept audio file plays from the device, ranges included, so the player can seek.
 *   - "Remove from this device" drops that route's cache. Nothing else on the site is touched.
 */
'use strict';

const PREFIX = 'tours-route-';
const MAX_AUDIO_BYTES = 50 * 1024 * 1024;
const ID = /^rte_[A-Za-z0-9]{1,80}$/;
const ROUTE_PAGE = /^\/routes\/(rte_[A-Za-z0-9]{1,80})$/;
const AUDIO_FILE = /\.(mp3|ogg|oga|opus|m4a|aac|wav|webm)$/i;
const HASHED_REF = /(?:href|src)="(\/[^"?#]+\?v=[0-9a-f]{8,64})"/g;

const self_ = typeof self !== 'undefined' ? self : globalThis;
const origin = () => self_.location.origin;
const cacheName = (id) => `${PREFIX}${id}-v1`;
const pageUrl = (id) => `${origin()}/routes/${id}`;
const infoUrl = (id) => `${pageUrl(id)}/kept.json`;

/** Only a whole, public HTML page is kept: never a copy drawn for a signed-in person. */
function publicPage(res) {
    if (!res || !res.ok || res.redirected || res.type === 'opaque' || res.type === 'opaqueredirect') return false;
    const cc = String(res.headers.get('cache-control') || '');
    if (!/\bpublic\b/i.test(cc) || /\b(?:private|no-store)\b/i.test(cc)) return false;
    return /^text\/html\b/i.test(String(res.headers.get('content-type') || ''));
}

/** The stops' shared audio, as the route API lists it: ready, licensed, credited, with a text version. */
function audioUrls(route) {
    const out = [];
    for (const s of (route && route.stops) || []) {
        if (s.audio_status !== 'ready' || !s.audio_licence || !s.audio_credit || !s.audio_transcript) continue;
        try {
            const u = new URL(String(s.audio_url));
            if (u.protocol === 'https:' && AUDIO_FILE.test(u.pathname) && !out.includes(u.href)) out.push(u.href);
        } catch { /* not a file */ }
    }
    return out;
}

async function keptCache(id) {
    return (await caches.has(cacheName(id))) ? caches.open(cacheName(id)) : null;
}

async function status(id) {
    const cache = await keptCache(id);
    const hit = cache && await cache.match(infoUrl(id));
    return hit ? { kept: true, ...(await hit.json()) } : { kept: false };
}

async function keep(id) {
    const res = await fetch(pageUrl(id), { credentials: 'omit' });
    if (!publicPage(res)) throw new Error('page');
    const api = await fetch(`${origin()}/api/v1/routes/${id}`, { credentials: 'omit' });
    if (!api.ok) throw new Error('route');
    const files = audioUrls((await api.json()).route);
    const html = await res.clone().text();
    const cache = await caches.open(cacheName(id));
    await cache.put(pageUrl(id), res);
    for (const m of html.matchAll(HASHED_REF)) {
        const ref = new URL(m[1], origin()).href;
        try { const f = await fetch(ref, { credentials: 'omit' }); if (f.ok) await cache.put(ref, f); } catch { /* read online next time */ }
    }
    let saved = 0;
    for (const url of files) {
        try {
            const a = await fetch(url, { mode: 'cors', credentials: 'omit' });
            if (!a.ok || a.type === 'opaque' || Number(a.headers.get('content-length')) > MAX_AUDIO_BYTES) continue;
            const blob = await a.blob();
            if (!blob.size || blob.size > MAX_AUDIO_BYTES) continue;
            await cache.put(url, new Response(blob, { headers: { 'content-type': a.headers.get('content-type') || 'application/octet-stream' } }));
            saved += 1;
        } catch { /* the host would not share it: the stop keeps its text version */ }
    }
    const info = { route: id, keptAt: Date.now(), audio: { saved, total: files.length } };
    await cache.put(infoUrl(id), new Response(JSON.stringify(info), { headers: { 'content-type': 'application/json' } }));
    return { kept: true, ...info };
}

async function forget(id) {
    await caches.delete(cacheName(id));
    const left = (await caches.keys()).filter((n) => n.startsWith(PREFIX)).length;
    return { kept: false, left };
}

function when(ms) {
    try { return new Date(Number(ms)).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); } catch { return 'earlier'; }
}

async function routePage(req, id) {
    try {
        const res = await fetch(req);
        const cache = await keptCache(id);
        if (cache && publicPage(res)) { try { await cache.put(pageUrl(id), res.clone()); } catch { /* full */ } }
        return res;
    } catch (err) {
        const cache = await keptCache(id);
        const hit = cache && await cache.match(pageUrl(id), { ignoreVary: true });
        if (!hit) throw err;
        const info = await status(id);
        const html = await hit.text();
        const line = `<p class="tr-keep-offline" role="status">You are offline. This is the copy kept on this device on ${when(info.keptAt)}.</p>`;
        const at = html.search(/<main\b/i);
        const start = at < 0 ? -1 : html.indexOf('>', at) + 1;
        const body = start > 0 ? html.slice(0, start) + line + html.slice(start) : html;
        return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    }
}

async function find(url) {
    for (const name of (await caches.keys()).filter((n) => n.startsWith(PREFIX))) {
        const hit = await (await caches.open(name)).match(url, { ignoreVary: true });
        if (hit) return hit;
    }
    return null;
}

/** A kept file from the device; a "Range: bytes=a-b" ask gets that part (206), so the player can seek. */
async function fromDevice(req) {
    const hit = await find(req.url);
    if (!hit) return fetch(req);
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.get('range') || '').trim());
    if (!m) return hit;
    const type = hit.headers.get('content-type') || 'application/octet-stream';
    const blob = await hit.blob();
    const start = Number(m[1]);
    const end = m[2] ? Math.min(Number(m[2]), blob.size - 1) : blob.size - 1;
    if (start >= blob.size || end < start) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${blob.size}` } });
    return new Response(blob.slice(start, end + 1), {
        status: 206,
        headers: { 'content-type': type, 'content-range': `bytes ${start}-${end}/${blob.size}`, 'content-length': String(end - start + 1), 'accept-ranges': 'bytes' },
    });
}

self_.addEventListener('install', () => self_.skipWaiting());
self_.addEventListener('activate', (event) => event.waitUntil(self_.clients.claim()));

self_.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;
    let url;
    try { url = new URL(req.url); } catch { return; }
    const page = url.origin === origin() && ROUTE_PAGE.exec(url.pathname);
    const asPage = req.mode === 'navigate' || req.headers.get('x-ov-boost') === '1';
    if (page && asPage) return event.respondWith(routePage(req, page[1]));
    const hashed = url.origin === origin() && /^[0-9a-f]{8,64}$/.test(url.searchParams.get('v') || '');
    if (!asPage && (hashed || (url.origin !== origin() && url.protocol === 'https:' && AUDIO_FILE.test(url.pathname)))) {
        return event.respondWith(fromDevice(req));
    }
});

self_.addEventListener('message', (event) => {
    const data = event.data && typeof event.data === 'object' ? event.data : {};
    const port = event.ports && event.ports[0];
    const reply = (m) => { if (port) port.postMessage(m); };
    const id = String(data.route || '');
    const act = data.type === 'keep' ? keep : data.type === 'forget' ? forget : data.type === 'status' ? status : null;
    if (!ID.test(id) || !act) return reply({ ok: false });
    event.waitUntil(act(id).then((r) => reply({ ok: true, ...r }), () => reply({ ok: false })));
});
