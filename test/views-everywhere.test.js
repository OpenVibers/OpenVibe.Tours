'use strict';
/**
 * Views on everything (12-25, the owner): every city, place and route card or row names its item for openvibe-shared's
 * ov-views.js (data-ov-view="tours:<kind>:<id>", the same ref wherever it is shown) and has one count place in its
 * meta line; the page of one says so on <main> (data-ov-view-open) and shows its number by its fetched time. Tours
 * writes no OpenVibeViews.open of its own. A trip, private or shared, is never counted and says nothing.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { seed } = require('./helpers/seed');
const views = require('../server/views');

const refsIn = (html) => [...html.matchAll(/data-ov-view="([^"]*)"/g)].map((m) => m[1]);
const opens = (html) => [...html.matchAll(/data-ov-view-open="([^"]*)"/g)].map((m) => m[1]);
const counts = (html) => (html.match(/data-ov-view-count/g) || []).length;
const KIND = { cty: 'city', plc: 'place', rte: 'route' };

/** Each element opened by `open` up to its `close`: its ref names the item its link opens (a city's link names its
 *  slug, `slugs` turns it into the id), and its count place stands inside `meta` (the line with the time, the author or
 *  the facts), once. Returns how many it looked at. */
let slugs = new Map();
function cards(html, { open, close, meta }, what) {
    const found = [...html.matchAll(new RegExp(`${open}[\\s\\S]*?${close}`, 'g'))].map((m) => m[0]);
    assert.ok(found.length > 0, `${what}: some to look at`);
    for (const c of found) {
        const href = /href="\/(?:place\/[^"]*?|routes\/)((?:plc|rte)_[0-9A-HJKMNP-TV-Z]{26})"|href="\/city\/([a-z0-9-]+)"/.exec(c);
        assert.ok(href, `${what}: a link to its item\n${c.slice(0, 300)}`);
        const id = href[1] || slugs.get(href[2]);
        assert.ok(id, `${what}: a known item`);
        assert.deepStrictEqual(refsIn(c), [`tours:${KIND[id.slice(0, 3)]}:${id}`], `${what}: one ref, its own\n${c.slice(0, 300)}`);
        assert.strictEqual(counts(c), 1, `${what}: one count place\n${c.slice(0, 400)}`);
        assert.match(c, new RegExp(`${meta}[^<]*(?:<[^/][^>]*>[^<]*</[a-z]+>[^<]*)*<span class="tr-vc[a-z-]*" data-ov-view-count></span>`), `${what}: the count in its meta line\n${c}`);
        assert.ok(!/data-ov-views=/.test(c), `${what}: Tours does not know the number, so it writes none`);
    }
    return found.length;
}

/** The page of one item: one open on <main>, its own count by the fetched time, and no script of ours. */
function itemPage(html, ref, what) {
    assert.deepStrictEqual(opens(html), [ref], `${what}: one open`);
    assert.match(html, new RegExp(`<main id="main"[^>]*data-ov-view-open="${ref}"[^>]*>`), `${what}: on <main>`);
    assert.match(html, new RegExp(`fetched [^<]*(?:<time[^>]*>[^<]*</time>)?<span class="tr-vc" data-ov-view-count="${ref}"></span>`), `${what}: its number by its fetched time`);
    assert.ok(!/OpenVibeViews\.open/.test(html), `${what}: no OpenVibeViews.open script of our own`);
}

const saysNothing = (html, what) => {
    assert.deepStrictEqual(refsIn(html), [], `${what}: no ref`);
    assert.deepStrictEqual(opens(html), [], `${what}: no open`);
    assert.strictEqual(counts(html), 0, `${what}: no count place`);
};

