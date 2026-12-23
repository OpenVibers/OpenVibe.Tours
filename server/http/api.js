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
        const diary = config.diary.enabled ? await visibleDiary(out.trip.id, subject) : null;
        // A diary entry can be taken off or withdrawn at any moment: a response that carries one is never kept by a cache.
        res.set('Cache-Control', out.mine || out.audience === 'people' || out.audience === 'private' || (diary && (diary.rows.length || !diary.checked)) ? 'private, no-store' : 'public, max-age=60');
        return res.json({ trip: out.trip, mine: out.mine, canEdit: out.canEdit, audience: out.audience, places: out.places, route: out.route, stays: out.stays,
            ...(diary ? { diary: diary.rows.map((e) => ({ ...store.wireDiary(e, subject), media_url: mediaUrl(e.media_kind, e.media_id) })) } : {}),
            // OpenVibe.Media did not answer: other people's shared entries are left out of this answer, not lost.
            ...(diary && !diary.checked ? { diary_incomplete: true } : {}) });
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

    // ── Trip diary (plan 227, off unless TOURS_DIARY and OV_MEDIA_INTERNAL_URL) ────────
    // Only an id on Media is kept. Whether an item may go on a trip, or be shown to others there, is Media's own answer
    // (server/diary-media.js): that type, owned by the entry's author, open to anyone with the link. Media is asked only
    // after Tours has decided the person may act here, so Tours never answers questions about items for strangers.
    const mediaUrl = (kind, id) => `${config.media.url}/${kind === 'clip' ? 'c' : 'o'}/${encodeURIComponent(id)}`;
    function mediaRef(raw) {
        let u; let base;
        try { u = new URL(String(raw || '')); base = new URL(config.media.url); } catch { return null; }
        if (u.origin !== base.origin || u.search || u.hash || u.username || u.password) return null;
        const m = /^\/(o|c)\/([A-Za-z0-9_-]{1,64})$/.exec(u.pathname);
        return m ? { kind: m[1] === 'c' ? 'clip' : 'photo', id: m[2] } : null;
    }
    /** Media's verdict on one item for one author: 'ok', 'withdrawn' (Media's authoritative no) or 'unavailable'. */
    async function mediaVerdict(kind, id, author) {
        const v = await ctx.diaryMedia.verdicts([{ kind, id }]);
        return v.state === 'answered' ? v.of(kind, id, author) : 'unavailable';
    }
    const diaryOn = (res) => {
        if (config.diary.enabled) return true;
        problem(res, 404, 'tours.diary_off', 'The trip diary is not open yet.');
        return false;
    };
    const notOk = (res, state) => (state === 'withdrawn'
        ? problem(res, 410, 'tours.media_withdrawn', 'OpenVibe.Media does not show that photo or clip to others as yours, so it cannot be shown on a trip.')
        : problem(res, 503, 'tours.media_unavailable', 'OpenVibe.Media did not answer; nothing changed. Try again shortly.'));

    /**
     * The diary a viewer who can open the trip sees. Their own entries always; another person's shared entry only
     * while Media still says it is that author's and open to others. An entry Media has withdrawn stops being shared
     * (its row stays, private to its author). When Media does not answer, others' entries are left out of this answer
     * and nothing is changed.
     */
    async function visibleDiary(tripId, subject) {
        const rows = await store.tripDiary(tripId, subject);
        const shared = rows.filter((e) => e.shared);
        if (!shared.length) return { rows, checked: true };
        const v = await ctx.diaryMedia.verdicts(shared.map((e) => ({ kind: e.media_kind, id: e.media_id })));
        if (v.state !== 'answered') return { rows: rows.filter((e) => e.author_subject === subject), checked: false };
        const withdrawn = shared.filter((e) => v.of(e.media_kind, e.media_id, e.author_subject) !== 'ok');
        // Only the state Media was asked about is withdrawn: a share made since then (on a newer version) stands.
        if (withdrawn.length) await store.withdrawTripMedia(withdrawn.map((e) => ({ id: e.id, version: e.version })));
        // Media can be slow: an entry unshared or taken off while it was asked is not shown. Read again, and show another
        // person's entry only when it is still shared at the very version Media confirmed.
        const confirmed = new Map(shared.filter((e) => !withdrawn.includes(e)).map((e) => [e.id, Number(e.version)]));
        const now = await store.tripDiary(tripId, subject);
        return {
            rows: now.filter((e) => e.author_subject === subject || (e.shared && confirmed.get(e.id) === Number(e.version))),
            checked: true,
        };
    }

    r.post('/trips/:slug/media', async (req, res) => {
        if (!diaryOn(res)) return undefined;
        const p = person(req, res); if (!p) return undefined;
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (!b.place_id) return invalid(res, 'place_id is required', 'place_id');
        const ref = mediaRef(b.media_url);
        if (!ref) return invalid(res, `must be a photo (${config.media.url}/o/<id>) or clip (${config.media.url}/c/<id>) link`, 'media_url');
        if (b.caption != null && String(b.caption).length > 300) return invalid(res, 'at most 300 characters', 'caption');
        if (b.shared !== undefined && typeof b.shared !== 'boolean') return invalid(res, 'must be true or false', 'shared');
        const slug = String(req.params.slug || ''); const placeId = String(b.place_id);
        // May this person put something on this stop at all? Decided before Media is asked anything.
        const target = await store.diaryTarget({ viewer: p, slug, placeId, kind: ref.kind, mediaId: ref.id });
        if (!target.ok) return refuse(res, target);
        const state = await mediaVerdict(ref.kind, ref.id, p.subject);
        if (state !== 'ok') return notOk(res, state);
        const out = await store.addTripMedia({ viewer: p, slug, placeId, kind: ref.kind, mediaId: ref.id, caption: b.caption, shared: b.shared === true });
        if (!out.ok) return refuse(res, out);
        res.set('Cache-Control', 'private, no-store');
        return res.status(201).json({ ...out.entry, media_url: mediaUrl(out.entry.kind, out.entry.media_id) });
    });

    r.patch('/trips/:slug/media/:id', async (req, res) => {
        if (!diaryOn(res)) return undefined;
        const p = person(req, res); if (!p) return undefined;
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (typeof b.shared !== 'boolean') return invalid(res, 'must be true or false', 'shared');
        const slug = String(req.params.slug || ''); const id = String(req.params.id || '');
        let version = null;
        if (b.shared) {
            // Only the author's own entry is checked with Media; anything else is answered without asking.
            const entry = await store.diaryEntry(p, slug, id);
            if (!entry) return problem(res, 404, 'tours.diary_not_found', 'no such entry');
            if (entry.author_subject !== p.subject) return problem(res, 403, 'tours.diary_author', 'only the person who added it can share it');
            version = Number(entry.version);
            const state = await mediaVerdict(entry.media_kind, entry.media_id, p.subject);
            // Withdrawn on Media: the entry stops being shared and stays the author's, private. Media silent: no change.
            if (state === 'withdrawn') await store.withdrawTripMedia([{ id: entry.id, version }]);
            if (state !== 'ok') return notOk(res, state);
        }
        // A share lands only on the version read before Media was asked: a newer unshare or a removal wins.
        const out = await store.shareTripMedia({ viewer: p, slug, id, shared: b.shared, version });
        if (!out.ok) return refuse(res, out);
        res.set('Cache-Control', 'private, no-store');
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
