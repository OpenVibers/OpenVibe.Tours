'use strict';

/**
 * /api/v1 — OpenVibe.Tours' JSON API.
 *
 *   GET    /cities?limit=&offset=&q=          the catalogue
 *   GET    /cities/:slug                      one city, its places, routes, live and stays
 *   GET    /places/:id                        one place and the routes it is on
 *   GET    /routes/:id                        one route with its ordered stops
 *   GET    /live                              IRL tours now and recent VODs
 *   GET    /openapi.json                      the OpenAPI 3.1 document
 *   GET    /trips                             the signed-in person's trips
 *   POST   /trips                             create one
 *   GET    /trips/:slug                       own, or shared read-only
 *   PATCH  /trips/:slug                       edit own
 *   DELETE /trips/:slug                       delete own
 *   POST   /trips/:slug/places                save a place
 *   DELETE /trips/:slug/places/:placeId       remove it
 *   POST   /trips/:slug/route                 set or clear the route
 *   POST   /trips/:slug/stays                 add a stay
 *   DELETE /trips/:slug/stays/:stayId         remove it
 *   POST   /trips/:slug/media                 put your Media photo/clip on a stop (TOURS_DIARY; private by default)
 *   PATCH  /trips/:slug/media/:id             share or unshare your entry
 *   DELETE /trips/:slug/media/:id             take it off the trip
 *
 * Errors are application/problem+json with a stable code. A person is the tours_at session cookie or a Network
 * user token as a Bearer; a session write must come from openvibe.tours itself (403 tours.cross_site). No route
 * needs a service token.
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const { asyncRouter } = require('./router');
const { sameOrigin } = require('./principal');
const { document: openapi } = require('../openapi');

function createApi(ctx) {
    const { config, s, principal, store, discover } = ctx;
    const r = asyncRouter();

    r.use(express.json({ limit: '64kb' }));
    r.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
    r.use(principal.middleware);

    const buckets = new Map();
    function windowCount(key, windowMs, limit) {
        const now = Date.now();
        let b = buckets.get(key);
        if (!b || now - b.start >= windowMs) { b = { start: now, n: 0 }; buckets.set(key, b); }
        b.n += 1;
        return b.n <= limit;
    }
    r.use((req, res, next) => {
        if (req.principal && req.principal.kind === 'user' && req.principal.subject) {
            const who = `user:${req.principal.subject}`;
            if (!windowCount(`${who}:m`, 60_000, config.limits.minute) || !windowCount(`${who}:h`, 60 * 60_000, config.limits.hour)) {
                return problem(res, 429, 'tours.rate_limited', 'too many requests from this account; retry shortly');
            }
            if (buckets.size > 20_000) for (const [k, b] of buckets) if (Date.now() - b.start > 2 * 60 * 60_000) buckets.delete(k);
        }
        return next();
    });

    const problem = (res, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: res.req && res.req.ov });
    const invalid = (res, detail, field = null) => problem(res, 400, 'tours.invalid', field ? `${field}: ${detail}` : detail);
    const refuse = (res, out) => problem(res, out.status || 400, out.code || 'tours.invalid', out.message || 'invalid request');
    const asInt = (v, def) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : def);

    function person(req, res) {
        const p = req.principal;
        if (p.kind === 'anonymous') { problem(res, 401, 'tours.sign_in_required', 'Sign in at openvibe.tours, or send a person\'s Network token as a Bearer.'); return null; }
        if (p.kind !== 'user') { problem(res, 403, 'tours.person_required', 'This route is for a person, not an app or service.'); return null; }
        if (p.viaSession && req.method !== 'GET' && !sameOrigin(req, config.baseUrl)) {
            problem(res, 403, 'tours.cross_site', 'A signed-in request that changes something must come from openvibe.tours itself.');
            return null;
        }
        return p;
    }

    const okPublic = (res, maxAge = 60) => res.set('Cache-Control', `public, max-age=${maxAge}`);

    r.get('/ping', (_req, res) => res.json({ ok: true, service: config.service }));

    // ── Public open data ─────────────────────────────────────
    r.get('/cities', async (req, res) => {
        const limit = req.query.limit == null || req.query.limit === '' ? 100 : asInt(req.query.limit, 100);
        const offset = req.query.offset == null || req.query.offset === '' ? 0 : asInt(req.query.offset, 0);
        if (!Number.isFinite(limit) || limit < 1 || limit > 200) return invalid(res, 'limit must be from 1 to 200', 'limit');
        if (!Number.isFinite(offset) || offset < 0) return invalid(res, 'offset must be 0 or more', 'offset');
        const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 80) : null;
        let cities = await store.listCities({ limit, offset, q });
        if (q && !cities.length && offset === 0) {
            try {
                await discover.ensureCity(q);
                cities = await store.listCities({ limit, offset, q });
            } catch (err) { ctx.log.warn(`[Tours city API lookup] ${err.message}`); }
        }
        okPublic(res);
        return res.json({ count: cities.length, cities });
    });

    r.get('/cities/:slug', async (req, res) => {
        let city = await store.cityBySlug(String(req.params.slug || ''));
        if (!city) {
            try { city = await discover.ensureCity(String(req.params.slug || '').replace(/-/g, ' ')); }
            catch (err) { ctx.log.warn(`[Tours city API lookup] ${err.message}`); }
        }
        else if (city.place_count < 24) {
            try { city = await discover.ensureCity(city.name); }
            catch (err) { ctx.log.warn(`[Tours city API refresh] ${err.message}`); }
        }
        if (!city) return problem(res, 404, 'tours.city_not_found', 'No such city.');
        const [places, routes, live, stays] = await Promise.all([
            store.cityPlaces(city.id, { limit: 100 }), store.cityRoutes(city.id), store.cityLive(city.id), store.cityStays(city.id),
        ]);
        okPublic(res);
        return res.json({ city, places, routes, live, stays });
    });

    r.get('/places', async (req, res) => {
        const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
        if (!q) return invalid(res, 'q is required', 'q');
        let place = null;
        try { place = await discover.ensurePlace(q); }
        catch (err) { ctx.log.warn(`[Tours place API lookup] ${err.message}`); }
        if (!place) return problem(res, 404, 'tours.place_not_found', 'No such place.');
        okPublic(res);
        return res.json({ place });
    });

    r.get('/places/:id', async (req, res) => {
        const place = await discover.enrichPlace(await store.placeById(String(req.params.id || '')));
        if (!place) return problem(res, 404, 'tours.place_not_found', 'No such place.');
        const routes = await store.routesForPlace(place.id);
        okPublic(res);
        return res.json({ place, routes });
    });

    r.get('/routes/:id', async (req, res) => {
        const route = await store.routeById(String(req.params.id || ''));
        if (!route) return problem(res, 404, 'tours.route_not_found', 'No such route.');
        okPublic(res);
        return res.json({ route });
    });

    r.get('/live', async (_req, res) => {
        const [live, recent] = await Promise.all([store.liveNow({ limit: 50 }), store.recentTours({ limit: 25 })]);
        okPublic(res, 30);
        return res.json({
            live, recent, source: 'OpenVibe.Live public stream list',
            fetched_at: (live[0] || recent[0] || {}).fetched_at || null,
        });
    });

    r.get('/openapi.json', (_req, res) => {
        res.set('Cache-Control', 'public, max-age=300');
        return res.json(openapi);
    });

    // ── Trips ───────────────────────────────────────────────
    r.get('/trips', async (req, res) => {
        const p = person(req, res); if (!p) return undefined;
        const trips = await store.tripsForSubject(p.subject);
        return res.json({ count: trips.length, trips });
    });

    r.post('/trips', async (req, res) => {
        const p = person(req, res); if (!p) return undefined;
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const out = await store.createTrip({
            subject: p.subject, title: b.title, citySlug: b.city_slug || b.city,
            startsOn: b.starts_on, endsOn: b.ends_on, notes: b.notes, visibility: b.visibility,
        });
        if (!out.ok) return refuse(res, out);
        res.set('Location', `/api/v1/trips/${out.trip.slug}`);
        return res.status(201).json(out.trip);
    });

    r.get('/trips/:slug', async (req, res) => {
        const subject = req.principal.kind === 'user' ? req.principal.subject : null;
        const out = await store.tripBySlug(String(req.params.slug || ''), { subject, viewer: req.principal.kind === 'user' ? { subject } : null });
        if (!out) return problem(res, 404, 'tours.trip_not_found', 'No such trip, or it is private.');
        const diary = config.diary.enabled ? await store.tripDiary(out.trip.id, subject) : null;
        // A diary entry can be taken off at any moment: a response that carries one is never kept by a cache.
        res.set('Cache-Control', out.mine || out.audience === 'people' || out.audience === 'private' || (diary && diary.length) ? 'private, no-store' : 'public, max-age=60');
        return res.json({ trip: out.trip, mine: out.mine, canEdit: out.canEdit, audience: out.audience, places: out.places, route: out.route, stays: out.stays,
            ...(diary ? { diary: diary.map((e) => ({ ...e, media_url: mediaUrl(e.kind, e.media_id) })) } : {}) });
    });

    r.patch('/trips/:slug', async (req, res) => {
        const p = person(req, res); if (!p) return undefined;
        const out = await store.updateTrip({ subject: p.subject, viewer: p, slug: String(req.params.slug || ''), input: req.body && typeof req.body === 'object' ? req.body : {} });
        if (!out.ok) return refuse(res, out);
        return res.json(out.trip);
    });

    r.delete('/trips/:slug', async (req, res) => {
        const p = person(req, res); if (!p) return undefined;
        const out = await store.deleteTrip({ subject: p.subject, viewer: p, slug: String(req.params.slug || '') });
        if (!out.ok) return refuse(res, out);
        return res.status(204).end();
    });

    r.post('/trips/:slug/places', async (req, res) => {
        const p = person(req, res); if (!p) return undefined;
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (!b.place_id) return invalid(res, 'place_id is required', 'place_id');
        const out = await store.addTripPlace({ subject: p.subject, viewer: p, slug: String(req.params.slug || ''), placeId: b.place_id, note: b.note });
        if (!out.ok) return refuse(res, out);
        return res.status(201).json(out.place);
    });

    r.delete('/trips/:slug/places/:placeId', async (req, res) => {
        const p = person(req, res); if (!p) return undefined;
        const out = await store.removeTripPlace({ subject: p.subject, viewer: p, slug: String(req.params.slug || ''), placeId: String(req.params.placeId || '') });
        if (!out.ok) return refuse(res, out);
        return res.status(204).end();
    });

    r.post('/trips/:slug/route', async (req, res) => {
        const p = person(req, res); if (!p) return undefined;
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const out = await store.setTripRoute({ subject: p.subject, viewer: p, slug: String(req.params.slug || ''), routeId: b.route_id || null });
        if (!out.ok) return refuse(res, out);
        return res.json({ ok: true });
    });

    r.post('/trips/:slug/stays', async (req, res) => {
        const p = person(req, res); if (!p) return undefined;
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (!b.stay_id) return invalid(res, 'stay_id is required', 'stay_id');
        const out = await store.addTripStay({ subject: p.subject, viewer: p, slug: String(req.params.slug || ''), stayId: b.stay_id });
        if (!out.ok) return refuse(res, out);
        return res.status(201).json(out.stay);
    });

    r.delete('/trips/:slug/stays/:stayId', async (req, res) => {
        const p = person(req, res); if (!p) return undefined;
        const out = await store.removeTripStay({ subject: p.subject, viewer: p, slug: String(req.params.slug || ''), stayId: String(req.params.stayId || '') });
        if (!out.ok) return refuse(res, out);
        return res.status(204).end();
    });

    // ── Trip diary (plan 227, off unless TOURS_DIARY) ────────
    // Only an id on Media is kept. Tours takes one only while Media serves it: Media answers a private or deleted
    // item as missing, so an item its owner has not made viewable, or has withdrawn, never reaches a trip.
    const mediaUrl = (kind, id) => `${config.media.url}/${kind === 'clip' ? 'c' : 'o'}/${encodeURIComponent(id)}`;
    function mediaRef(raw) {
        let u; let base;
        try { u = new URL(String(raw || '')); base = new URL(config.media.url); } catch { return null; }
        if (u.origin !== base.origin || u.search || u.hash || u.username || u.password) return null;
        const m = /^\/(o|c)\/([A-Za-z0-9_-]{1,64})$/.exec(u.pathname);
        return m ? { kind: m[1] === 'c' ? 'clip' : 'photo', id: m[2] } : null;
    }
    async function mediaServed(kind, id) {
        try {
            const res = await (ctx.fetchImpl || fetch)(mediaUrl(kind, id), { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(5000) });
            if (res.status < 400) return 'served';
            return [401, 403, 404, 410].includes(res.status) ? 'missing' : 'unavailable';
        } catch { return 'unavailable'; }
    }
    const diaryOn = (res) => {
        if (config.diary.enabled) return true;
        problem(res, 404, 'tours.diary_off', 'The trip diary is not open yet.');
        return false;
    };
    const notServed = (res, state) => (state === 'missing'
        ? problem(res, 410, 'tours.media_withdrawn', 'OpenVibe.Media does not show that photo or clip to others, so it cannot go on a trip.')
        : problem(res, 503, 'tours.media_unavailable', 'OpenVibe.Media did not answer; try again shortly.'));

    r.post('/trips/:slug/media', async (req, res) => {
        if (!diaryOn(res)) return undefined;
        const p = person(req, res); if (!p) return undefined;
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (!b.place_id) return invalid(res, 'place_id is required', 'place_id');
        const ref = mediaRef(b.media_url);
        if (!ref) return invalid(res, `must be a photo (${config.media.url}/o/<id>) or clip (${config.media.url}/c/<id>) link`, 'media_url');
        if (b.caption != null && String(b.caption).length > 300) return invalid(res, 'at most 300 characters', 'caption');
        if (b.shared !== undefined && typeof b.shared !== 'boolean') return invalid(res, 'must be true or false', 'shared');
        const state = await mediaServed(ref.kind, ref.id);
        if (state !== 'served') return notServed(res, state);
        const out = await store.addTripMedia({ viewer: p, slug: String(req.params.slug || ''), placeId: String(b.place_id), kind: ref.kind, mediaId: ref.id, caption: b.caption, shared: b.shared === true });
        if (!out.ok) return refuse(res, out);
        return res.status(201).json({ ...out.entry, media_url: mediaUrl(out.entry.kind, out.entry.media_id) });
    });

    r.patch('/trips/:slug/media/:id', async (req, res) => {
        if (!diaryOn(res)) return undefined;
        const p = person(req, res); if (!p) return undefined;
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (typeof b.shared !== 'boolean') return invalid(res, 'must be true or false', 'shared');
        const slug = String(req.params.slug || ''); const id = String(req.params.id || '');
        const entry = await store.diaryEntry(p, slug, id);
        if (entry && entry.author_subject === p.subject && b.shared) {
            // Sharing asks Media again: an item withdrawn since it was added comes off the trip instead.
            const state = await mediaServed(entry.media_kind, entry.media_id);
            if (state === 'missing') await store.removeTripMedia({ viewer: p, slug, id });
            if (state !== 'served') return notServed(res, state);
        }
        const out = await store.shareTripMedia({ viewer: p, slug, id, shared: b.shared });
        if (!out.ok) return refuse(res, out);
        return res.json({ ...out.entry, media_url: mediaUrl(out.entry.kind, out.entry.media_id) });
    });

    r.delete('/trips/:slug/media/:id', async (req, res) => {
        if (!diaryOn(res)) return undefined;
        const p = person(req, res); if (!p) return undefined;
        const out = await store.removeTripMedia({ viewer: p, slug: String(req.params.slug || ''), id: String(req.params.id || '') });
        if (!out.ok) return refuse(res, out);
        return res.status(204).end();
    });

    return r;
}

module.exports = { createApi };