(async () => {
    const t = await boot();
    try {
        await seed(t);
        const kim = t.network.addUser('kim');
        const db = t.ctx.s.db;
        slugs = new Map((await db.many('SELECT slug, id FROM tours_cities')).map((c) => [c.slug, c.id]));
        const lisbon = { id: slugs.get('lisbon') };
        const route = await db.maybe("SELECT id FROM tours_routes WHERE slug = 'lisbon-see-1'");
        const place = await db.maybe("SELECT p.id FROM tours_places p JOIN tours_route_stops s ON s.place_id = p.id WHERE s.route_id = $1 LIMIT 1", [route.id]);

        await check('one ref per item, everywhere: cities, places and routes; anything else, a trip too, has none', async () => {
            assert.strictEqual(views.viewRef(lisbon.id), `tours:city:${lisbon.id}`);
            assert.strictEqual(views.viewRef(place.id), `tours:place:${place.id}`);
            assert.strictEqual(views.viewRef(route.id), `tours:route:${route.id}`);
            for (const other of ['trp_01J0000000000000000000000', 'trip-0123456789abcdef01234567', `${place.id}"x`, '', null, 'plc_short']) {
                assert.strictEqual(views.viewRef(other), '', String(other));
                assert.strictEqual(views.viewAttr(other) + views.viewCount(other), '', String(other));
            }
        });

        for (const as of [null, kim]) {
            const who = as ? 'signed in' : 'signed out';
            await check(`the home's city and route cards and the place of the day (${who})`, async () => {
                const html = (await t.get('/', { as })).text;
                const kitCard = { open: '<article data-ov-view="[^"]*" class="ovk-card', close: '</article>', meta: '<p class="ovk-card-meta">' };
                const n = cards(html, { ...kitCard, open: '<article data-ov-view="tours:city:[^"]*" class="ovk-card' }, 'home city card')
                    + cards(html, { open: '<article class="tr-pod"', close: '</article>', meta: '<span class="tr-muted">' }, 'place of the day');
                const routes = cards(html, { ...kitCard, open: '<article data-ov-view="tours:route:[^"]*" class="ovk-card' }, 'home route card');
                const articles = (html.match(/<article\b[^>]*class="(?:ovk-card|tr-pod)/g) || []).length;
                const others = (html.match(/<article\b[^>]*class="ovk-card[^"]*ovk-card--(?:stream|listing)/g) || []).length;
                assert.ok(n + routes > 2);
                assert.strictEqual(refsIn(html).filter(ref => ref.startsWith('tours:')).length, articles - others, 'every city, place and route card, and only those own Tours refs');
                assert.deepStrictEqual(refsIn(html).filter(ref => /^(?:live|media):/.test(ref)), ['live:stream:1', 'live:stream:1'], 'the live fixture has Live’s own ref on the rail and scene');
                assert.deepStrictEqual(opens(html), [], 'the home shows many things, so it opens none');
            });

            await check(`Rent's fixture listing has its own ref on home, city and stays (${who})`, async () => {
                for (const path of ['/', '/city/lisbon', '/stays']) {
                    const html = (await t.get(path, { as })).text;
                    const ref = 'rent:listing:rnt_01JABCDEFGHJKMNPQRSTVWXYZ0';
                    assert.deepStrictEqual(refsIn(html).filter(x => x.startsWith('rent:')), [ref], path);
                    const card = html.match(new RegExp('<(?:li|article)\\b[^>]*data-ov-view="' + ref + '"[\\s\\S]*?</(?:li|article)>'))?.[0];
                    assert.ok(card && card.includes('A flat in Alfama'), path);
                    assert.strictEqual(counts(card), 1, path);
                }
            });

            await check(`/cities and /routes rows (${who})`, async () => {
                const cities = (await t.get('/cities', { as })).text;
                cards(cities, { open: '<li class="tr-city-row"', close: '</li>', meta: '<span class="tr-muted">\\d+ places' }, 'city row');
                assert.deepStrictEqual(opens(cities), []);
                const routes = (await t.get('/routes', { as })).text;
                const n = cards(routes, { open: '<li data-ov-view', close: '</li>', meta: '<span class="tr-muted">' }, 'route row');
                assert.strictEqual(n, (routes.match(/<a href="\/routes\/rte_/g) || []).length, 'every route row');
                assert.deepStrictEqual(opens(routes), []);
            });

            await check(`the city page: its places and routes, and the city itself (${who})`, async () => {
                for (const path of ['/city/lisbon', '/city/lisbon/free']) {
                    const html = (await t.get(path, { as })).text;
                    itemPage(html, `tours:city:${lisbon.id}`, path);
                    if (path.endsWith('/free') && !/<li class="tr-pcard/.test(html)) continue;
                    const tiles = cards(html, { open: '<li class="tr-pcard[^"]*" data-ov-view', close: '</li>', meta: '<p class="tr-pcard-meta[^"]*">' }, `${path} place tile`);
                    assert.strictEqual(tiles, (html.match(/<li class="tr-pcard/g) || []).length, 'every place tile');
                    if (path.endsWith('/free')) continue;
                    cards(html, { open: '<li data-ov-view="tours:route:', close: '</li>', meta: '<span class="tr-muted">' }, 'city route row');
                }
            });

            await check(`the place page and the route page (${who})`, async () => {
                const html = (await t.get(`/place/${place.id}`, { as })).text;
                itemPage(html, `tours:place:${place.id}`, 'place page');
                cards(html, { open: '<li data-ov-view="tours:route:', close: '</li>', meta: '<span class="tr-muted">' }, 'on these routes');
                const r = (await t.get(`/routes/${route.id}`, { as })).text;
                itemPage(r, `tours:route:${route.id}`, 'route page');
            });
        }

        await check('a trip, private or shared, and a missing page say nothing', async () => {
            const made = await t.get('/api/v1/trips', { as: kim, json: { title: 'Lisbon in November', city_slug: 'lisbon', starts_on: '2026-11-10', ends_on: '2026-11-14' } });
            assert.strictEqual(made.status, 201);
            const slug = made.json().slug;
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}/places`, { as: kim, json: { place_id: place.id } })).status, 201);
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}/route`, { as: kim, json: { route_id: route.id } })).status, 200);
            const own = await t.get(`/trips/${slug}`, { as: kim });
            assert.strictEqual(own.status, 200);
            assert.ok(own.text.includes(place.id), 'the trip shows the place');
            saysNothing(own.text, 'a private trip to its owner');
            saysNothing((await t.get('/trips', { as: kim })).text, 'the trips list');
            assert.strictEqual((await t.get(`/api/v1/trips/${slug}`, { as: kim, method: 'PATCH', json: { visibility: 'shared' } })).status, 200);
            const shared = await t.get(`/trips/${slug}`);
            assert.strictEqual(shared.status, 200);
            saysNothing(shared.text, 'a shared trip to anyone');
            const missing = await t.get('/place/plc_0000000000000000000000000Z');
            assert.strictEqual(missing.status, 404);
            assert.deepStrictEqual(opens(missing.text), [], 'a missing place opens nothing');
        });
    } finally {
        await t.close?.();
    }
    done();
})();
