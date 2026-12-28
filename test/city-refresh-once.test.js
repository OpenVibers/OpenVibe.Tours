'use strict';
/**
 * A small city's page asks Wikivoyage for each district page once: a district that is a redirect or a missing page is
 * remembered, not fetched again on the next visit. Overpass and the photo lookups run only when the city's
 * OpenStreetMap data is stale and no try started in the last 15 minutes.
 *
 *   node test/city-refresh-once.test.js
 */
const assert = require('assert');
const { check, done } = require('./helpers/boot');
const { createDiscover } = require('../server/places/discover');
const { createPlacesJob } = require('../server/jobs/places');

const config = {
    drill: true, oauth: {}, media: {},
    openData: { districtPages: 40, userAgent: 'test', minIntervalMs: 0, radiusM: 3000, maxPerCity: 40 },
    upstreams: { wikivoyage: 'https://wikivoyage.test', nominatim: 'https://nominatim.test', timeoutMs: 5000 },
};
const MAIN = { title: 'Smallton', wikitext: 'Smallton is small.\n== Districts ==\n* [[Smallton/North]]\n* [[Smallton/Old Town]]\n', sourceUrl: 'https://en.wikivoyage.org/wiki/Smallton', fetchedAt: '2026-12-01T00:00:00Z' };

function world({ osmFetchedAt = new Date().toISOString(), osmAttemptedAt = new Date().toISOString(), tried, answer = null, stored = true } = {}) {
    const city = { id: 'cty_1', slug: 'smallton', name: 'Smallton', wikivoyage_title: 'Smallton', place_count: 3, osm_fetched_at: osmFetchedAt, osm_attempted_at: osmAttemptedAt };
    let source = stored ? { wikitext: JSON.stringify({ pages: [MAIN], ...(tried ? { tried } : {}) }) } : null;
    const asked = [];
    const calls = { populate: 0, seed: 0 };
    const store = {
        cityBySlug: async () => ({ ...city }),
        citySource: async () => source,
        upsertCitySource: async (_id, row) => { source = { wikitext: row.wikitext }; },
    };
    const fetchImpl = async (u) => {
        const page = new URL(u).searchParams.get('page');
        asked.push(page);
        const own = answer && answer(page);
        if (own) return own;
        // North is not a page; Old Town redirects to "Smallton/Old town", a title the link never matches.
        if (page === 'Smallton/Old Town') return new Response(JSON.stringify({ parse: { title: 'Smallton/Old town', wikitext: 'Old town.', revid: 2 } }));
        return new Response(JSON.stringify({ error: { code: 'missingtitle' } }));
    };
    const jobs = { places: { populateCity: async () => { calls.populate += 1; return {}; }, seedWikivoyage: async () => { calls.seed += 1; return 0; } } };
    const discover = createDiscover({ config, s: { db: {} }, store, jobs, fetchImpl, log: { warn() {}, log() {} } });
    return { discover, city, asked, calls, source: () => JSON.parse(source.wikitext) };
}

