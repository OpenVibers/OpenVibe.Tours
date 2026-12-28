'use strict';
/**
 * A trip form that is refused (400) shows the trip page again: the reason, and the edit form open with what was typed.
 * A route or stay from another city says so on the trip page. A trip the person cannot change is still not found.
 *
 *   node test/trip-form-refused.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { seed } = require('./helpers/seed');

(async () => {
    const t = await boot();
    try {
        await seed(t);
        const kim = t.network.addUser('kim');
        const sam = t.network.addUser('sam');
        const made = await t.get('/api/v1/trips', { as: kim, json: { title: 'Lisbon in November', city_slug: 'lisbon', starts_on: '2026-11-10', ends_on: '2026-11-14' } });
        assert.strictEqual(made.status, 201);
        const slug = made.json().slug;
        const tripRow = () => t.ctx.s.db.maybe('SELECT title, starts_on, ends_on, notes, revision FROM tours_trips WHERE slug = $1', [slug]);
        const before = await tripRow();

        await check('an end date before the start shows the trip page with the reason and the typed values', async () => {
            const r = await t.get(`/trips/${slug}/edit`, { as: kim, form: { title: 'Lisbon & Porto', city: 'tokyo', starts_on: '2026-11-20', ends_on: '2026-11-12', notes: 'Trains <b>north</b>.' } });
            assert.strictEqual(r.status, 400);
            assert.doesNotMatch(r.text, /Not here/);
            assert.match(r.text, /role="alert">Nothing was saved: the end date must not be before the start date\./);
            assert.match(r.text, /<details class="tr-edit" open>/, 'the edit form is open');
            assert.match(r.text, /name="title" value="Lisbon &amp; Porto"/);
            assert.match(r.text, /name="starts_on" value="2026-11-20"/);
            assert.match(r.text, /name="ends_on" value="2026-11-12"/);
            assert.match(r.text, /Trains &lt;b&gt;north&lt;\/b&gt;\.<\/textarea>/);
            assert.match(r.text, /<option value="tokyo" selected>/, 'the city that was picked stays picked');
            assert.doesNotMatch(r.text, /<option value="lisbon" selected>/);
            assert.strictEqual(r.headers.get('cache-control').includes('public'), false);
            assert.deepStrictEqual(await tripRow(), before, 'nothing was saved');
        });

        await check('a city that is no longer among the choices stays shown as typed, and a real one must be picked', async () => {
            const r = await t.get(`/trips/${slug}/edit`, { as: kim, form: { title: 'Lisbon in November', city: 'gone-<town>', starts_on: '2026-11-10', ends_on: '2026-11-14', notes: '' } });
            assert.strictEqual(r.status, 400);
            assert.match(r.text, /Nothing was saved: the city must name a city Tours knows\./);
            const select = r.text.match(/<select name="city"[^>]*>[\s\S]*?<\/select>/)[0];
            assert.match(select, /^<select name="city" required>/, 'the browser asks for a city before sending');
            assert.match(select, /^<select name="city" required><option value="" selected>gone-&lt;town&gt; \(not available, choose a city\)<\/option>/);
            assert.strictEqual((select.match(/ selected/g) || []).length, 1, 'no other city is quietly picked');
            assert.match(select, /<option value="lisbon">/);
            assert.deepStrictEqual(await tripRow(), before, 'nothing was saved');
            // The trip as saved still shows its own city picked.
            const shown = await t.get(`/trips/${slug}`, { as: kim });
            assert.match(shown.text, /<option value="lisbon" selected>/);
            assert.doesNotMatch(shown.text, /not available, choose a city/);
        });

        await check('a trip over 60 days and a short name are refused the same way', async () => {
            const long = await t.get(`/trips/${slug}/edit`, { as: kim, form: { title: 'Lisbon in November', city: 'lisbon', starts_on: '2026-01-01', ends_on: '2026-04-01', notes: '' } });
            assert.strictEqual(long.status, 400);
            assert.match(long.text, /Nothing was saved: a trip may be at most 60 days\./);
            assert.match(long.text, /name="ends_on" value="2026-04-01"/);
            const short = await t.get(`/trips/${slug}/edit`, { as: kim, form: { title: 'Li', city: 'lisbon', starts_on: '2026-11-10', ends_on: '2026-11-14', notes: '' } });
            assert.strictEqual(short.status, 400);
            assert.match(short.text, /Nothing was saved: the trip name must be 3 to 120 characters\./);
            assert.match(short.text, /name="title" value="Li"/);
        });

        await check('a route or a stay from another city says so on the trip page', async () => {
            const tokyoRoute = await t.ctx.s.db.maybe("SELECT id FROM tours_routes WHERE slug = 'tokyo-see-1'");
            const route = await t.get(`/trips/${slug}/route`, { as: kim, form: { trip: slug, route_id: tokyoRoute.id } });
            assert.strictEqual(route.status, 400);
            assert.doesNotMatch(route.text, /Not here/);
            assert.match(route.text, /Nothing was saved: the route must be in the trip(?:'|&#39;|&#x27;)s city\./);
            assert.match(route.text, /<h1>Lisbon in November<\/h1>/);
            // The seed's stays are in one city: the stay is offered to a trip in another.
            const stay = await t.ctx.s.db.maybe('SELECT s.id, c.slug FROM tours_stays s JOIN tours_cities c ON c.id = s.city_id LIMIT 1');
            assert.ok(stay, 'the seed has a stay in a city');
            const elsewhere = await t.ctx.s.db.maybe('SELECT slug FROM tours_cities WHERE slug <> $1 ORDER BY slug LIMIT 1', [stay.slug]);
            await t.ctx.s.db.exec('UPDATE tours_trips SET city_id = (SELECT id FROM tours_cities WHERE slug = $2) WHERE slug = $1', [slug, elsewhere.slug]);
            const added = await t.get(`/trips/${slug}/stays`, { as: kim, form: { trip: slug, stay_id: stay.id } });
            assert.strictEqual(added.status, 400);
            assert.match(added.text, /Nothing was saved: the stay must be in the trip(?:'|&#39;|&#x27;)s city\./);
            assert.match(added.text, new RegExp(`name="stay_id" value="${stay.id}"`));
            assert.deepStrictEqual(await tripRow(), before, 'nothing was saved');
        });

        await check('a trip someone else cannot change, or that is not there, is still not found', async () => {
            const other = await t.get(`/trips/${slug}/edit`, { as: sam, form: { title: 'x', city: 'lisbon', starts_on: '2026-11-14', ends_on: '2026-11-10', notes: '' } });
            assert.strictEqual(other.status, 403);
            assert.doesNotMatch(other.text, /Lisbon in November/);
            assert.doesNotMatch(other.text, /Nothing was saved/);
            const none = await t.get('/trips/trip-0000000000000000000000ff/edit', { as: kim, form: { title: 'x', city: 'lisbon', starts_on: '2026-11-14', ends_on: '2026-11-10', notes: '' } });
            assert.strictEqual(none.status, 404);
        });
        await check('a known city outside the 100 offered stays picked, saved or typed', async () => {
            await t.ctx.s.db.exec(`INSERT INTO tours_cities(id, slug, name, country, lat, lon, population, wikidata_id, source_url, fetched_at)
                SELECT 'cty_' || lpad((90000 + n)::text, 26, '0'), 'filler-' || n, 'Filler ' || n, 'Nowhere', 0, 0, 900000000 + n, 'Q9' || (100000 + n), 'https://www.wikidata.org/', now()
                FROM generate_series(1, 100) AS n`);
            await t.ctx.s.db.exec(`INSERT INTO tours_cities(id, slug, name, country, lat, lon, population, wikidata_id, source_url, fetched_at)
                VALUES ('cty_00000000000000000000099999', 'smallville', 'Smallville', 'Portugal', 39, -9, 1, 'Q9999999', 'https://www.wikidata.org/', now())`);
            await t.ctx.s.db.exec("UPDATE tours_trips SET city_id = 'cty_00000000000000000000099999' WHERE slug = $1", [slug]);
            const shown = await t.get(`/trips/${slug}`, { as: kim });
            assert.match(shown.text, /<option value="smallville" selected>Smallville, Portugal<\/option>/, 'the saved city is picked');
            const refused = await t.get(`/trips/${slug}/edit`, { as: kim, form: { title: 'Li', city: 'smallville', starts_on: '2026-11-10', ends_on: '2026-11-14', notes: '' } });
            assert.strictEqual(refused.status, 400);
            assert.match(refused.text, /<option value="smallville" selected>Smallville, Portugal<\/option>/, 'the typed city is picked');
            assert.doesNotMatch(refused.text, /not available, choose a city/);
            await t.ctx.s.db.exec("DELETE FROM tours_cities WHERE slug LIKE 'filler-%'");
        });
    } finally { await t.close(); }
    done();
})();
