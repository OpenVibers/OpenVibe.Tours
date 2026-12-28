'use strict';
/**
 * A place photo that can never be copied (its host answers 4xx, it is a GIF, it is over 4 MB) is marked tried, so the
 * photo pass moves on to other places. Only a 429, paused Media, a timeout or a server error wait for the next run.
 *
 *   node test/photo-refused.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { seed } = require('./helpers/seed');
const osm = require('../server/sources/osm');
const { createPhotoCache, resetPhotoPacing, REFUSED } = require('../server/places/photo-cache');
const { createPlacesJob } = require('../server/jobs/places');

const answer = (status, type = 'image/jpeg', length = '1000') => ({
    ok: status >= 200 && status < 300, status,
    headers: { get: (h) => (h === 'content-type' ? type : h === 'content-length' ? length : null) },
    arrayBuffer: async () => new Uint8Array(Number(length) > 10_000 ? 10 : Number(length)).buffer,
    text: async () => '',
});
const timedOut = () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); };

(async () => {
    await check('the photo cache tells a picture it can never copy from one to try again', async () => {
        const config = { oauth: { clientSecret: 'x' }, openData: { userAgent: 'test' }, drill: false };
        const db = { maybe: async () => null, exec: async () => {} };
        const image = { url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/K.jpg/1280px-K.jpg', sourceUrl: 'https://commons.wikimedia.org/wiki/File:K.jpg' };
        const objectsClient = { upload: async () => { throw new Error('nothing reaches Media here'); } };
        const tryWith = async (reply, n) => {
            resetPhotoPacing();
            const cache = createPhotoCache({ config, s: { db }, objectsClient, uploadGapMs: 0, log: { warn() {} }, fetchImpl: async () => reply() });
            return cache.attempt({ ...image, sourceUrl: `${image.sourceUrl}${n}` });
        };
        assert.strictEqual(await tryWith(() => answer(404), 1), REFUSED, '404');
        assert.strictEqual(await tryWith(() => answer(403), 2), REFUSED, '403');
        assert.strictEqual(await tryWith(() => answer(200, 'image/gif'), 3), REFUSED, 'a GIF');
        assert.strictEqual(await tryWith(() => answer(200, 'image/jpeg', '5000000'), 4), REFUSED, 'over 4 MB');
        assert.strictEqual(await tryWith(() => answer(429), 5), null, '429 waits');
        assert.strictEqual(await tryWith(() => answer(503), 6), null, 'a server error waits');
        assert.strictEqual(await tryWith(timedOut, 7), null, 'a timeout waits');
        // The callers that keep only a photo that is there still get null.
        resetPhotoPacing();
        const plain = createPhotoCache({ config, s: { db }, objectsClient, uploadGapMs: 0, log: { warn() {} }, fetchImpl: async () => answer(404) });
        assert.strictEqual(await plain.cache({ ...image, sourceUrl: `${image.sourceUrl}8` }), null);
        resetPhotoPacing();
    });

    // A place whose own photo is refused still has its Commons category's pictures: the next one that copies is its
    // photo, one that only failed for now defers the place, and only when every picture is refused is it marked tried.
    const siblings = async ({ primaryUrl, primary, sibling, copiedSibling = false }) => {
        resetPhotoPacing();
        const config = { drill: false, oauth: { clientSecret: 'x' }, media: {},
            openData: { userAgent: 'test', minIntervalMs: 0, radiusM: 3000, maxPerCity: 40 },
            upstreams: { wikidata: 'https://wikidata.test', commons: 'https://commons.test', wikipedia: 'https://wikipedia.test',
                openverse: 'https://openverse.test', overpass: 'https://overpass.test', places: '', timeoutMs: 5000 } };
        const credit = { Artist: { value: 'A photographer' }, LicenseShortName: { value: 'CC BY-SA 4.0' }, LicenseUrl: { value: 'https://creativecommons.org/licenses/by-sa/4.0/' } };
        const thumbs = { 'File:Primary.jpg': primaryUrl, 'File:Sibling.jpg': 'https://upload.wikimedia.org/wikipedia/commons/thumb/b/bb/Sibling.jpg/1280px-Sibling.jpg' };
        const json = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
        const downloads = [];
        const fetchImpl = async (u) => {
            const url = new URL(u);
            const q = url.searchParams;
            if (url.hostname === 'wikidata.test') return json({ entities: { Q900001: { id: 'Q900001', labels: { en: { value: 'Hill garden' } },
                claims: { P18: [{ mainsnak: { datavalue: { value: 'Primary.jpg' } } }], P373: [{ mainsnak: { datavalue: { value: 'Hill garden' } } }] }, sitelinks: {} } } });
            if (url.hostname === 'commons.test' && q.get('list') === 'categorymembers') return json({ query: { categorymembers: [{ title: 'File:Primary.jpg' }, { title: 'File:Sibling.jpg' }] } });
            if (url.hostname === 'commons.test') return json({ query: { pages: q.get('titles').split('|').map((title) => ({ title, imageinfo: [{ thumburl: thumbs[title], extmetadata: credit }] })) } });
            downloads.push(url.pathname);
            return /Primary/.test(url.pathname) ? primary() : sibling();
        };
        const siblingSource = 'https://commons.wikimedia.org/wiki/File%3ASibling.jpg';
        const db = { exec: async () => {}, maybe: async (sql, args) => (/tours_photo_assets/.test(sql) && copiedSibling && args[0] === siblingSource
            ? { media_url: 'https://media.test/sibling.jpg' } : null) };
        const saved = [];
        const store = { placesWithoutPhoto: async () => [{ id: 'plc_1', wikidata_id: 'Q900001', name: 'Hill garden' }],
            setPlacePhoto: async (id, p) => { saved.push(p); return !!p.imageUrl; } };
        const job = createPlacesJob({ config, s: { db }, store, fetchImpl, log: { log() {}, warn() {} } });
        const result = await job.photoPass({ limit: 10 });
        resetPhotoPacing();
        return { result, saved, downloads };
    };

    await check('a refused photo hands over to a sibling that is already copied', async () => {
        const { result, saved, downloads } = await siblings({ primaryUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Primary.jpg/1280px-Primary.jpg',
            primary: () => answer(404, 'text/html'), copiedSibling: true, sibling: () => { throw new Error('a copied sibling is not downloaded'); } });
        assert.ok(downloads.some((d) => /Primary/.test(d)), 'the place\'s own photo was asked for');
        assert.deepStrictEqual({ photos: result.photos, noPhoto: result.noPhoto, deferred: result.photosDeferred }, { photos: 1, noPhoto: 0, deferred: 0 }, JSON.stringify(result));
        assert.strictEqual(saved[0].imageUrl, 'https://media.test/sibling.jpg');
        assert.strictEqual(saved[0].imageCredit, 'A photographer');
        assert.deepStrictEqual(saved[0].gallery, [], 'the refused photo is not asked for again for the gallery');
    });

    await check('a refused photo whose sibling only failed for now defers the place', async () => {
        const { result, saved } = await siblings({ primaryUrl: 'https://pictures.example/Primary.jpg',
            primary: () => { throw new Error('a picture off the allowed hosts is never downloaded'); }, sibling: () => answer(503, 'text/html') });
        assert.deepStrictEqual({ photos: result.photos, noPhoto: result.noPhoto, deferred: result.photosDeferred }, { photos: 0, noPhoto: 0, deferred: 1 }, JSON.stringify(result));
        assert.deepStrictEqual(saved, [], 'not marked tried');
    });

    await check('a place whose every picture is refused is marked tried', async () => {
        const { result, saved } = await siblings({ primaryUrl: 'https://pictures.example/Primary.jpg',
            primary: () => { throw new Error('never downloaded'); }, sibling: () => answer(403, 'text/html') });
        assert.deepStrictEqual({ photos: result.photos, noPhoto: result.noPhoto, deferred: result.photosDeferred }, { photos: 0, noPhoto: 1, deferred: 0 }, JSON.stringify(result));
        assert.strictEqual(saved.length, 1);
    });

    const t = await boot();
    try {
        await seed(t);
        const city = await t.ctx.s.db.maybe('SELECT id FROM tours_cities ORDER BY created_at DESC LIMIT 1');
        // Only this place is bare and untried, so the pass looks at it alone. Q1490 has a Commons photo in the fixtures.
        await t.ctx.s.db.exec('UPDATE tours_places SET photo_tried_at = now()');
        const id = await t.ctx.store.upsertPlace({ ...osm.placeFromElement({ type: 'node', id: 93001, lat: 35.7, lon: 139.7,
            tags: { tourism: 'attraction', name: 'Hill garden', wikidata: 'Q1490' } }, city.id, new Date().toISOString()), rankScore: 900 });
        const triedAt = async () => (await t.ctx.s.db.maybe('SELECT photo_tried_at FROM tours_places WHERE id = $1', [id])).photo_tried_at;
        const pass = async (picture) => {
            resetPhotoPacing();
            await t.ctx.s.db.exec('UPDATE tours_places SET photo_tried_at = NULL, image_url = NULL WHERE id = $1', [id]);
            let downloads = 0;
            const fetchImpl = async (u, o) => {
                const host = new URL(u).hostname;
                if (/^(?:thumb|upload)\.wikimedia\.org$/.test(host)) { downloads += 1; return picture(); }
                if (host === 'wikimedia.org' || host === 'api.openverse.org') return answer(404, 'application/json');
                return globalThis.fetch(u, o);
            };
            const job = createPlacesJob({ config: { ...t.ctx.config, drill: false }, s: t.ctx.s, store: t.ctx.store, fetchImpl, log: { log() {}, warn() {} } });
            const result = await job.photoPass({ limit: 10 });
            assert.ok(downloads >= 1, 'the photo was asked for');
            return result;
        };

        await check('a photo that answers 404 or is a GIF marks the place tried, not deferred', async () => {
            for (const picture of [() => answer(404, 'text/html'), () => answer(200, 'image/gif')]) {
                const result = await pass(picture);
                assert.strictEqual(result.photosDeferred, 0, JSON.stringify(result));
                assert.strictEqual(result.noPhoto, 1);
                assert.ok(await triedAt(), 'photo_tried_at is set');
                assert.ok(!(await t.ctx.store.placesWithoutPhoto({ limit: 200 })).some((r) => r.id === id), 'not asked again this week');
            }
        });

        await check('a 429 or a timeout still waits for the next run', async () => {
            for (const picture of [() => answer(429, 'text/html'), timedOut]) {
                const result = await pass(picture);
                assert.strictEqual(result.photosDeferred, 1, JSON.stringify(result));
                assert.strictEqual(await triedAt(), null);
                assert.ok((await t.ctx.store.placesWithoutPhoto({ limit: 200 })).some((r) => r.id === id), 'asked again next run');
            }
            resetPhotoPacing();
        });
    } finally { await t.close(); }
    done();
})();