(async () => {
    await check('a redirect or missing district page is fetched once, not on every visit', async () => {
        const w = world();
        await w.discover.ensureCity('Smallton');
        assert.deepStrictEqual(w.asked.sort(), ['Smallton/North', 'Smallton/Old Town']);
        assert.deepStrictEqual(w.source().pages.map((p) => p.title), ['Smallton', 'Smallton/Old town']);
        assert.strictEqual(w.calls.seed, 1, 'the new district page adds its Wikivoyage places');
        w.asked.length = 0;
        await w.discover.ensureCity('Smallton');
        await w.discover.ensureCity('Smallton');
        assert.deepStrictEqual(w.asked, [], 'nothing is asked of Wikivoyage again');
        assert.strictEqual(w.calls.seed, 1);
        assert.strictEqual(w.calls.populate, 0, 'fresh OpenStreetMap data: no Overpass, no photo lookups');
    });

    await check('a city stored before this change asks for its districts once more, then remembers them', async () => {
        const w = world({ tried: undefined });
        await w.discover.ensureCity('Smallton');
        assert.deepStrictEqual(w.source().tried.sort(), ['Smallton/North', 'Smallton/Old Town']);
    });

    await check('a temporary Wikivoyage answer is not remembered: the next visit asks again and adds the page', async () => {
        let down = true;
        const w = world({ tried: ['Smallton/Old Town'], answer: (page) => (page !== 'Smallton/North' ? null
            : down ? new Response(JSON.stringify({ error: { code: 'internal_api_error_DBConnectionError', info: 'try again' } }))
                : new Response(JSON.stringify({ parse: { title: 'Smallton/North', wikitext: 'North.', revid: 3 } }))) });
        await w.discover.ensureCity('Smallton');
        assert.deepStrictEqual(w.asked, ['Smallton/North']);
        assert.ok(!(w.source().tried || []).includes('Smallton/North'), 'the failed ask is not kept as tried');
        assert.strictEqual(w.calls.seed, 0);
        down = false;
        w.asked.length = 0;
        await w.discover.ensureCity('Smallton');
        assert.deepStrictEqual(w.asked, ['Smallton/North'], 'asked again once Wikivoyage answers');
        assert.deepStrictEqual(w.source().pages.map((p) => p.title), ['Smallton', 'Smallton/North']);
        assert.ok(w.source().tried.includes('Smallton/North'));
        assert.strictEqual(w.calls.seed, 1, 'the recovered district page adds its Wikivoyage places');
        // An answer with no page and no reason is not "missing" either.
        const blank = world({ tried: ['Smallton/Old Town'], answer: (page) => (page === 'Smallton/North' ? new Response('{}') : null) });
        await blank.discover.ensureCity('Smallton');
        assert.ok(!(blank.source().tried || []).includes('Smallton/North'));
    });

    await check('a temporary answer for the main page leaves the city as it was', async () => {
        const w = world({ stored: false, answer: () => new Response(JSON.stringify({ error: { code: 'readonly' } })) });
        const city = await w.discover.ensureCity('Smallton');
        assert.ok(city, 'the city page still opens');
        assert.deepStrictEqual(w.asked, ['Smallton']);
        assert.strictEqual(w.calls.seed, 0);
    });

    await check('a failed Overpass query is tried again only after 15 minutes', async () => {
        const recent = world({ osmFetchedAt: null, osmAttemptedAt: new Date(Date.now() - 60_000).toISOString(), tried: ['Smallton/North', 'Smallton/Old Town'] });
        await recent.discover.ensureCity('Smallton');
        await recent.discover.ensureCity('Smallton');
        assert.strictEqual(recent.calls.populate, 0, 'tried a minute ago: not again');
        assert.deepStrictEqual(recent.asked, []);
        const later = world({ osmFetchedAt: null, osmAttemptedAt: new Date(Date.now() - 16 * 60_000).toISOString(), tried: ['Smallton/North', 'Smallton/Old Town'] });
        await later.discover.ensureCity('Smallton');
        assert.strictEqual(later.calls.populate, 1, 'tried 16 minutes ago: once more');
        const stale = world({ osmFetchedAt: new Date(Date.now() - 8 * 86_400_000).toISOString(), osmAttemptedAt: null, tried: ['Smallton/North', 'Smallton/Old Town'] });
        await stale.discover.ensureCity('Smallton');
        assert.strictEqual(stale.calls.populate, 1, 'week-old data, never tried: filled');
    });

    await check('two asks for one city at once run one fill', async () => {
        let started = 0;
        let release;
        const gate = new Promise((ok) => { release = ok; });
        const store = {
            citySource: async () => { started += 1; await gate; return null; },
            cityPlaces: async () => [],
        };
        const job = createPlacesJob({ config, s: { db: {}, pace: undefined }, store, fetchImpl: async () => { throw new Error('offline'); }, log: { log() {}, warn() {} } });
        const city = { id: 'cty_2', slug: 'twice', osm_fetched_at: new Date().toISOString() };
        const a = job.populateCity(city);
        const b = job.populateCity(city);
        release();
        await Promise.allSettled([a, b]);
        assert.strictEqual(started, 1, 'the second ask joins the first');
        await job.populateCity(city).catch(() => {});
        assert.strictEqual(started, 2, 'a later ask runs again');
    });
    done();
})();
