'use strict';
/**
 * The trip diary (plan 227): a traveler's own OpenVibe.Media photo or clip on a stop of a trip.
 *
 *   - off by default, and off while Media's own lookup is not configured;
 *   - authoritative proof: an item goes on a trip, or is shown to others, only while Media's lookup answers that it is
 *     that type, owned by the entry's author and open to anyone with the link; a public URL that loads proves nothing;
 *   - Media is asked only after Tours has decided the person may act on that trip and stop;
 *   - an entry is private to its author until they share it, even from the trip's owner and editors;
 *   - sharing an entry never opens the trip: a private trip stays a 404 to others;
 *   - withdrawal and reads: a withdrawn item stops being shared (the author's row stays, private); when Media does not
 *     answer, others' entries are left out and nothing is changed or deleted;
 *   - a share decided before a newer unshare, or a removal, never lands, in either order;
 *   - a read held at a slow Media never shows an entry unshared or taken off meanwhile, and its stale withdrawal
 *     never undoes a newer share;
 *   - two authors' entries of the same item are independent;
 *   - account export carries the person's entries and deletion erases only theirs;
 *   - an editor taken off a trip can still unshare and take off their own entry, and nothing else.
 */
const assert = require('assert');
const http = require('http');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, check, done } = require('./helpers/boot');
const { seed } = require('./helpers/seed');

const SECRET = `fixture_${'diary'.repeat(8)}`;

