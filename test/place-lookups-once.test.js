'use strict';
/**
 * A place is looked up once, then answered from what Tours stored:
 *
 *   - the same place name asked again (page or API, any case or spacing) is answered from tours_place_lookup without a
 *     new Nominatim search, Wikidata or Commons request; a name with no place is remembered as none for a day; a lookup
 *     that expired, or one whose search failed, asks again;
 *   - a place with a Wikidata item but no English Wikipedia article is checked once a week, not on every view of
 *     /place/:id or /api/v1/places/:id; a failed check is not stored, so the next view asks again.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    try {
        const state = t.upstreams.state;
        const db = t.ctx.s.db;
        state.nominatim.seattle = [{
            name: 'Seattle', type: 'city', addresstype: 'city', lat: '47.6062', lon: '-122.3321',
            address: { city: 'Seattle', state: 'Washington', country: 'United States', country_code: 'us' },
            extratags: { wikidata: 'Q5083' },
        }];
        // Q6441303 has no entity in the stub Wikidata, so the garden has a Wikidata item and no English article.
        state.nominatim['kubota garden'] = [{
            name: 'Kubota Garden', type: 'garden', osm_type: 'way', osm_id: 42006992,
            lat: '47.51282', lon: '-122.26607', address: { city: 'Seattle' },
            extratags: { website: 'https://www.kubotagarden.org/', wikidata: 'Q6441303' },
        }];
        state.nominatim['space needle'] = [{
            name: 'Space Needle', type: 'attraction', osm_type: 'way', osm_id: 12903132,
            lat: '47.62051', lon: '-122.34929', address: { city: 'Seattle' }, extratags: {},
        }];
        const searches = () => state.requests.filter((r) => r.path === '/search').length;
        const openData = () => state.requests.filter((r) => ['/search', '/w/api.php', '/interpreter', '/sparql'].includes(r.path)).length;
        const gardenAsks = () => state.requests.filter((r) => r.path === '/w/api.php' && /Q6441303/.test(decodeURIComponent(r.query))).length;

        let garden;
        await check('the same place name asked again is answered from the stored place, without asking the sources', async () => {
            const first = await t.get('/api/v1/places?q=Kubota%20Garden');
            assert.strictEqual(first.status, 200, first.text);
            garden = first.json().place;
            assert.strictEqual(garden.name, 'Kubota Garden');
            assert.strictEqual(searches(), 2, 'one search for the place and one for its city');
            const before = openData();
            const again = await t.get('/api/v1/places?q=%20kubota%20%20GARDEN%20');
            assert.strictEqual(again.status, 200, again.text);
            assert.strictEqual(again.json().place.id, garden.id);
            const page = await t.get('/places?q=Kubota+Garden');
            assert.strictEqual(page.status, 303);
            assert.match(page.headers.get('location'), new RegExp(`${garden.id}$`));
            assert.strictEqual(openData(), before, 'no Nominatim, Wikidata or Commons request for a stored answer');
        });

        await check('a name with no place is remembered as none, and an expired lookup asks again', async () => {
            const before = searches();
            assert.strictEqual((await t.get('/api/v1/places?q=Nowhere%20at%20all')).status, 404);
            assert.strictEqual((await t.get('/api/v1/places?q=nowhere%20at%20all')).status, 404);
            assert.strictEqual((await t.get('/places?q=Nowhere+at+all')).status, 404);
            assert.strictEqual(searches(), before + 1, 'one search for three asks');
            const stored = await db.maybe('SELECT place_id, expires_at > now() + interval \'23 hours\' AS a_day FROM tours_place_lookup WHERE query = $1', ['nowhere at all']);
            assert.deepStrictEqual({ ...stored }, { place_id: null, a_day: true });
            await db.exec('UPDATE tours_place_lookup SET expires_at = now() - interval \'1 second\'');
            assert.strictEqual((await t.get('/api/v1/places?q=Nowhere%20at%20all')).status, 404);
            assert.strictEqual(searches(), before + 2, 'an expired "none" asks again');
            assert.strictEqual((await t.get('/api/v1/places?q=Kubota%20Garden')).json().place.id, garden.id);
            assert.strictEqual(searches(), before + 3, 'an expired place lookup asks again, and finds the same place');
        });

        await check('a failed search is not stored as none: the next ask searches again and finds it', async () => {
            const before = searches();
            state.down['/search'] = true;
            assert.strictEqual((await t.get('/api/v1/places?q=Space%20Needle')).status, 404);
            delete state.down['/search'];
            assert.strictEqual(await db.maybe('SELECT 1 FROM tours_place_lookup WHERE query = $1', ['space needle']), null);
            const found = await t.get('/api/v1/places?q=Space%20Needle');
            assert.strictEqual(found.status, 200, found.text);
            assert.strictEqual(found.json().place.name, 'Space Needle');
            assert.ok(searches() > before + 1, 'searched again after the failure');
        });

        await check('two asks at once make one search', async () => {
            await db.exec('DELETE FROM tours_place_lookup');
            const before = searches();
            const [a, b] = await Promise.all([t.get('/api/v1/places?q=Space%20Needle'), t.get('/api/v1/places?q=space%20needle')]);
            assert.strictEqual(a.status, 200);
            assert.strictEqual(b.json().place.id, a.json().place.id);
            assert.strictEqual(searches(), before + 1);
        });

        await check('a place without an English article is checked once a week, not on every view', async () => {
            // A place stored before this change has never been checked: its first view asks, the next ones do not.
            await db.exec('UPDATE tours_places SET guide_tried_at = NULL, description = NULL WHERE id = $1', [garden.id]);
            const before = gardenAsks();
            assert.strictEqual((await t.get(`/place/${garden.id}`)).status, 200);
            assert.strictEqual(gardenAsks(), before + 1);
            assert.strictEqual((await t.get(`/place/${garden.id}`)).status, 200);
            assert.strictEqual((await t.get(`/api/v1/places/${garden.id}`)).status, 200);
            assert.strictEqual(gardenAsks(), before + 1, 'later views answer without asking Wikidata');
            await db.exec('UPDATE tours_places SET guide_tried_at = now() - interval \'8 days\' WHERE id = $1', [garden.id]);
            assert.strictEqual((await t.get(`/api/v1/places/${garden.id}`)).status, 200);
            assert.strictEqual(gardenAsks(), before + 2, 'after a week it asks again');
        });

        await check('a failed guide check is not stored: the next view asks again', async () => {
            await db.exec('UPDATE tours_places SET guide_tried_at = NULL WHERE id = $1', [garden.id]);
            state.down['/w/api.php'] = true;
            const shown = await t.get(`/api/v1/places/${garden.id}`);
            delete state.down['/w/api.php'];
            assert.strictEqual(shown.status, 200, 'the page still answers with the stored place');
            assert.strictEqual((await db.maybe('SELECT guide_tried_at FROM tours_places WHERE id = $1', [garden.id])).guide_tried_at, null);
            const before = gardenAsks();
            await t.get(`/api/v1/places/${garden.id}`);
            assert.strictEqual(gardenAsks(), before + 1);
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { process.stdout.write(String(err.stack || err)); process.exit(1); });
