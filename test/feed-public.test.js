'use strict';
// GET /api/v1/feed/public (openvibe-shared/feed-source): Tours' newest routes for the OpenVibe feed, as Network's
// site-feeds reads them. Only public route pages, newest first by when each appeared, a licensed picture and a link
// each, paged by ?limit=, complete only when the whole list fits. A trip (private or shared) never appears.
const assert = require('assert');
const { normaliseItem, FEED_PATH } = require('openvibe-shared/feed-source');
const { boot, check, done } = require('./helpers/boot');
const { seed } = require('./helpers/seed');

const ORIGIN = 'https://openvibe.tours';
const CITY_PHOTO = 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Feed_city.jpg';
const STOP_PHOTO = 'https://upload.wikimedia.org/wikipedia/commons/c/cd/Feed_stop.jpg';
const TRIP_TITLE = 'Secret anniversary walk';

(async () => {
    const t = await boot();
    const db = t.ctx.s.db;
    const feed = async (q = '', headers = {}) => t.get(`${FEED_PATH}${q}`, { headers });
    try {
        await seed(t);
        const kim = t.network.addUser('kim');
        const trip = await t.get('/api/v1/trips', { as: kim, json: { title: TRIP_TITLE, city_slug: 'lisbon', starts_on: '2027-02-01', ends_on: '2027-02-03' } });
        assert.strictEqual(trip.status, 201, trip.text);
        // A time of its own for each route, oldest id first, and a later refresh that rewrites updated_at of the
        // oldest: the feed orders by when a route appeared, so the refresh must not move it to the top.
        const ids = (await db.many('SELECT id FROM tours_routes ORDER BY id')).map((r) => r.id);
        assert.ok(ids.length >= 2, `the seed made routes: ${ids.length}`);
        for (const [i, id] of ids.entries()) await db.exec("UPDATE tours_routes SET created_at = '2026-12-01T00:00:00Z'::timestamptz + make_interval(hours => $2) WHERE id = $1", [id, i]);
        await db.exec("UPDATE tours_routes SET updated_at = '2027-01-01T00:00:00Z' WHERE id = $1", [ids[0]]);
        const newest = ids[ids.length - 1];
        const city = await db.maybe('SELECT c.id FROM tours_routes r JOIN tours_cities c ON c.id = r.city_id WHERE r.id = $1', [newest]);
        const stopPlaces = (await db.many('SELECT place_id FROM tours_route_stops WHERE route_id = $1 AND place_id IS NOT NULL ORDER BY position', [newest])).map((r) => r.place_id);
        await db.exec('UPDATE tours_places SET image_url = NULL WHERE id = ANY($1::text[])', [stopPlaces]);
        await db.exec("UPDATE tours_cities SET image_url = $2, image_credit = 'Ana', image_license = 'CC BY-SA 4.0', image_source_url = 'https://commons.wikimedia.org/wiki/File:Feed_city.jpg' WHERE id = $1", [city.id, CITY_PHOTO]);

        let etag;
        await check('feed/public: every route, newest first, a link, a view ref and the shared shape', async () => {
            const r = await feed();
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
            assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=60');
            assert.ok(!r.headers.get('set-cookie'), 'no cookie');
            etag = r.headers.get('etag');
            assert.ok(etag, 'ETag');
            const body = JSON.parse(r.text);
            assert.strictEqual(body.site, 'tours');
            assert.strictEqual(body.site_name, 'Tours');
            assert.deepStrictEqual(body.items.map((it) => it.id), [...ids].reverse(), 'newest first by when it appeared');
            assert.strictEqual(body.coverage, 'complete');
            assert.strictEqual(body.complete, true);
            assert.strictEqual(body.total, ids.length);
            for (const it of body.items) {
                assert.deepStrictEqual(normaliseItem(it, { origin: ORIGIN }), it, `served as Network reads it: ${it.id}`);
                assert.strictEqual(it.type, 'route');
                assert.strictEqual(it.url, `${ORIGIN}/routes/${it.id}`);
                assert.strictEqual(it.view_ref, `tours:route:${it.id}`);
                assert.ok(Number.isSafeInteger(it.counts.stops));
            }
            assert.strictEqual(body.items[0].picture, CITY_PHOTO, 'the city photo when no stop has one');
            assert.strictEqual(body.items[0].at, new Date(Date.parse('2026-12-01T00:00:00Z') + (ids.length - 1) * 3600_000).toISOString());
        });

        await check('feed/public: a trip never appears, private or shared', async () => {
            const shared = await t.get(`/api/v1/trips/${trip.json().slug}`, { as: kim, method: 'PATCH', json: { visibility: 'shared' } });
            assert.strictEqual(shared.status, 200, shared.text);
            const r = await feed();
            assert.ok(!r.text.includes(TRIP_TITLE) && !r.text.includes('/trips/'), 'no trip in the feed');
            assert.ok(!r.text.includes(kim.subject), 'no person in the feed');
        });

        await check('feed/public: ETag answers 304, a stale one 200', async () => {
            assert.strictEqual((await feed('', { 'If-None-Match': etag })).status, 304);
            assert.strictEqual((await feed('', { 'If-None-Match': '"stale"' })).status, 200);
        });

        await check('feed/public: a licensed stop photo comes first; a photo without its credit never leaves', async () => {
            assert.ok(stopPlaces.length, 'the newest route has a stop on a place');
            await db.exec("UPDATE tours_places SET image_url = $2, image_credit = 'Rui', image_license = 'CC BY 4.0', image_source_url = 'https://commons.wikimedia.org/wiki/File:Feed_stop.jpg' WHERE id = $1", [stopPlaces[0], STOP_PHOTO]);
            let first = JSON.parse((await feed()).text).items[0];
            assert.strictEqual(first.picture, STOP_PHOTO);
            await db.exec('UPDATE tours_places SET image_credit = NULL WHERE id = ANY($1::text[])', [stopPlaces]);
            await db.exec('UPDATE tours_cities SET image_credit = NULL WHERE id = $1', [city.id]);
            first = JSON.parse((await feed()).text).items[0];
            assert.strictEqual(first.id, newest);
            assert.ok(!('picture' in first), `no unlicensed picture: ${first.picture}`);
        });

        await check('feed/public: ?limit= pages the list, and a cut list is not complete', async () => {
            const r = await feed('?limit=1');
            assert.strictEqual(r.status, 200, r.text);
            const body = JSON.parse(r.text);
            assert.deepStrictEqual(body.items.map((it) => it.id), [newest]);
            assert.strictEqual(body.complete, false);
            assert.strictEqual(body.coverage, 'continued');
            assert.strictEqual(JSON.parse((await feed('?limit=500')).text).items.length, ids.length, 'capped at 100, never an error');
        });
    } finally { await t.close(); }
    done();
})();
