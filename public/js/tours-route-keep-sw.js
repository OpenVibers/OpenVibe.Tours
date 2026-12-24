/* OpenVibe.Tours: keep one route for walking with no signal (plan 228, sourced stop narration).
 *
 * Served at /routes/keep-sw.js (scope "/routes/") only while TOURS_OFFLINE_ROUTES is on, and registered only when a
 * person presses "Keep this route for offline" on a route page. The rules:
 *
 *   - It keeps only what that person asked for: the public copy of the route page (fetched without cookies, so
 *     nothing personal is written to the device), the page's own hashed styles and scripts, and the licensed audio
 *     files of its stops, as the route API lists them. A file its host will not share with Tours (no CORS), one that
 *     is not audio, one over 50 MB (counted as it arrives, whatever the host says its size is) or one from a host that
 *     goes silent for 30 s is not kept, and the page says how many were kept. A keep that fails leaves nothing.
 *   - A keep ends within 4 minutes, before a browser stops the worker (5): what it could not fetch by then is counted
 *     as not kept, so the page always gets an answer.
 *   - The route page still asks the network first. Only when that fails, or Tours answers 5xx, does the kept copy
 *     answer, with a line that says so. A refreshed copy also keeps the hashed styles and scripts it names, and its
 *     audio follows the route as the API lists it now: withdrawn narration leaves the device, added narration is kept,
 *     and the count says so. A route Tours says is gone (404 tours.route_not_found) leaves the device. A kept audio
 *     file plays from the device, ranges included, so the player can seek.
 *   - "Remove from this device" drops that route's cache, and any copy a stopped worker left half-written. Nothing
 *     else on the site is touched.
 */
'use strict';

const PREFIX = 'tours-route-';
const MAX_AUDIO_BYTES = 50 * 1024 * 1024;
const QUIET_MS = 30000;   // a host silent this long (before its answer or between two parts of the file) is given up
const KEEP_MS = 4 * 60 * 1000;   // browsers stop a worker whose task runs past 5 minutes: a keep answers before that
// What a host may call an audio file; a web page, JSON or an image under an audio file's name is not one.
const AUDIO_TYPE = /^(?:audio\/[\w.+-]+|video\/(?:webm|ogg|mp4)|application\/(?:ogg|octet-stream))$/i;
const ID = /^rte_[A-Za-z0-9]{1,80}$/;
const ROUTE_PAGE = /^\/routes\/(rte_[A-Za-z0-9]{1,80})$/;
const AUDIO_FILE = /\.(mp3|ogg|oga|opus|m4a|aac|wav|webm)$/i;
const HASHED_REF = /(?:href|src)="(\/[^"?#]+\?v=[0-9a-f]{8,64})"/g;

const self_ = typeof self !== 'undefined' ? self : globalThis;
const origin = () => self_.location.origin;
const cacheName = (id) => `${PREFIX}${id}-v1`;
const pageUrl = (id) => `${origin()}/routes/${id}`;
const infoUrl = (id) => `${pageUrl(id)}/kept.json`;
const apiUrl = (id) => `${origin()}/api/v1/routes/${id}`;
const busy = new Set();   // routes this worker is keeping right now: their cache has no record yet, and that is fine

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

/** The route's cache, only once a keep has finished: a copy with no record (a worker stopped mid-keep) is not kept. */
async function keptCache(id) {
    if (!(await caches.has(cacheName(id)))) return null;
    const cache = await caches.open(cacheName(id));
    return (await cache.match(infoUrl(id))) ? cache : null;
}

async function status(id) {
    const cache = await keptCache(id);
    const hit = cache && await cache.match(infoUrl(id));
    return hit ? { kept: true, ...(await hit.json()) } : { kept: false };
}

/** Keep the page's own hashed styles and scripts that are not on the device yet (they never change under one hash). */
async function keepAssets(cache, html) {
    for (const m of html.matchAll(HASHED_REF)) {
        const ref = new URL(m[1], origin()).href;
        try {
            if (await cache.match(ref)) continue;
            const f = await fetch(ref, { credentials: 'omit' });
            if (f.ok) await cache.put(ref, f);
        } catch { /* read online next time */ }
    }
}

/** One audio file as a Blob, or null: not shared, not audio, over the limit, or its host went quiet. */
async function audioFile(url, until) {
    const ctl = new AbortController();
    let timer = null;
    const quiet = () => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(), Math.max(0, Math.min(QUIET_MS, until - Date.now()))); };
    try {
        if (Date.now() >= until) return null;
        quiet();
        const a = await fetch(url, { mode: 'cors', credentials: 'omit', signal: ctl.signal });
        const type = String(a.headers.get('content-type') || '').split(';')[0].trim();
        if (!a.ok || a.type === 'opaque' || !a.body || (type && !AUDIO_TYPE.test(type))
            || Number(a.headers.get('content-length')) > MAX_AUDIO_BYTES) { ctl.abort(); return null; }
        const reader = a.body.getReader();
        const parts = [];
        let size = 0;
        for (;;) {
            quiet();
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > MAX_AUDIO_BYTES || Date.now() >= until) { ctl.abort(); reader.cancel().catch(() => {}); return null; }
            parts.push(value);
        }
        return size ? new Blob(parts, { type: type || 'application/octet-stream' }) : null;
    } catch {
        return null;   // the host would not share it, or went quiet: the stop keeps its text version
    } finally {
        clearTimeout(timer);
    }
}

