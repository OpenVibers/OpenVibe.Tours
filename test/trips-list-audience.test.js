'use strict';
/**
 * The /trips list names who can open each trip with the Share sheet's four words (Everyone, Anyone with the link,
 * Specific people, Only me), the same as the trip's own page, and GET /api/v1/trips carries that audience. After
 * "Apply to all my existing trips" the list, the API and the old visibility column all say the new setting.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { seed } = require('./helpers/seed');

(async () => {
    const t = await boot();
    try {
        await seed(t);
        const kim = t.network.addUser('kim');
        t.network.addUser('bo');

        const call = (pathname, o = {}) => t.get(pathname, { ...o, headers: { 'x-requested-with': 'ov-share', ...(o.headers || {}) } });
        const setShare = async (slug, body) => {
            const first = await call(`/api/v1/trip/${encodeURIComponent(slug)}/share`, { as: kim });
            assert.strictEqual(first.status, 200, first.text);
            const saved = await call(`/api/v1/trip/${encodeURIComponent(slug)}/share`, { as: kim, method: 'PUT', json: body, headers: { 'if-match': first.headers.get('etag') } });
            assert.strictEqual(saved.status, 200, saved.text);
        };
        const make = async (title) => {
            const made = await t.get('/api/v1/trips', { as: kim, json: { title, city_slug: 'lisbon', starts_on: '2026-11-10', ends_on: '2026-11-14' } });
            assert.strictEqual(made.status, 201, made.text);
            return made.json().slug;
        };
        const labelOf = (html, title) => {
            const at = html.indexOf(`<strong>${title}</strong>`);
            assert.ok(at > 0, `${title} is on /trips`);
            return html.slice(at, html.indexOf('</li>', at)).split(' · ').pop().replace(/<.*$/s, '');
        };
        const listed = async () => {
            const page = await t.get('/trips', { as: kim });
            assert.strictEqual(page.status, 200, page.text);
            const api = await t.get('/api/v1/trips', { as: kim });
            assert.strictEqual(api.status, 200, api.text);
            return { html: page.text, byTitle: Object.fromEntries(api.json().trips.map((trip) => [trip.title, trip])) };
        };

        const slugs = {};
        await check('each trip on /trips says who can open it, in the Share sheet\'s words', async () => {
            slugs.mine = await make('Only for me');
            slugs.people = await make('With the people going');
            slugs.link = await make('For the link');
            slugs.everyone = await make('For everyone');
            await setShare(slugs.people, { audience: 'people', members: [{ name: 'bo', role: 'editor' }] });
            await setShare(slugs.link, { audience: 'link' });
            await setShare(slugs.everyone, { audience: 'public' });
            const { html, byTitle } = await listed();
            assert.strictEqual(labelOf(html, 'Only for me'), 'Only me');
            assert.strictEqual(labelOf(html, 'With the people going'), 'Specific people');
            assert.strictEqual(labelOf(html, 'For the link'), 'Anyone with the link');
            assert.strictEqual(labelOf(html, 'For everyone'), 'Everyone');
            assert.deepStrictEqual(
                ['Only for me', 'With the people going', 'For the link', 'For everyone'].map((title) => byTitle[title].audience),
                ['private', 'people', 'link', 'public']);
            // Each trip's own page says the same.
            assert.ok((await t.get(`/trips/${slugs.people}`, { as: kim })).text.includes('>Specific people<'));
        });

        await check('"Apply to all my existing trips" relabels every trip, and the old column follows', async () => {
            const moved = await t.get('/trips/defaults', { as: kim, form: { audience: 'public', apply_all: '1' } });
            assert.strictEqual(moved.status, 303, moved.text);
            const { html, byTitle } = await listed();
            for (const title of ['Only for me', 'With the people going', 'For the link', 'For everyone']) {
                assert.strictEqual(labelOf(html, title), 'Everyone', title);
                assert.strictEqual(byTitle[title].audience, 'public', title);
            }
            const columns = await t.ctx.s.db.many('SELECT DISTINCT visibility FROM tours_trips WHERE slug = ANY($1::text[])', [Object.values(slugs)]);
            assert.deepStrictEqual(columns.map((r) => r.visibility), ['shared']);
        });

        await check('a trip made before the share row keeps its old column\'s label', async () => {
            await t.ctx.s.db.exec('DELETE FROM shares WHERE service = $1 AND kind = $2 AND resource_id = $3', ['tours', 'trip', slugs.mine]);
            await t.ctx.s.db.exec('UPDATE tours_trips SET visibility = $2 WHERE slug = $1', [slugs.mine, 'private']);
            const { html, byTitle } = await listed();
            assert.strictEqual(labelOf(html, 'Only for me'), 'Only me');
            assert.strictEqual(byTitle['Only for me'].audience, 'private');
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { process.stdout.write(String(err.stack || err)); process.exit(1); });
