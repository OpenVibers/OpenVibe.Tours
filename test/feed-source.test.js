'use strict';
// GET /api/v1/feed/public (openvibe-shared/feed-source): Tours' newest public self-guided routes for the one feed —
// the same public list the RSS/Atom feeds publish. Trips (private/shared) never appear.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { seed } = require('./helpers/seed');

(async () => {
    const t = await boot();
    try {
        await seed(t);
        const newest = await t.ctx.s.db.maybe('SELECT id, title, city_id FROM tours_routes ORDER BY updated_at DESC, id DESC LIMIT 1');
        const city = newest ? await t.ctx.s.db.maybe('SELECT name FROM tours_cities WHERE id = $1', [newest.city_id]) : null;
        await check('feed/public: newest public routes, site envelope, CORS, cache and ETag/304', async () => {
            assert.ok(newest, 'seed made a route');
            const r = await t.get('/api/v1/feed/public');
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
            assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=60');
            const etag = r.headers.get('etag');
            assert.ok(etag, 'ETag');
            const body = JSON.parse(r.text);
            assert.strictEqual(body.site, 'tours');
            assert.strictEqual(body.site_name, 'Tours');
            assert.ok(Array.isArray(body.items) && body.items.length > 0, 'items');
            assert.ok(Number.isFinite(Date.parse(body.generated_at)), 'generated_at');
            const first = body.items[0];
            assert.strictEqual(first.id, `route-${newest.id}`);
            assert.strictEqual(first.type, 'route');
            assert.strictEqual(first.kind, 'post');
            assert.strictEqual(first.url, `https://openvibe.tours/routes/${newest.id}`);
            assert.ok(first.title.startsWith(String(newest.title)), `title carries the route title: ${first.title}`);
            if (city) assert.ok(first.title.includes(city.name), `title carries the city: ${first.title}`);
            assert.ok(Number.isFinite(Date.parse(first.at)), 'at parses');
            assert.ok(!r.text.includes('/trips/'), 'private/shared trips stay out');
            const again = await t.get('/api/v1/feed/public', { headers: { 'If-None-Match': etag } });
            assert.strictEqual(again.status, 304);
            const stale = await t.get('/api/v1/feed/public', { headers: { 'If-None-Match': '"stale"' } });
            assert.strictEqual(stale.status, 200);
        });
        await check('feed/public: ?limit= caps the list', async () => {
            const r = await t.get('/api/v1/feed/public?limit=1');
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(JSON.parse(r.text).items.length, 1);
        });
    } finally { await t.close(); }
    done();
})();
