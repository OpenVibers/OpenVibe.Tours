'use strict';
/**
 * The trip diary on the trip page (plan 227), with plain forms and no JavaScript:
 *   - off by default: no form, and the form routes answer 404;
 *   - an entry added with the form sits under its place, private to its author; a reader of a link trip sees nothing;
 *   - Share shows it to people who can open the trip (and the page is then never publicly cached); the trip's
 *     audience does not change; Make private and Take off work the same way;
 *   - Media's no or silence is said in plain words and changes nothing; withdrawn media stops showing;
 *   - a stranger or another site cannot use the forms.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { seed } = require('./helpers/seed');

(async () => {
    const t = await boot({ env: { TOURS_DIARY: '1', OV_MEDIA_URL: 'https://openvibe.media', OV_MEDIA_INTERNAL_URL: 'http://127.0.0.1:9' } });
    try {
        await seed(t);
        const db = t.ctx.s.db;
        const kim = t.network.addUser('kim');
        const sam = t.network.addUser('sam');
        // Media's answer, by item: 'ok' | 'withdrawn'; media.down = no answer at all.
        const media = { verdict: new Map(), down: false };
        t.ctx.diaryMedia.verdicts = async () => (media.down ? { state: 'unavailable' }
            : { state: 'answered', of: (kind, id) => media.verdict.get(`${kind}:${id}`) || 'withdrawn' });

        const made = await t.get('/api/v1/trips', { as: kim, json: { title: 'Lisbon in November', city_slug: 'lisbon', starts_on: '2026-11-10', ends_on: '2026-11-14' } });
        const slug = made.json().slug;
        const place = await db.maybe('SELECT id FROM tours_places ORDER BY id LIMIT 1');
        assert.strictEqual((await t.get(`/api/v1/trips/${slug}/places`, { as: kim, json: { place_id: place.id } })).status, 201);
        const call = (p, o = {}) => t.get(p, { ...o, headers: { 'x-requested-with': 'ov-share', ...(o.headers || {}) } });
        const first = await call(`/api/v1/trip/${slug}/share`, { as: kim });
        const linked = await call(`/api/v1/trip/${slug}/share`, { as: kim, method: 'PUT', headers: { 'if-match': first.headers.get('etag') }, json: { audience: 'link' } });
        assert.strictEqual(linked.status, 200, linked.text);

        const photo = 'https://openvibe.media/o/ph0to1';
        const addForm = (as, form, o = {}) => t.get(`/trips/${slug}/diary`, { as, form: { place_id: place.id, ...form }, ...o });
        const saidAfter = (r) => { assert.strictEqual(r.status, 303, r.text); return new URL(r.headers.get('location'), 'https://x').searchParams.get('diary'); };
        const entryId = async () => (await db.maybe('SELECT id FROM tours_trip_media WHERE trip_id = (SELECT id FROM tours_trips WHERE slug = $1)', [slug])).id;

        await check('off by default: no diary form, and the form routes answer 404', async () => {
            t.config.diary.enabled = false;
            try {
                const page = await t.get(`/trips/${slug}`, { as: kim });
                assert.strictEqual(page.status, 200);
                assert.ok(!page.text.includes('Add a photo or clip'));
                assert.strictEqual((await addForm(kim, { media_url: photo })).status, 404);
            } finally { t.config.diary.enabled = true; }
        });

        await check('the form adds an entry under its place, private to its author', async () => {
            media.verdict.set('photo:ph0to1', 'ok');
            const page = await t.get(`/trips/${slug}`, { as: kim });
            assert.ok(page.text.includes('Add a photo or clip') && page.text.includes(`action="/trips/${slug}/diary"`));
            assert.strictEqual(saidAfter(await addForm(kim, { media_url: photo, caption: 'Tram 28 at dusk' })), 'added');
            const mine = await t.get(`/trips/${slug}?diary=added`, { as: kim });
            assert.ok(mine.text.includes('Only you can see it until you share it.'));
            assert.ok(mine.text.includes(`<img src="${photo}" alt="Tram 28 at dusk"`), 'the photo is drawn under its place');
            assert.ok(mine.text.includes('>Only you<') && mine.text.includes('>Share</button>') && mine.text.includes('>Take off</button>'));
            const reader = await t.get(`/trips/${slug}`);
            assert.strictEqual(reader.status, 200);
            assert.ok(!reader.text.includes(photo), 'a private entry never shows to a reader');
            assert.match(reader.headers.get('cache-control'), /public/);
        });

        await check('Share shows it to readers without changing who can open the trip; Make private hides it again', async () => {
            const id = await entryId();
            assert.strictEqual(saidAfter(await t.get(`/trips/${slug}/diary/${id}/share`, { as: kim, form: { shared: '1' } })), 'shared');
            const reader = await t.get(`/trips/${slug}`);
            assert.ok(reader.text.includes(`<img src="${photo}"`) && reader.text.includes('A traveler\'s shared photo'));
            assert.ok(!reader.text.includes('>Take off</button>') && !reader.text.includes('>Make private</button>'), 'a reader gets no switch');
            assert.doesNotMatch(reader.headers.get('cache-control'), /public/, 'a page with an entry is never cached publicly');
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}`, { as: kim })).json().audience, 'link');
            assert.ok((await t.get(`/trips/${slug}`, { as: kim })).text.includes('>Make private</button>'));
            assert.strictEqual(saidAfter(await t.get(`/trips/${slug}/diary/${id}/share`, { as: kim, form: { shared: '0' } })), 'unshared');
            assert.ok(!(await t.get(`/trips/${slug}`)).text.includes(photo));
        });

        await check('withdrawn or silent Media is said plainly and changes nothing', async () => {
            const id = await entryId();
            media.down = true;
            assert.strictEqual(saidAfter(await t.get(`/trips/${slug}/diary/${id}/share`, { as: kim, form: { shared: '1' } })), 'unavailable');
            assert.strictEqual(saidAfter(await addForm(kim, { media_url: 'https://openvibe.media/c/cl1p' })), 'unavailable');
            assert.ok((await t.get(`/trips/${slug}?diary=unavailable`, { as: kim })).text.includes('OpenVibe.Media did not answer. Nothing changed'));
            media.down = false;
            assert.strictEqual(saidAfter(await t.get(`/trips/${slug}/diary/${id}/share`, { as: kim, form: { shared: '1' } })), 'shared');
            media.verdict.set('photo:ph0to1', 'withdrawn');
            assert.ok(!(await t.get(`/trips/${slug}`)).text.includes(photo), 'withdrawn media stops showing');
            assert.strictEqual(saidAfter(await t.get(`/trips/${slug}/diary/${id}/share`, { as: kim, form: { shared: '1' } })), 'withdrawn');
            assert.strictEqual(saidAfter(await addForm(kim, { media_url: 'https://example.com/o/x' })), 'link');
            assert.strictEqual(Number(await db.value('SELECT COUNT(*) FROM tours_trip_media')), 1, 'nothing was added');
            assert.strictEqual((await db.maybe('SELECT shared FROM tours_trip_media WHERE id = $1', [id])).shared, false);
        });

        await check('an author who can only read the trip gets Make private and Take off, never Share', async () => {
            // sam put two photos on kim's trip while sam could edit it; now sam only reads it by its link.
            const { ids } = require('openvibe-contracts');
            const tripId = (await db.maybe('SELECT id FROM tours_trips WHERE slug = $1', [slug])).id;
            const [priv, open] = [`tdm_${ids.ulid()}`, `tdm_${ids.ulid()}`];
            await db.exec(`INSERT INTO tours_trip_media (id, trip_id, place_id, author_subject, media_kind, media_id, shared) VALUES
                ($1, $3, $4, $5, 'photo', 'sam1', false), ($2, $3, $4, $5, 'photo', 'sam2', true)`, [priv, open, tripId, place.id, sam.subject]);
            media.verdict.set('photo:sam1', 'ok');
            media.verdict.set('photo:sam2', 'ok');
            const mine = await t.get(`/trips/${slug}`, { as: sam });
            assert.strictEqual(mine.status, 200);
            const item = (mediaId) => mine.text.split('<li class="tr-diary-item">').find((x) => x.includes(`/o/${mediaId}"`));
            assert.ok(item('sam1') && item('sam2'), 'both are drawn for their author');
            assert.ok(!item('sam1').includes('>Share</button>'), 'no Share on a trip sam cannot edit');
            assert.ok(item('sam2').includes('>Make private</button>') && item('sam2').includes('>Take off</button>'));
            assert.strictEqual((await t.get(`/trips/${slug}/diary/${priv}/share`, { as: sam, form: { shared: '1' } })).status, 403, 'and the form refuses it');
            assert.strictEqual((await db.maybe('SELECT shared FROM tours_trip_media WHERE id = $1', [priv])).shared, false);
            assert.strictEqual(saidAfter(await t.get(`/trips/${slug}/diary/${open}/share`, { as: sam, form: { shared: '0' } })), 'unshared');
            assert.strictEqual(saidAfter(await t.get(`/trips/${slug}/diary/${priv}/remove`, { as: sam, form: {}, method: 'POST' })), 'removed');
            assert.strictEqual(saidAfter(await t.get(`/trips/${slug}/diary/${open}/remove`, { as: sam, form: {}, method: 'POST' })), 'removed');
        });

        await check('a stranger or another site cannot use the forms; Take off removes the entry', async () => {
            const id = await entryId();
            media.verdict.set('photo:ph0to2', 'ok');
            const stranger = await t.get(`/trips/${slug}/diary`, { as: sam, form: { place_id: place.id, media_url: 'https://openvibe.media/o/ph0to2' } });
            assert.ok(stranger.status === 403 || stranger.status === 404, `stranger: ${stranger.status}`);
            assert.strictEqual((await t.get(`/trips/${slug}/diary/${id}/remove`, { as: sam, form: {}, method: 'POST' })).status, 404);
            assert.strictEqual((await t.get(`/trips/${slug}/diary/${id}/remove`, { as: kim, form: {}, method: 'POST', origin: 'https://evil.example' })).status, 403);
            assert.strictEqual(Number(await db.value('SELECT COUNT(*) FROM tours_trip_media')), 1);
            assert.strictEqual(saidAfter(await t.get(`/trips/${slug}/diary/${id}/remove`, { as: kim, form: {}, method: 'POST' })), 'removed');
            assert.strictEqual(Number(await db.value('SELECT COUNT(*) FROM tours_trip_media')), 0);
        });
    } finally {
        await t.close();
    }
    done();
})();
