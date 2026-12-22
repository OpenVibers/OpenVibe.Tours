'use strict';
/**
 * The trip diary (plan 227): a traveler's own OpenVibe.Media photo or clip on a stop of a trip.
 *
 *   - off by default: no route, no diary in the trip's answer;
 *   - Tours takes an item only while Media serves it, and only an /o/ or /c/ link on Media itself;
 *   - an entry is private to its author until they share it, even from the trip's owner and editors;
 *   - sharing an entry never opens the trip: a private trip stays a 404 to others;
 *   - an item withdrawn on Media comes off the trip when sharing asks again, and taking an entry off (or its stop)
 *     removes it for everyone; a stranger cannot learn an entry exists;
 *   - account deletion erases the person's entries.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { seed } = require('./helpers/seed');

(async () => {
    // A stand-in for Media's public serving: a served item is 200, a private or deleted one is 404 (as Media answers).
    const served = new Set(['ph0to1', 'ph0to2', '42']);
    const media = await new Promise((resolve) => {
        const s = http.createServer((req, res) => {
            const m = /^\/(o|c)\/([^/?]+)$/.exec(req.url);
            res.statusCode = m && served.has(m[2]) ? 200 : 404;
            res.end();
        });
        s.listen(0, '127.0.0.1', () => resolve(s));
    });
    const mediaUrl = `http://127.0.0.1:${media.address().port}`;
    const t = await boot({ env: { OV_MEDIA_URL: mediaUrl, TOURS_DIARY: '1' } });
    try {
        await seed(t);
        const kim = t.network.addUser('kim');
        const bo = t.network.addUser('bo');
        const sam = t.network.addUser('sam');
        const made = await t.get('/api/v1/trips', { as: kim, json: { title: 'Lisbon in November', city_slug: 'lisbon', starts_on: '2026-11-10', ends_on: '2026-11-14' } });
        const slug = made.json().slug;
        const place = await t.ctx.s.db.maybe('SELECT id FROM tours_places ORDER BY id LIMIT 1');
        assert.strictEqual((await t.get(`/api/v1/trips/${slug}/places`, { as: kim, json: { place_id: place.id } })).status, 201);
        const call = (pathname, o = {}) => t.get(pathname, { ...o, headers: { 'x-requested-with': 'ov-share', ...(o.headers || {}) } });
        const first = await call(`/api/v1/trip/${slug}/share`, { as: kim });
        const editors = await call(`/api/v1/trip/${slug}/share`, { as: kim, method: 'PUT', headers: { 'if-match': first.headers.get('etag') },
            json: { audience: 'people', members: [{ name: 'bo', role: 'editor' }] } });
        assert.strictEqual(editors.status, 200, editors.text);
        const add = (as, body) => t.get(`/api/v1/trips/${slug}/media`, { as, json: { place_id: place.id, ...body } });
        const diaryOf = async (as) => (await t.get(`/api/v1/trips/${slug}`, { as })).json().diary;

        await check('off by default: the routes answer tours.diary_off and the trip carries no diary', async () => {
            t.config.diary.enabled = false;
            try {
                const r = await add(kim, { media_url: `${mediaUrl}/o/ph0to1` });
                assert.strictEqual(r.status, 404);
                assert.strictEqual(r.json().code, 'tours.diary_off');
                assert.strictEqual((await t.get(`/api/v1/trips/${slug}`, { as: kim })).json().diary, undefined);
            } finally { t.config.diary.enabled = true; }
            assert.strictEqual(require('../server/config').load({}).diary.enabled, false, 'no TOURS_DIARY, no diary');
        });

        await check('only a Media item Media serves, by an /o/ or /c/ link on Media itself, on a stop of the trip', async () => {
            for (const url of ['https://example.com/o/ph0to1', `${mediaUrl}/f/ph0to1`, `${mediaUrl}/o/ph0to1?x=1`, 'not a url']) {
                const r = await add(kim, { media_url: url });
                assert.strictEqual(r.status, 400, url);
                assert.strictEqual(r.json().code, 'tours.invalid');
            }
            const hidden = await add(kim, { media_url: `${mediaUrl}/o/private1` });
            assert.strictEqual(hidden.status, 410, 'Media does not show it: not on a trip');
            assert.strictEqual(hidden.json().code, 'tours.media_withdrawn');
            const other = await t.ctx.s.db.maybe('SELECT id FROM tours_places WHERE id <> $1 ORDER BY id LIMIT 1', [place.id]);
            assert.strictEqual((await add(kim, { place_id: other.id, media_url: `${mediaUrl}/o/ph0to1` })).status, 400, 'not a stop of this trip');
            assert.strictEqual((await add(sam, { media_url: `${mediaUrl}/o/ph0to1` })).status, 403, 'not their trip to edit');
        });

        let kimPhoto; let boClip;
        await check('an entry is private by default, even from the trip\'s owner and its editors', async () => {
            const a = await add(kim, { media_url: `${mediaUrl}/o/ph0to1`, caption: 'Tram 28 at dawn' });
            assert.strictEqual(a.status, 201, a.text);
            kimPhoto = a.json();
            assert.strictEqual(kimPhoto.shared, false);
            assert.strictEqual(kimPhoto.kind, 'photo');
            assert.strictEqual(kimPhoto.media_url, `${mediaUrl}/o/ph0to1`);
            const b = await add(bo, { media_url: `${mediaUrl}/c/42` });
            assert.strictEqual(b.status, 201, b.text);
            boClip = b.json();
            assert.strictEqual(boClip.kind, 'clip');
            assert.strictEqual((await add(kim, { media_url: `${mediaUrl}/o/ph0to1` })).status, 409, 'once per stop');
            assert.deepStrictEqual((await diaryOf(kim)).map((e) => e.id), [kimPhoto.id]);
            assert.deepStrictEqual((await diaryOf(bo)).map((e) => e.id), [boClip.id]);
            assert.ok(!JSON.stringify(await diaryOf(kim)).includes('usr_'), 'no author subject in the answer');
        });

        await check('sharing an entry shows it to people who can open the trip, and never opens the trip', async () => {
            const shared = await t.get(`/api/v1/trips/${slug}/media/${boClip.id}`, { as: bo, method: 'PATCH', json: { shared: true } });
            assert.strictEqual(shared.status, 200, shared.text);
            assert.strictEqual(shared.json().shared, true);
            assert.deepStrictEqual((await diaryOf(kim)).map((e) => e.id), [kimPhoto.id, boClip.id]);
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}`, { as: sam })).status, 404, 'the trip is still not sam\'s to open');
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}`)).status, 404);
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}`, { as: kim })).headers.get('cache-control'), 'private, no-store');
            const notAuthor = await t.get(`/api/v1/trips/${slug}/media/${boClip.id}`, { as: kim, method: 'PATCH', json: { shared: false } });
            assert.strictEqual(notAuthor.status, 403, 'only its author shares or unshares it');
            const unseen = await t.get(`/api/v1/trips/${slug}/media/${kimPhoto.id}`, { as: bo, method: 'PATCH', json: { shared: true } });
            assert.strictEqual(unseen.status, 404, 'another person\'s private entry is not there');
            for (const method of ['PATCH', 'DELETE']) {
                const stranger = await t.get(`/api/v1/trips/${slug}/media/${boClip.id}`, { as: sam, method, json: method === 'PATCH' ? { shared: false } : undefined });
                assert.strictEqual(stranger.status, 404, `${method}: a stranger cannot learn an entry exists`);
            }
        });

        await check('withdrawn on Media: sharing asks again and takes it off; taking it off removes it for everyone', async () => {
            const c = await add(kim, { media_url: `${mediaUrl}/o/ph0to2` });
            assert.strictEqual(c.status, 201);
            served.delete('ph0to2');
            const late = await t.get(`/api/v1/trips/${slug}/media/${c.json().id}`, { as: kim, method: 'PATCH', json: { shared: true } });
            assert.strictEqual(late.status, 410);
            assert.ok(!(await diaryOf(kim)).some((e) => e.id === c.json().id), 'off the trip');
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}/media/${boClip.id}`, { as: kim, method: 'DELETE' })).status, 204, 'the trip\'s owner may take it off');
            assert.ok(!(await diaryOf(bo)).some((e) => e.id === boClip.id), 'gone for its author too');
            assert.ok(!(await diaryOf(kim)).some((e) => e.id === boClip.id));
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}/places/${place.id}`, { as: kim, method: 'DELETE' })).status, 204);
            assert.deepStrictEqual(await diaryOf(kim), [], 'removing the stop removes its entries');
        });

        await check('account deletion erases the person\'s entries', async () => {
            const { TABLES } = require('../server/identity/account-data');
            assert.ok(TABLES.some((x) => x.table === 'tours_trip_media' && x.subject === 'author_subject' && x.erase === 'delete'));
        });
    } finally {
        await t.close();
        await new Promise((r) => media.close(r));
    }
    done();
})();
