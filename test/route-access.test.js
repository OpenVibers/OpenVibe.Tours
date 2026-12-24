'use strict';
/**
 * Step-free access on a route (plan 229): the burden of proof is on the route. A stop shows what OpenStreetMap reports
 * for its own place, with the link and the fetched date; a neighbour's tag, a gone place or no tag is "not known". The
 * paths between stops, toilets and rest stops have no source yet, so the page says so and never calls the route
 * step-free, even when every stop is. The page, the API and a trip's route say the same.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { stableId } = require('../server/store');
const osm = require('../server/sources/osm');

(async () => {
    const t = await boot();
    try {
        const db = t.ctx.s.db;
        const cityId = stableId('cty', 'Q597');
        await db.exec(`INSERT INTO tours_cities (id, slug, name, country, lat, lon, wikidata_id, source_url, fetched_at)
            VALUES ($1, 'lisbon', 'Lisbon', 'Portugal', 38.72, -9.13, 'Q597', 'https://www.wikidata.org/wiki/Q597', now())
            ON CONFLICT (id) DO NOTHING`, [cityId]);
        const at = '2026-12-01T10:00:00.000Z';
        const place = async (n, name, wheelchair) => {
            await t.ctx.store.upsertPlace(osm.placeFromElement({ type: 'node', id: 7700 + n, lat: 38.71 + n / 1000, lon: -9.13,
                tags: { tourism: 'attraction', name, ...(wheelchair ? { wheelchair } : {}) } }, cityId, at));
            return stableId('plc', `node:${7700 + n}`);
        };
        const castle = await place(1, 'Castle', 'yes');
        const museum = await place(2, 'Museum next door', 'yes');
        const tram = await place(3, 'Tram Stop', 'limited');
        const lookout = await place(4, 'Lookout', 'yes');
        const stairs = await place(5, 'Stairs Garden', 'no');
        const stop = (n, title, placeId) => ({ title, note: `Note ${n}.`, lat: 38.71 + n / 1000, lon: -9.13, placeId });
        const walk = (key, stops) => ({ key, slug: `lisbon-${key}`, title: `Lisbon: ${key}`, sourceUrl: 'https://en.wikivoyage.org/wiki/Lisbon', distanceM: 1500, durationMin: 30, stops });
        await t.ctx.store.replaceRoutesForCity(cityId, [
            walk('mixed', [stop(1, 'Castle', castle), stop(2, 'Cathedral', museum), stop(3, 'tram stop', tram), stop(4, 'Viewpoint', null)]),
            walk('tagged', [stop(1, 'Castle', castle), stop(2, 'Museum next door', museum), stop(4, 'Lookout', lookout), stop(1, 'Castle', castle)]),
            walk('blocked', [stop(1, 'Castle', castle), stop(5, 'Stairs Garden', stairs), stop(4, 'Lookout', lookout), stop(2, 'Museum next door', museum)]),
        ]);
        const mixed = stableId('rte', 'mixed');
        const api = async (id) => (await t.get(`/api/v1/routes/${id}`)).json().route;

        await check('a stop takes only its own place\'s OpenStreetMap tag; the paths are never assumed', async () => {
            const route = await api(mixed);
            assert.deepStrictEqual(route.stops.map((s) => s.access.status), ['step_free', 'unknown', 'partly', 'unknown'],
                'the Cathedral is linked to the museum 250 m away, whose ramp says nothing about it');
            assert.strictEqual(route.stops[0].access.source_url, 'https://www.openstreetmap.org/node/7701');
            assert.strictEqual(route.stops[0].access.basis, 'reported');
            assert.strictEqual(route.stops[0].access.fetched_at, at);
            assert.deepStrictEqual(route.access.stops, { step_free: 1, partly: 1, not_step_free: 0, unknown: 2 });
            assert.deepStrictEqual(route.access.paths, { count: 3, status: 'unknown' });
            assert.strictEqual(route.access.verdict, 'not_shown');
            assert.strictEqual(route.access.toilets, 'unknown');
        });

        await check('every stop reported step-free is still not a step-free route; one reported not step-free makes it not', async () => {
            const tagged = await api(stableId('rte', 'tagged'));
            assert.deepStrictEqual(tagged.stops.map((s) => s.access.status), ['step_free', 'step_free', 'step_free', 'step_free']);
            assert.strictEqual(tagged.access.verdict, 'not_shown');
            const html = (await t.get(`/routes/${tagged.id}`)).text;
            assert.match(html, /<h2>Step-free access<\/h2>\s*<p><strong>Not shown to be step-free\.<\/strong> The paths between stops have not been checked\.<\/p>/);
            assert.match(html, /Stops: 4 reported step-free\./);
            assert.doesNotMatch(html, /step-free route|route is step-free/i);
            const blocked = await api(stableId('rte', 'blocked'));
            assert.strictEqual(blocked.access.verdict, 'not_step_free');
            assert.deepStrictEqual(blocked.access.not_step_free_stops, [2]);
            assert.match((await t.get(`/routes/${blocked.id}`)).text, /<strong>Not step-free\.<\/strong> Stop 2 is reported without step-free access\./);
        });

        await check('the page shows each stop\'s access with its source, and what nobody checked, before the map', async () => {
            const html = (await t.get(`/routes/${mixed}`)).text;
            assert.ok(html.indexOf('id="tr-route-access"') < html.indexOf('id="tr-map"'), 'read before the map');
            assert.match(html, /Stops: 1 reported step-free, 1 reported partly step-free, 2 not known\./);
            assert.match(html, /The 3 paths between stops: not checked for steps, kerbs or slopes\./);
            assert.match(html, /Toilets and places to rest on the way: not listed yet\./);
            const lines = [...html.matchAll(/<p class="tr-fine tr-stop-access">([\s\S]*?)<\/p>/g)].map((m) => m[1]);
            assert.strictEqual(lines.length, 4, 'one line per stop in the list that works without the map');
            assert.match(lines[0], /^Access: Reported step-free · <a href="https:\/\/www\.openstreetmap\.org\/node\/7701" rel="noopener">OpenStreetMap<\/a> · fetched Dec 1, 2026$/);
            assert.strictEqual(lines[1], 'Access: not known.');
            assert.match(lines[2], /^Access: Reported partly step-free/);
            assert.strictEqual(lines[3], 'Access: not known.');
        });

        await check('a trip\'s route says the same as the route page', async () => {
            const kim = t.network.addUser('kim');
            const trip = (await t.get('/api/v1/trips', { as: kim, json: { title: 'Lisbon walk', city_slug: 'lisbon', starts_on: '2027-01-10', ends_on: '2027-01-12' } })).json();
            assert.strictEqual((await t.get(`/api/v1/trips/${trip.slug}/route`, { as: kim, json: { route_id: mixed } })).status, 200);
            const got = (await t.get(`/api/v1/trips/${trip.slug}`, { as: kim })).json();
            assert.deepStrictEqual(got.route.access, (await api(mixed)).access);
            assert.deepStrictEqual(got.route.stops.map((s) => s.access.status), ['step_free', 'unknown', 'partly', 'unknown']);
        });

        await check('a place re-tagged or gone after the route was built changes the stop on the next read', async () => {
            await t.ctx.store.upsertPlace(osm.placeFromElement({ type: 'node', id: 7703, lat: 38.713, lon: -9.13, tags: { tourism: 'attraction', name: 'Tram Stop' } }, cityId, at));
            await db.exec('DELETE FROM tours_places WHERE id = $1', [castle]);
            const route = await api(mixed);
            assert.deepStrictEqual(route.stops.map((s) => s.access.status), ['unknown', 'unknown', 'unknown', 'unknown']);
            assert.strictEqual(route.access.verdict, 'not_shown');
            assert.match((await t.get(`/routes/${mixed}`)).text, /Stops: 4 not known\./);
        });

        await check('a namesake across town is not the stop: the same name far from the stop is "not known"', async () => {
            // The routes job links a stop to any place in the city with its name, however far (jobs/routes.js): a second
            // "St Mary's Church" 5 km away, tagged step-free, says nothing about the one this walk goes to.
            const namesake = await place(6, "St Mary's Church", 'yes');
            const far = { title: "St Mary's Church", note: 'Note far.', lat: 38.716 + 0.045, lon: -9.13, placeId: namesake };
            const near = { title: "st mary's church", note: 'Note near.', lat: 38.7162, lon: -9.1302, placeId: namesake };
            await t.ctx.store.replaceRoutesForCity(cityId, [
                walk('namesake', [stop(4, 'Lookout', lookout), far, stop(5, 'Stairs Garden', stairs), near]),
            ]);
            const route = await api(stableId('rte', 'namesake'));
            assert.deepStrictEqual(route.stops.map((s) => s.access.status), ['step_free', 'unknown', 'not_step_free', 'step_free'],
                'the far one is not that church; the one by it is');
            assert.strictEqual(route.stops[1].access.source_url, null);
            assert.strictEqual(route.stops[3].access.source_url, 'https://www.openstreetmap.org/node/7706');
            assert.deepStrictEqual(route.access.stops, { step_free: 2, partly: 0, not_step_free: 1, unknown: 1 });
            const lines = [...(await t.get(`/routes/${route.id}`)).text.matchAll(/<p class="tr-fine tr-stop-access">([\s\S]*?)<\/p>/g)].map((m) => m[1]);
            assert.strictEqual(lines[1], 'Access: not known.');
        });
    } finally {
        await t.close();
    }
    done();
})();