/** The files the route lists now, on the device: one it no longer lists is dropped. How many of them are there. */
async function keepAudio(cache, files, until) {
    for (const req of await cache.keys()) {
        if (new URL(req.url).origin !== origin() && !files.includes(req.url)) await cache.delete(req);
    }
    let saved = 0;
    for (const url of files) {
        if (await cache.match(url)) { saved += 1; continue; }
        const blob = await audioFile(url, until);
        if (!blob) continue;
        try {
            await cache.put(url, new Response(blob, { headers: { 'content-type': blob.type } }));
            saved += 1;
        } catch { /* no room for this one: the stop keeps its text version */ }
    }
    return saved;
}

async function record(cache, id, saved, total) {
    const info = { route: id, keptAt: Date.now(), audio: { saved, total } };
    await cache.put(infoUrl(id), new Response(JSON.stringify(info), { headers: { 'content-type': 'application/json' } }));
    return info;
}

/** Tours' own fetch, given up at the keep's deadline (a slow Tours must not keep the page waiting past it). */
async function ours(url, until) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), Math.max(0, until - Date.now()));
    try { return await fetch(url, { credentials: 'omit', signal: ctl.signal }); } finally { clearTimeout(timer); }
}

async function keep(id) {
    const until = Date.now() + KEEP_MS;
    busy.add(id);
    try {
        const res = await ours(pageUrl(id), until);
        if (!publicPage(res)) throw new Error('page');
        const api = await ours(apiUrl(id), until);
        if (!api.ok) throw new Error('route');
        const files = audioUrls((await api.json()).route);
        const html = await res.clone().text();
        const wasKept = !!(await keptCache(id));
        const cache = await caches.open(cacheName(id));
        try {
            await cache.put(pageUrl(id), res);
            await keepAssets(cache, html);
            const saved = await keepAudio(cache, files, until);
            return { kept: true, ...(await record(cache, id, saved, files.length)) };
        } catch (err) {
            // A keep that fails (the device is full) leaves nothing a person cannot see or remove.
            if (!wasKept) { try { await caches.delete(cacheName(id)); } catch { /* nothing to drop */ } }
            throw err;
        }
    } finally {
        busy.delete(id);
    }
}

/** A refreshed kept page: its audio follows what the route lists now. A route Tours cannot answer for stays as kept. */
async function refreshAudio(cache, id, until) {
    if (busy.has(id)) return;   // a keep or a refresh of this route is running already
    busy.add(id);
    try {
        const api = await ours(apiUrl(id), until);
        if (!api.ok) return;
        const files = audioUrls((await api.json()).route);
        await record(cache, id, await keepAudio(cache, files, until), files.length);
    } finally {
        busy.delete(id);
    }
}

/** Tours answered 404 for a kept route: only when its API says the route is gone is the copy removed. */
async function dropIfGone(id) {
    const api = await ours(apiUrl(id), Date.now() + QUIET_MS);
    if (api.status !== 404) return;
    const body = await api.json().catch(() => ({}));
    if (body && body.code === 'tours.route_not_found') await caches.delete(cacheName(id));
}

async function forget(id) {
    await caches.delete(cacheName(id));
    // A copy a stopped worker left half-written has no record and no Remove button: it goes too, unless a keep runs.
    const names = (await caches.keys()).filter((n) => n.startsWith(PREFIX));
    for (const name of names) {
        const rid = name.slice(PREFIX.length).replace(/-v1$/, '');
        if (!busy.has(rid) && !(await (await caches.open(name)).match(infoUrl(rid)))) await caches.delete(name);
    }
    const left = (await caches.keys()).filter((n) => n.startsWith(PREFIX)).length;
    return { kept: false, left };
}

function when(ms) {
    try { return new Date(Number(ms)).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); } catch { return 'earlier'; }
}

/** The kept copy with a line that says why it answers, or null when this route is not kept. */
async function keptCopy(id, why) {
    const cache = await keptCache(id);
    const hit = cache && await cache.match(pageUrl(id), { ignoreVary: true });
    if (!hit) return null;
    const info = await status(id);
    const html = await hit.text();
    const line = `<p class="tr-keep-offline" role="status">${why} This is the copy kept on this device on ${when(info.keptAt)}.</p>`;
    const at = html.search(/<main\b/i);
    const start = at < 0 ? -1 : html.indexOf('>', at) + 1;
    const body = start > 0 ? html.slice(0, start) + line + html.slice(start) : html;
    return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

async function routePage(event, id) {
    let res;
    try {
        res = await fetch(event.request);
    } catch (err) {
        const copy = await keptCopy(id, 'You are offline.');
        if (!copy) throw err;
        return copy;
    }
    if (res.status >= 500) return (await keptCopy(id, 'OpenVibe.Tours could not be reached.')) || res;
    const cache = await keptCache(id);
    if (cache && res.status === 404) event.waitUntil(dropIfGone(id).catch(() => { /* unsure: the copy stays */ }));
    if (cache && publicPage(res)) {
        // A copy from a newer release names newer hashed files: keep those too, after the page has answered. Its audio
        // follows the route as it is now.
        const until = Date.now() + KEEP_MS;
        const page = res.clone();
        const text = res.clone();
        event.waitUntil((async () => {
            try {
                await cache.put(pageUrl(id), page);
                await keepAssets(cache, await text.text());
                await refreshAudio(cache, id, until);
            } catch { /* full or unreachable: the copy kept before stays */ }
        })());
    }
    return res;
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
    if (page && asPage) return event.respondWith(routePage(event, page[1]));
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