(async () => {
    // A stand-in for OpenVibe.Media: its loopback object lookup (the authority) and its public serving, which answers
    // every /o/ and /c/ link with 200 so that a check trusting public serving would let anything through.
    const items = new Map(); // `kind:id` → { type, owner_subject, audience }
    const media = { requests: [], lookups: [], down: false, malformed: false, hold: null };
    const server = await new Promise((resolve) => {
        const s = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', async () => {
                media.requests.push(`${req.method} ${req.url}`);
                // A hold delays the request before Media looks (slow to arrive) or, with answerFirst, Media's answer
                // once given (slow to come back: the answer describes the moment Media looked).
                const h = media.hold; media.hold = null;
                if (h && !h.answerFirst) { h.arrived(); await h.released; }
                if (req.method === 'POST' && req.url === '/internal/objects/lookup') {
                    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
                    media.lookups.push({ auth: req.headers.authorization || '', refs: body.refs });
                    const down = media.down;
                    const out = (body.refs || []).map((r) => {
                        const it = items.get(`${r.kind}:${r.id}`);
                        return it ? { kind: r.kind, id: r.id, found: true, ...it } : { kind: r.kind, id: r.id, found: false };
                    });
                    const answer = JSON.stringify({ items: media.malformed ? out.slice(1) : out });
                    if (h && h.answerFirst) { h.arrived(); await h.released; }
                    if (down) { res.statusCode = 503; return res.end(); }
                    res.setHeader('Content-Type', 'application/json');
                    return res.end(answer);
                }
                if (h && h.answerFirst) { h.arrived(); await h.released; }
                res.statusCode = /^\/(o|c)\/[^/?]+$/.test(req.url) ? 200 : 404;
                return res.end();
            });
        });
        s.listen(0, '127.0.0.1', () => resolve(s));
    });
    const mediaUrl = `http://127.0.0.1:${server.address().port}`;
    /** Hold Media's next answer until released: the request is in flight, as on a slow network. */
    const holdNext = ({ answerFirst = false } = {}) => {
        let arrived; let release;
        const h = { arrived: null, answerFirst, released: new Promise((r) => { release = r; }) };
        const seen = new Promise((r) => { arrived = r; });
        h.arrived = arrived;
        media.hold = h;
        return { seen, release };
    };

    const sent = [];
    const accountSend = async (path, body) => { sent.push({ path, body }); return new Response('{}', { status: 201, headers: { 'Content-Type': 'application/json' } }); };
    const t = await boot({ env: { OV_MEDIA_URL: mediaUrl, OV_MEDIA_INTERNAL_URL: mediaUrl, TOURS_DIARY: '1', TOURS_EVENTS_SECRET: SECRET }, accountSend });
    try {
        await seed(t);
        const db = t.ctx.s.db;
        const kim = t.network.addUser('kim');
        const bo = t.network.addUser('bo');
        const sam = t.network.addUser('sam');
        const own = (u, kind, id, audience = 'public') => items.set(`${kind}:${id}`, { type: kind, owner_subject: u.subject, audience });
        const made = await t.get('/api/v1/trips', { as: kim, json: { title: 'Lisbon in November', city_slug: 'lisbon', starts_on: '2026-11-10', ends_on: '2026-11-14' } });
        const slug = made.json().slug;
        const place = await db.maybe('SELECT id FROM tours_places ORDER BY id LIMIT 1');
        assert.strictEqual((await t.get(`/api/v1/trips/${slug}/places`, { as: kim, json: { place_id: place.id } })).status, 201);
        const call = (pathname, o = {}) => t.get(pathname, { ...o, headers: { 'x-requested-with': 'ov-share', ...(o.headers || {}) } });
        const first = await call(`/api/v1/trip/${slug}/share`, { as: kim });
        const editors = await call(`/api/v1/trip/${slug}/share`, { as: kim, method: 'PUT', headers: { 'if-match': first.headers.get('etag') },
            json: { audience: 'people', members: [{ name: 'bo', role: 'editor' }] } });
        assert.strictEqual(editors.status, 200, editors.text);
        const add = (as, body) => t.get(`/api/v1/trips/${slug}/media`, { as, json: { place_id: place.id, ...body } });
        const share = (as, id, shared) => t.get(`/api/v1/trips/${slug}/media/${id}`, { as, method: 'PATCH', json: { shared } });
        const tripOf = async (as) => (await t.get(`/api/v1/trips/${slug}`, { as })).json();
        const diaryOf = async (as) => (await tripOf(as)).diary;
        const rowOf = (id) => db.maybe('SELECT shared, version FROM tours_trip_media WHERE id = $1', [id]);

        await check('off by default, and off while Media\'s own lookup is not configured', async () => {
            const { load } = require('../server/config');
            assert.strictEqual(load({}).diary.enabled, false, 'no TOURS_DIARY, no diary');
            assert.strictEqual(load({ TOURS_DIARY: '1' }).diary.enabled, false, 'no authoritative Media lookup, no diary');
            assert.strictEqual(load({ TOURS_DIARY: '1', OV_MEDIA_INTERNAL_URL: 'http://127.0.0.1:1' }).diary.enabled, true);
            t.config.diary.enabled = false;
            try {
                const r = await add(kim, { media_url: `${mediaUrl}/o/ph0to1` });
                assert.strictEqual(r.status, 404);
                assert.strictEqual(r.json().code, 'tours.diary_off');
                assert.strictEqual((await tripOf(kim)).diary, undefined);
            } finally { t.config.diary.enabled = true; }
        });

        await check('Media is asked only after Tours decided the person may act on that trip and stop', async () => {
            own(kim, 'photo', 'ph0to1');
            const before = media.requests.length;
            const stranger = await add(sam, { media_url: `${mediaUrl}/o/ph0to1` });
            assert.strictEqual(stranger.status, 403, 'not their trip to edit');
            const other = await db.maybe('SELECT id FROM tours_places WHERE id <> $1 ORDER BY id LIMIT 1', [place.id]);
            assert.strictEqual((await add(kim, { place_id: other.id, media_url: `${mediaUrl}/o/ph0to1` })).status, 400, 'not a stop of this trip');
            assert.strictEqual((await t.get('/api/v1/trips/trip-000000000000000000000000/media', { as: kim, json: { place_id: place.id, media_url: `${mediaUrl}/o/ph0to1` } })).status, 404);
            for (const url of ['https://example.com/o/ph0to1', `${mediaUrl}/f/ph0to1`, `${mediaUrl}/o/ph0to1?x=1`, 'not a url']) {
                const r = await add(kim, { media_url: url });
                assert.strictEqual(r.status, 400, url);
                assert.strictEqual(r.json().code, 'tours.invalid');
            }
            assert.deepStrictEqual(media.requests.slice(before), [], 'nothing was asked of Media for a request Tours refuses');
        });

        await check('authoritative proof: only Media\'s answer that it is that type, the author\'s own and open to others', async () => {
            const refused = async (id, why, path = 'o') => {
                const r = await add(kim, { media_url: `${mediaUrl}/${path}/${id}` });
                assert.strictEqual(r.status, 410, `${why}: ${r.text}`);
                assert.strictEqual(r.json().code, 'tours.media_withdrawn');
            };
            own(bo, 'photo', 'bos1');
            await refused('bos1', 'publicly served, but Media says it is bo\'s');
            items.set('photo:vid1', { type: 'clip', owner_subject: kim.subject, audience: 'public' });
            await refused('vid1', 'Media says it is not a photo');
            own(kim, 'photo', 'priv1', 'private');
            await refused('priv1', 'Media keeps it private');
            own(kim, 'photo', 'ppl1', 'people');
            await refused('ppl1', 'Media shows it to named people only');
            await refused('gone1', 'Media has no such item');
            media.down = true;
            const down = await add(kim, { media_url: `${mediaUrl}/o/ph0to1` });
            media.down = false;
            assert.strictEqual(down.status, 503);
            assert.strictEqual(down.json().code, 'tours.media_unavailable');
            media.malformed = true;
            assert.strictEqual((await add(kim, { media_url: `${mediaUrl}/o/ph0to1` })).status, 503, 'an answer that does not cover the item proves nothing');
            media.malformed = false;
            assert.strictEqual(Number(await db.value('SELECT COUNT(*)::int FROM tours_trip_media')), 0, 'nothing went on the trip');
            const last = media.lookups[media.lookups.length - 1];
            assert.match(last.auth, /^Bearer \S+$/, 'Tours asks with its service token');
            const claims = JSON.parse(Buffer.from(last.auth.split(' ')[1].split('.')[1], 'base64url').toString());
            assert.ok([].concat(claims.aud).includes('openvibe.media') && claims.cap.includes('media.object.lookup'), JSON.stringify(claims));
            assert.ok(!media.requests.some((x) => /^(HEAD|GET) \/(o|c)\//.test(x)), 'public serving is never taken as proof');
        });

        let kimPhoto; let boClip;
        await check('an entry is private by default, even from the trip\'s owner and its editors', async () => {
            const a = await add(kim, { media_url: `${mediaUrl}/o/ph0to1`, caption: 'Tram 28 at dawn' });
            assert.strictEqual(a.status, 201, a.text);
            kimPhoto = a.json();
            assert.strictEqual(kimPhoto.shared, false);
            assert.strictEqual(kimPhoto.kind, 'photo');
            assert.strictEqual(kimPhoto.media_url, `${mediaUrl}/o/ph0to1`);
            own(bo, 'clip', '42');
            const b = await add(bo, { media_url: `${mediaUrl}/c/42` });
            assert.strictEqual(b.status, 201, b.text);
            boClip = b.json();
            assert.strictEqual(boClip.kind, 'clip');
            assert.strictEqual((await add(kim, { media_url: `${mediaUrl}/o/ph0to1` })).status, 409, 'once per stop for its author');
            assert.deepStrictEqual((await diaryOf(kim)).map((e) => e.id), [kimPhoto.id]);
            assert.deepStrictEqual((await diaryOf(bo)).map((e) => e.id), [boClip.id]);
            assert.ok(!JSON.stringify(await diaryOf(kim)).includes('usr_'), 'no author subject in the answer');
        });

        await check('sharing an entry shows it to people who can open the trip, and never opens the trip', async () => {
            const shared = await share(bo, boClip.id, true);
            assert.strictEqual(shared.status, 200, shared.text);
            assert.strictEqual(shared.json().shared, true);
            assert.deepStrictEqual((await diaryOf(kim)).map((e) => e.id), [kimPhoto.id, boClip.id]);
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}`, { as: sam })).status, 404, 'the trip is still not sam\'s to open');
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}`)).status, 404);
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}`, { as: kim })).headers.get('cache-control'), 'private, no-store');
            const before = media.requests.length;
            assert.strictEqual((await share(kim, boClip.id, false)).status, 403, 'only its author shares or unshares it');
            assert.strictEqual((await share(kim, boClip.id, true)).status, 403);
            assert.strictEqual((await share(bo, kimPhoto.id, true)).status, 404, 'another person\'s private entry is not there');
            for (const method of ['PATCH', 'DELETE']) {
                const stranger = await t.get(`/api/v1/trips/${slug}/media/${boClip.id}`, { as: sam, method, json: method === 'PATCH' ? { shared: true } : undefined });
                assert.strictEqual(stranger.status, 404, `${method}: a stranger cannot learn an entry exists`);
            }
            assert.deepStrictEqual(media.requests.slice(before), [], 'no Media lookup for anyone but the entry\'s author');
        });

        await check('withdrawal and reads: a withdrawn item stops being shared, its row stays; Media silent changes nothing', async () => {
            // bo makes the clip private on Media: it disappears from kim's view, and bo keeps the entry, private.
            own(bo, 'clip', '42', 'private');
            assert.ok(!(await diaryOf(kim)).some((e) => e.id === boClip.id), 'withdrawn: not shown to others');
            assert.deepStrictEqual(await rowOf(boClip.id).then((r) => r && r.shared), false, 'the row stays, no longer shared');
            const mine = (await diaryOf(bo)).find((e) => e.id === boClip.id);
            assert.ok(mine && mine.shared === false, 'its author still has it');
            own(bo, 'clip', '42');
            assert.ok(!(await diaryOf(kim)).some((e) => e.id === boClip.id), 'open again on Media: still private until bo shares it again');

            // Sharing an item Media has withdrawn: 410, and the private row stays.
            own(kim, 'photo', 'ph0to2');
            const c = (await add(kim, { media_url: `${mediaUrl}/o/ph0to2` })).json();
            items.delete('photo:ph0to2');
            const late = await share(kim, c.id, true);
            assert.strictEqual(late.status, 410);
            assert.deepStrictEqual(await rowOf(c.id).then((r) => r && r.shared), false, 'the author\'s private row is not deleted');
            assert.ok((await diaryOf(kim)).some((e) => e.id === c.id && !e.shared));

            // Media does not answer: kim's shared photo is left out of bo's view, and no row changes.
            assert.strictEqual((await share(kim, kimPhoto.id, true)).status, 200);
            media.down = true;
            const out = await tripOf(bo);
            const sharing = await share(kim, c.id, true);
            media.down = false;
            assert.ok(!out.diary.some((e) => e.id === kimPhoto.id), 'unconfirmed: not shown to others');
            assert.strictEqual(out.diary_incomplete, true);
            assert.strictEqual(sharing.status, 503);
            assert.deepStrictEqual(await rowOf(kimPhoto.id).then((r) => r && r.shared), true, 'a transient failure unshares nothing');
            assert.deepStrictEqual(await rowOf(c.id).then((r) => r && r.shared), false, 'and deletes nothing');
            assert.ok((await diaryOf(bo)).some((e) => e.id === kimPhoto.id), 'Media back: shown again');
        });

        await check('Share and Unshare in both orders, and a removal, while Media is asked', async () => {
            // A share in flight, then a newer unshare: the unshare wins and the late share is refused.
            const held = holdNext();
            const pending = share(kim, kimPhoto.id, true);
            await held.seen;
            const off = await share(kim, kimPhoto.id, false);
            assert.strictEqual(off.status, 200);
            assert.strictEqual(off.json().shared, false);
            held.release();
            const lateShare = await pending;
            assert.strictEqual(lateShare.status, 409, lateShare.text);
            assert.strictEqual(lateShare.json().code, 'tours.diary_changed');
            assert.deepStrictEqual(await rowOf(kimPhoto.id).then((r) => r.shared), false, 'the newer unshare stands');
            assert.ok(!(await diaryOf(bo)).some((e) => e.id === kimPhoto.id));

            // An unshare, then a share: the share lands.
            assert.strictEqual((await share(kim, kimPhoto.id, false)).status, 200);
            const on = await share(kim, kimPhoto.id, true);
            assert.strictEqual(on.status, 200);
            assert.ok((await diaryOf(bo)).some((e) => e.id === kimPhoto.id && e.shared));

            // A share in flight, then the entry is taken off: the share answers 404, not an error, and nothing returns.
            own(kim, 'photo', 'ph0to3');
            const d = (await add(kim, { media_url: `${mediaUrl}/o/ph0to3` })).json();
            const held2 = holdNext();
            const pending2 = share(kim, d.id, true);
            await held2.seen;
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}/media/${d.id}`, { as: kim, method: 'DELETE' })).status, 204);
            held2.release();
            const afterDelete = await pending2;
            assert.strictEqual(afterDelete.status, 404, afterDelete.text);
            assert.strictEqual(afterDelete.json().code, 'tours.diary_not_found');
            assert.strictEqual(await rowOf(d.id), null);

            // Taken off in the last moment, between the store reading the entry and writing the share: 404, not a 500.
            own(kim, 'photo', 'ph0to4');
            const e = (await add(kim, { media_url: `${mediaUrl}/o/ph0to4` })).json();
            const maybe = db.maybe;
            db.maybe = async (sql, values) => {
                if (/^UPDATE tours_trip_media SET shared/.test(String(sql))) await db.exec('DELETE FROM tours_trip_media WHERE id = $1', [e.id]);
                return maybe.call(db, sql, values);
            };
            let raced;
            try { raced = await share(kim, e.id, true); } finally { db.maybe = maybe; }
            assert.strictEqual(raced.status, 404, raced.text);
            assert.strictEqual(raced.json().code, 'tours.diary_not_found');
        });

        await check('the same Share sent twice (a double click, a retry after a lost reply) answers shared both times', async () => {
            // The first Share is held at Media (its reply is slow, the client retries); the retry lands first.
            own(kim, 'photo', 'twice1');
            const a = (await add(kim, { media_url: `${mediaUrl}/o/twice1` })).json();
            const held = holdNext();
            const first = share(kim, a.id, true);
            await held.seen;
            const retry = await share(kim, a.id, true);
            assert.strictEqual(retry.status, 200, retry.text);
            held.release();
            const late = await first;
            assert.strictEqual(late.status, 200, `the entry is shared, so neither answer may say nothing was shared: ${late.text}`);
            assert.strictEqual(late.json().shared, true);
            assert.deepStrictEqual(await rowOf(a.id), { shared: true, version: 1 }, 'shared once');

            // Two at once, as a double click sends them.
            own(kim, 'photo', 'twice2');
            const b = (await add(kim, { media_url: `${mediaUrl}/o/twice2` })).json();
            const both = await Promise.all([share(kim, b.id, true), share(kim, b.id, true)]);
            assert.deepStrictEqual(both.map((r) => [r.status, r.json().shared]), [[200, true], [200, true]], both.map((r) => r.text).join(' | '));
            assert.deepStrictEqual(await rowOf(b.id), { shared: true, version: 1 });

            // A newer unshare still wins over a late Share (shared = false stays a 409).
            const held2 = holdNext();
            const pending = share(kim, b.id, true);
            await held2.seen;
            assert.strictEqual((await share(kim, b.id, false)).status, 200);
            held2.release();
            assert.strictEqual((await pending).status, 409);
            assert.strictEqual((await rowOf(b.id)).shared, false);
        });

        await check('a read held at a slow Media never shows an entry unshared or taken off meanwhile', async () => {
            own(kim, 'photo', 'slow1');
            const a = (await add(kim, { media_url: `${mediaUrl}/o/slow1` })).json();
            assert.strictEqual((await share(kim, a.id, true)).status, 200);
            assert.ok((await diaryOf(bo)).some((e) => e.id === a.id), 'shared: bo sees it');

            // bo's read is at Media; kim unshares, and is told it is done; bo's read must not show it afterwards.
            const held = holdNext();
            const reading = tripOf(bo);
            await held.seen;
            const off = await share(kim, a.id, false);
            assert.strictEqual(off.status, 200);
            assert.strictEqual(off.json().shared, false);
            held.release();
            assert.ok(!(await reading).diary.some((e) => e.id === a.id), 'unshared while Media was asked: not shown');

            // The same with the entry taken off the trip.
            assert.strictEqual((await share(kim, a.id, true)).status, 200);
            const held2 = holdNext();
            const reading2 = tripOf(bo);
            await held2.seen;
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}/media/${a.id}`, { as: kim, method: 'DELETE' })).status, 204);
            held2.release();
            assert.ok(!(await reading2).diary.some((e) => e.id === a.id), 'taken off while Media was asked: not shown');
        });

        await check('a withdrawal decided on an older answer never undoes a newer share', async () => {
            own(kim, 'photo', 'slow2');
            const a = (await add(kim, { media_url: `${mediaUrl}/o/slow2` })).json();
            assert.strictEqual((await share(kim, a.id, true)).status, 200);
            // bo's read asks Media while the photo is private there; that answer is slow to come back.
            own(kim, 'photo', 'slow2', 'private');
            const held = holdNext({ answerFirst: true });
            const reading = tripOf(bo);
            await held.seen;
            // Meanwhile kim opens it again on Media and shares it anew, on Media's newer answer.
            own(kim, 'photo', 'slow2');
            assert.strictEqual((await share(kim, a.id, false)).status, 200);
            const again = await share(kim, a.id, true);
            assert.strictEqual(again.status, 200, again.text);
            held.release();
            assert.ok(!(await reading).diary.some((e) => e.id === a.id), 'the old answer still keeps it out of that read');
            assert.deepStrictEqual(await rowOf(a.id).then((r) => r && r.shared), true, 'kim\'s newer share stands');
            assert.ok((await diaryOf(bo)).some((e) => e.id === a.id && e.shared), 'and bo sees it on the next read');
        });

        await check('two authors\' entries of the same item are independent', async () => {
            // Media moved the item from kim to bo (an account merge, a transfer): bo's entry is bo's own row.
            own(kim, 'photo', 'dual1');
            const k = await add(kim, { media_url: `${mediaUrl}/o/dual1` });
            assert.strictEqual(k.status, 201);
            own(bo, 'photo', 'dual1');
            const b = await add(bo, { media_url: `${mediaUrl}/o/dual1` });
            assert.strictEqual(b.status, 201, `kim's private entry neither blocks nor reveals itself to bo: ${b.text}`);
            assert.notStrictEqual(b.json().id, k.json().id);
            assert.ok((await diaryOf(kim)).some((e) => e.id === k.json().id), 'kim keeps hers');
            assert.ok(!(await diaryOf(bo)).some((e) => e.id === k.json().id), 'and bo never sees it');
            assert.strictEqual((await share(bo, b.json().id, true)).status, 200);
            assert.deepStrictEqual(await rowOf(k.json().id).then((r) => r.shared), false, 'sharing bo\'s entry never shares kim\'s');
        });

        await check('account export carries the person\'s entries; deletion erases only theirs', async () => {
            const event = (type, payload) => JSON.stringify({ event: { event_id: `evt_${ids.ulid()}`, event_type: type, source: 'network', payload }, seq: 1 });
            const deliver = (body) => t.get('/internal/events', { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
            const EXP = `exp_${ids.ulid()}`;
            const exp = await deliver(event('network.account.export_requested', { export_id: EXP, subject: bo.subject }));
            assert.strictEqual(exp.status, 200, exp.text);
            const part = sent.find((x) => x.path === `/internal/account-exports/${EXP}/parts`);
            assert.ok(part, 'the part was sent');
            const file = part.body.files.find((f) => f.name === 'trip-diary.json');
            assert.ok(file, part.body.files.map((f) => f.name).join(','));
            const bos = await db.many('SELECT id FROM tours_trip_media WHERE author_subject = $1 ORDER BY id', [bo.subject]);
            assert.ok(bos.length >= 2);
            assert.deepStrictEqual(file.content.map((r) => r.id).sort(), bos.map((r) => r.id));
            assert.ok(file.content.every((r) => r.author_subject === bo.subject), 'only bo\'s entries');
            assert.ok(!JSON.stringify(part.body).includes(kim.subject), 'nothing of kim\'s');

            const kims = Number(await db.value('SELECT COUNT(*)::int FROM tours_trip_media WHERE author_subject = $1', [kim.subject]));
            const DEL = `del_${ids.ulid()}`;
            const del = await deliver(event('network.account.deleted', { deletion_id: DEL, subject: bo.subject, aliases: [] }));
            assert.strictEqual(del.status, 200, del.text);
            assert.strictEqual(del.json().outcome, 'erased');
            assert.strictEqual(Number(await db.value('SELECT COUNT(*)::int FROM tours_trip_media WHERE author_subject = $1', [bo.subject])), 0);
            assert.strictEqual(Number(await db.value('SELECT COUNT(*)::int FROM tours_trip_media WHERE author_subject = $1', [kim.subject])), kims, 'kim\'s entries stay');
            const confirmation = sent.find((x) => x.path === `/internal/account-deletions/${DEL}/confirmations`);
            assert.ok(confirmation && Number(confirmation.body.erased.tours_trip_media) === bos.length, JSON.stringify(confirmation && confirmation.body));
        });

        await check('an editor taken off the trip can still unshare and take off their own entry, and nothing more', async () => {
            const setShare = async (body) => {
                const cur = await call(`/api/v1/trip/${slug}/share`, { as: kim });
                const r = await call(`/api/v1/trip/${slug}/share`, { as: kim, method: 'PUT', headers: { 'if-match': cur.headers.get('etag') }, json: body });
                assert.strictEqual(r.status, 200, r.text);
            };
            await setShare({ audience: 'people', members: [{ name: 'sam', role: 'editor' }] });
            own(sam, 'photo', 'sam1');
            own(sam, 'photo', 'sam2');
            const one = (await add(sam, { media_url: `${mediaUrl}/o/sam1` })).json();
            const two = (await add(sam, { media_url: `${mediaUrl}/o/sam2` })).json();
            assert.strictEqual((await share(sam, one.id, true)).status, 200);
            assert.strictEqual((await share(sam, two.id, true)).status, 200);
            await setShare({ audience: 'private', members: [] });
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}`, { as: sam })).status, 404, 'sam can no longer open the trip');
            assert.ok((await diaryOf(kim)).some((e) => e.id === one.id), 'sam\'s shared photo still shows on kim\'s trip');

            const before = media.requests.length;
            assert.strictEqual((await share(sam, one.id, true)).status, 404, 'sharing still needs a trip they can open');
            const off = await share(sam, one.id, false);
            assert.strictEqual(off.status, 200, off.text);
            assert.strictEqual(off.json().shared, false);
            const del = await t.get(`/api/v1/trips/${slug}/media/${two.id}`, { as: sam, method: 'DELETE' });
            assert.strictEqual(del.status, 204, del.text);
            assert.strictEqual(await rowOf(two.id), null, 'taken off by its author');
            // Nobody else's: kim's private entries and other trips stay out of sam's reach.
            const kims = await db.many('SELECT id FROM tours_trip_media WHERE author_subject = $1', [kim.subject]);
            assert.ok(kims.length > 0);
            for (const k of kims) {
                assert.strictEqual((await share(sam, k.id, false)).status, 404);
                assert.strictEqual((await t.get(`/api/v1/trips/${slug}/media/${k.id}`, { as: sam, method: 'DELETE' })).status, 404);
            }
            assert.strictEqual((await t.get(`/api/v1/trips/trip-000000000000000000000000/media/${one.id}`, { as: sam, method: 'DELETE' })).status, 404, 'only on its own trip');
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}/media/${one.id}`, { method: 'DELETE' })).status, 401);
            assert.strictEqual(Number(await db.value('SELECT COUNT(*)::int FROM tours_trip_media WHERE author_subject = $1', [kim.subject])), kims.length);
            assert.deepStrictEqual(media.requests.slice(before), [], 'nothing asked of Media');
            assert.ok(!(await diaryOf(kim)).some((e) => e.id === one.id || e.id === two.id), 'neither shows on kim\'s trip any more');
        });
    } finally {
        await t.close();
        await new Promise((r) => server.close(r));
    }
    done();
})();
