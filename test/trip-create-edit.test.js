'use strict';
/**
 * A trip says what it is, and an edit keeps the newer change:
 *
 *   - "Apply to all my existing trips" moves the list's label and the API's "private" with the share row;
 *   - POST /api/v1/trips with a visibility registers that audience ('shared' is the link, 'private' is Only me), and
 *     without one the person's default; the reply and the page both say what the trip really is;
 *   - the edit form and PATCH carry the trip's revision: a save that started from an older revision changes nothing
 *     and says so (409 in the API, a note on the page), and two overlapping PATCHes both land.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { seed } = require('./helpers/seed');

(async () => {
    const t = await boot();
    try {
        await seed(t);
        const kim = t.network.addUser('kim');
        const bo = t.network.addUser('bo');

        const call = (pathname, o = {}) => t.get(pathname, { ...o, headers: { 'x-requested-with': 'ov-share', ...(o.headers || {}) } });
        const setShare = async (slug, body, as) => {
            const first = await call(`/api/v1/trip/${encodeURIComponent(slug)}/share`, { as });
            assert.strictEqual(first.status, 200, first.text);
            const saved = await call(`/api/v1/trip/${encodeURIComponent(slug)}/share`, { as, method: 'PUT', json: body, headers: { 'if-match': first.headers.get('etag') } });
            assert.strictEqual(saved.status, 200, saved.text);
        };
        const audienceOf = async (slug) => (await t.ctx.s.db.maybe(
            'SELECT audience FROM shares WHERE service = $1 AND kind = $2 AND resource_id = $3', ['tours', 'trip', slug]) || {}).audience;
        const setDefault = async (audience, applyAll = false) => {
            const out = await t.get('/trips/defaults', { as: kim, form: { audience, ...(applyAll ? { apply_all: '1' } : {}) } });
            assert.strictEqual(out.status, 303, out.text);
        };
        const make = async (extra = {}, as = kim) => await t.get('/api/v1/trips', { as, json: {
            title: 'Lisbon in November', city_slug: 'lisbon', starts_on: '2026-11-10', ends_on: '2026-11-14', notes: 'Trams.', ...extra } });
        const listLine = (html, title) => {
            const at = html.indexOf(`<strong>${title}</strong>`);
            assert.ok(at > 0, `${title} is on /trips`);
            return html.slice(at, html.indexOf('</li>', at));
        };

        await check('"apply to all" relabels every trip on /trips, and "private" then closes it', async () => {
            await setDefault('private');
            const made = await make({ title: 'Moved by apply to all' });
            assert.strictEqual(made.status, 201, made.text);
            const slug = made.json().slug;
            await setDefault('link', true);
            assert.strictEqual(await audienceOf(slug), 'link');
            const list = await t.get('/trips', { as: kim });
            assert.ok(listLine(list.text, 'Moved by apply to all').includes('Anyone with the link'), 'the list says what the share row says');
            assert.strictEqual((await t.get(`/trips/${slug}`)).status, 200);
            const closed = await t.get(`/api/v1/trips/${slug}`, { as: kim, method: 'PATCH', json: { visibility: 'private' } });
            assert.strictEqual(closed.status, 200, closed.text);
            assert.strictEqual(await audienceOf(slug), 'private');
            assert.strictEqual((await t.get(`/trips/${slug}`)).status, 404, 'Only me again');
        });

        await check('creating with "shared" while the default is Only me opens it to anyone with the link', async () => {
            await setDefault('private');
            const made = await make({ title: 'Asked for the link', visibility: 'shared' });
            assert.strictEqual(made.status, 201, made.text);
            assert.strictEqual(made.json().visibility, 'shared');
            const slug = made.json().slug;
            assert.strictEqual(await audienceOf(slug), 'link');
            const guest = await t.get(`/api/v1/trips/${slug}`, { as: bo });
            assert.strictEqual(guest.status, 200, 'anyone with the link opens it');
            assert.strictEqual(guest.json().audience, 'link');
            assert.strictEqual((await t.get(`/trips/${slug}`)).status, 200);
        });

        await check('creating with "private" while the default is open makes it Only me', async () => {
            for (const def of ['link', 'public']) {
                await setDefault(def);
                const made = await make({ title: `Private under ${def}`, visibility: 'private' });
                assert.strictEqual(made.status, 201, made.text);
                assert.strictEqual(made.json().visibility, 'private');
                const slug = made.json().slug;
                assert.strictEqual(await audienceOf(slug), 'private', `${def}: the share row is Only me`);
                assert.strictEqual((await t.get(`/api/v1/trips/${slug}`, { as: bo })).status, 404, `${def}: closed to another account`);
                assert.strictEqual((await t.get(`/trips/${slug}`)).status, 404, `${def}: closed signed out`);
            }
        });

        await check('without a visibility the default decides, on the API and on the form', async () => {
            await setDefault('link');
            const made = await make({ title: 'At my default' });
            assert.strictEqual(made.status, 201, made.text);
            assert.strictEqual(made.json().visibility, 'shared', 'the reply says the link');
            assert.strictEqual(await audienceOf(made.json().slug), 'link');
            const form = await t.get('/trips', { as: kim, form: { title: 'From the form', city: 'lisbon', starts_on: '2026-11-10', ends_on: '2026-11-12' } });
            assert.strictEqual(form.status, 303, form.text);
            const slug = String(form.headers.get('location')).split('/').pop();
            assert.strictEqual(await audienceOf(slug), 'link', 'the form follows the default too');
            await setDefault('private');
            const bad = await make({ title: 'A word Tours does not know', visibility: 'everyone' });
            assert.strictEqual(bad.status, 400, bad.text);
        });

        let slug;
        const revisionOnPage = async (as) => {
            const html = (await t.get(`/trips/${slug}`, { as })).text;
            const m = html.match(/name="revision" value="(\d+)"/);
            assert.ok(m, 'the edit form carries the revision');
            return m[1];
        };
        const editForm = (fields) => ({ title: 'Lisbon, together', city: 'lisbon', starts_on: '2026-11-10', ends_on: '2026-11-14', notes: 'Trams.', ...fields });

        await check('an editor\'s save from an older form leaves the owner\'s newer notes and says so', async () => {
            const made = await make({ title: 'Lisbon, together' });
            slug = made.json().slug;
            await setShare(slug, { audience: 'people', members: [{ name: 'bo', role: 'editor' }] }, kim);
            const kimsForm = await revisionOnPage(kim);
            const bosForm = await revisionOnPage(bo);
            assert.strictEqual(kimsForm, bosForm);
            const first = await t.get(`/trips/${slug}/edit`, { as: kim, form: editForm({ notes: 'Book the 28 tram.', revision: kimsForm }) });
            assert.strictEqual(first.status, 303, first.text);
            const second = await t.get(`/trips/${slug}/edit`, { as: bo, form: editForm({ title: 'Lisbon with Bo', revision: bosForm }) });
            assert.strictEqual(second.status, 303, second.text);
            assert.match(String(second.headers.get('location')), /\?edit=stale$/);
            const now = (await t.get(`/api/v1/trips/${slug}`, { as: kim })).json().trip;
            assert.strictEqual(now.notes, 'Book the 28 tram.', 'the owner\'s notes stay');
            assert.strictEqual(now.title, 'Lisbon, together', 'the older form changed nothing');
            const page = await t.get(String(second.headers.get('location')), { as: bo });
            assert.ok(page.text.includes('Someone changed this trip after you opened the form'));
            assert.ok(page.text.includes('Book the 28 tram.'), 'the page shows the newest version');
            const again = await t.get(`/trips/${slug}/edit`, { as: bo, form: editForm({ title: 'Lisbon with Bo', notes: 'Book the 28 tram.', revision: await revisionOnPage(bo) }) });
            assert.strictEqual(again.status, 303);
            assert.doesNotMatch(String(again.headers.get('location')), /stale/);
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}`, { as: kim })).json().trip.title, 'Lisbon with Bo');
        });

        await check('PATCH with an older revision answers 409 and changes nothing, not even who can open it', async () => {
            const before = (await t.get(`/api/v1/trips/${slug}`, { as: kim })).json().trip;
            const ok = await t.get(`/api/v1/trips/${slug}`, { as: kim, method: 'PATCH', json: { notes: 'Pack light.', revision: before.revision } });
            assert.strictEqual(ok.status, 200, ok.text);
            assert.strictEqual(ok.json().revision, before.revision + 1);
            const late = await t.get(`/api/v1/trips/${slug}`, { as: kim, method: 'PATCH', json: { title: 'Too late', visibility: 'shared', revision: before.revision } });
            assert.strictEqual(late.status, 409, late.text);
            const now = (await t.get(`/api/v1/trips/${slug}`, { as: kim })).json();
            assert.strictEqual(now.trip.title, 'Lisbon with Bo');
            assert.strictEqual(now.trip.notes, 'Pack light.');
            assert.strictEqual(now.audience, 'people', 'a refused edit opens nothing');
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}`, { as: kim, method: 'PATCH', json: { title: 'Bad', revision: 'x' } })).status, 400);
        });

        await check('two PATCHes at once without a revision both land', async () => {
            const made = await make({ title: 'Two at once' });
            const both = made.json().slug;
            await setShare(both, { audience: 'people', members: [{ name: 'bo', role: 'editor' }] }, kim);
            // The first PATCH has read the trip and waits on its share check while the second one saves.
            const real = t.ctx.sharing.audienceOf;
            let release;
            const held = new Promise((r) => { release = r; });
            let reached;
            const waiting = new Promise((r) => { reached = r; });
            let first = true;
            t.ctx.sharing.audienceOf = async (s) => {
                if (s === both && first) { first = false; reached(); await held; }
                return await real(s);
            };
            let a, b;
            try {
                const pending = t.get(`/api/v1/trips/${both}`, { as: kim, method: 'PATCH', json: { notes: 'Both changes stay.' } });
                await waiting;
                b = await t.get(`/api/v1/trips/${both}`, { as: bo, method: 'PATCH', json: { title: 'Lisbon at once' } });
                release();
                a = await pending;
            } finally { t.ctx.sharing.audienceOf = real; release(); }
            assert.strictEqual(a.status, 200, a.text);
            assert.strictEqual(b.status, 200, b.text);
            const now = (await t.get(`/api/v1/trips/${both}`, { as: kim })).json().trip;
            assert.strictEqual(now.notes, 'Both changes stay.');
            assert.strictEqual(now.title, 'Lisbon at once');
        });

        await check('share-change-invalidates-stale-revision: a newer "Apply to all" is never undone by an older edit', async () => {
            await setDefault('private');
            const made = await make({ title: 'Opened before apply to all' });
            assert.strictEqual(made.status, 201, made.text);
            const own = made.json().slug;
            const opened = (await t.get(`/api/v1/trips/${own}`, { as: kim })).json().trip;
            slug = own;
            const formRevision = await revisionOnPage(kim);
            assert.strictEqual(Number(formRevision), opened.revision);
            await setDefault('link', true);
            assert.strictEqual(await audienceOf(own), 'link');
            const moved = (await t.get(`/api/v1/trips/${own}`, { as: kim })).json().trip;
            assert.ok(moved.revision > opened.revision, 'an audience change advances the revision');
            const late = await t.get(`/api/v1/trips/${own}`, { as: kim, method: 'PATCH', json: { title: 'Stale and closed', visibility: 'private', revision: opened.revision } });
            assert.strictEqual(late.status, 409, late.text);
            assert.strictEqual(await audienceOf(own), 'link', 'the newer audience stays');
            assert.strictEqual((await t.get(`/api/v1/trips/${own}`, { as: kim })).json().trip.title, 'Opened before apply to all');
            const page = await t.get(`/trips/${own}/edit`, { as: kim, form: editForm({ title: 'Stale form', revision: formRevision }) });
            assert.strictEqual(page.status, 303, page.text);
            assert.match(String(page.headers.get('location')), /\?edit=stale$/);
            // The Share sheet's own change counts the same way.
            const before = (await t.get(`/api/v1/trips/${own}`, { as: kim })).json().trip.revision;
            await setShare(own, { audience: 'public' }, kim);
            const after = (await t.get(`/api/v1/trips/${own}`, { as: kim })).json().trip.revision;
            assert.ok(after > before, 'the Share sheet advances the revision');
            assert.strictEqual((await t.get(`/api/v1/trips/${own}`, { as: kim, method: 'PATCH', json: { visibility: 'private', revision: before } })).status, 409);
            assert.strictEqual(await audienceOf(own), 'public');
            // Fresh: the newest revision saves, fields and audience together, and the reply names the revision now stored.
            const fresh = await t.get(`/api/v1/trips/${own}`, { as: kim, method: 'PATCH', json: { title: 'Closed on purpose', visibility: 'private', revision: after } });
            assert.strictEqual(fresh.status, 200, fresh.text);
            assert.strictEqual(await audienceOf(own), 'private');
            assert.strictEqual(fresh.json().visibility, 'private');
            const stored = (await t.get(`/api/v1/trips/${own}`, { as: kim })).json().trip;
            assert.strictEqual(fresh.json().revision, stored.revision, 'the reply is the row as stored');
            const next = await t.get(`/api/v1/trips/${own}`, { as: kim, method: 'PATCH', json: { notes: 'Next.', revision: fresh.json().revision } });
            assert.strictEqual(next.status, 200, next.text);
            assert.strictEqual((await t.get(`/api/v1/trips/${own}`, { as: kim, method: 'PATCH', json: { notes: 'Old.', revision: after } })).status, 409);
        });

        await check('an audience that is refused rolls the same edit\'s fields back', async () => {
            const made = await make({ title: 'Kept whole', visibility: 'private' });
            const own = made.json().slug;
            const rev = (await t.get(`/api/v1/trips/${own}`, { as: kim })).json().trip.revision;
            const real = t.ctx.sharing.setAudience;
            t.ctx.sharing.setAudience = async () => { throw new Error('that audience was not saved'); };
            let out;
            try {
                out = await t.get(`/api/v1/trips/${own}`, { as: kim, method: 'PATCH', json: { title: 'Half saved', visibility: 'shared', revision: rev } });
            } finally { t.ctx.sharing.setAudience = real; }
            assert.strictEqual(out.status, 400, out.text);
            const now = (await t.get(`/api/v1/trips/${own}`, { as: kim })).json().trip;
            assert.strictEqual(now.title, 'Kept whole');
            assert.strictEqual(now.revision, rev);
            assert.strictEqual(await audienceOf(own), 'private');
        });

        await check('a refused form keeps the revision it started from', async () => {
            const made = await make({ title: 'Started earlier' });
            slug = made.json().slug;
            const old = await revisionOnPage(kim);
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}`, { as: kim, method: 'PATCH', json: { notes: 'Newer.' } })).status, 200);
            const refused = await t.get(`/trips/${slug}/edit`, { as: kim, form: editForm({ starts_on: '2026-11-20', ends_on: '2026-11-10', revision: old }) });
            assert.strictEqual(refused.status, 400, refused.text);
            assert.match(refused.text, new RegExp(`name="revision" value="${old}"`));
            const again = await t.get(`/trips/${slug}/edit`, { as: kim, form: editForm({ revision: old }) });
            assert.match(String(again.headers.get('location')), /\?edit=stale$/);
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}`, { as: kim })).json().trip.notes, 'Newer.');
        });
    } finally {
        await t.close();
        done();
    }
})();
