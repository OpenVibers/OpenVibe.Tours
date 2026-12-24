'use strict';
/**
 * A city's population is checked on its own, apart from the page's look (12-23, plan card 39 SEARCH-04; note #2418):
 * the figure, what it covers and the year come from the stored Wikidata claim, never from words written for one slug,
 * and the line links the Wikidata entry the count came from even when the summary's source is Wikivoyage.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { populationScope, parseEntity } = require('../server/sources/wikidata');
const views = require('../server/views');

const typed = (...ids) => ({ claims: { P31: ids.map((id) => ({ rank: 'normal', mainsnak: { datavalue: { value: { id } } } })) } });
const qingdao = (over = {}) => ({
    slug: 'qingdao', name: 'Qingdao', country: 'China', summary: 'Qingdao is a major port city.', lat: 36.06, lon: 120.38,
    population: 10071722, population_year: 2020, population_scope: 'municipality', wikidata_id: 'Q170322',
    source: 'wikivoyage', source_url: 'https://en.wikivoyage.org/wiki/Qingdao', fetched_at: '2026-12-17T00:00:00Z', ...over,
});

(async () => {
    await check('the scope is the entity\'s own type: a Chinese municipality or prefecture-level city, a city only when typed one', async () => {
        assert.strictEqual(populationScope(typed('Q250811', 'Q748149')), 'municipality', 'Qingdao: prefecture-level city');
        assert.strictEqual(populationScope(typed('Q1208802', 'Q174844')), 'municipality', 'Chongqing: direct-administered municipality');
        assert.strictEqual(populationScope(typed('Q174844', 'Q515')), 'city', 'Mumbai');
        assert.strictEqual(populationScope({ claims: { P31: [{ rank: 'deprecated', mainsnak: { datavalue: { value: { id: 'Q748149' } } } }, ...typed('Q515').claims.P31] } }), 'city', 'a deprecated type does not count');
        assert.strictEqual(populationScope({ claims: {} }), null, 'no type stated: no scope guessed');
        assert.strictEqual(populationScope(typed('Q83057')), null, 'Brussels-Capital Region, typed only region: not the city itself');
        assert.strictEqual(populationScope(typed('Q200250', 'Q174844', 'Q1549591', 'Q50337')), null, 'Tokyo: a prefecture of Japan, the whole Metropolis, though also a megacity');
        assert.strictEqual(populationScope(typed('Q486972', 'Q108178728')), null, 'a type not known here: no scope guessed');
        assert.strictEqual(populationScope(typed('Q1749269', 'Q494721')), 'city', 'Nagoya: a designated city of Japan is the city');
        const e = parseEntity({ id: 'Q170322', ...typed('Q748149'), claims: { ...typed('Q748149').claims, P1082: [{ mainsnak: { datavalue: { value: { amount: '+10071722' } } }, qualifiers: { P585: [{ datavalue: { value: { time: '+2020-11-01T00:00:00Z' } } }] } }] } });
        assert.deepStrictEqual([e.population, e.populationYear, e.populationScope], [10071722, 2020, 'municipality']);
        assert.strictEqual(parseEntity({ id: 'Q1', ...typed('Q748149') }).populationScope, null, 'no count, no scope');
    });

    await check('the label is the stored count, scope and year, not words kept for Qingdao', async () => {
        const label = views.cityPopulationLabel;
        assert.strictEqual(label(qingdao()), '10,071,722 people in the municipality (2020 count)');
        assert.strictEqual(label(qingdao({ population: 10371000, population_year: 2023 })), '10,371,000 people in the municipality (2023 count)', 'a newer count shows itself');
        assert.strictEqual(label(qingdao({ population: null, population_year: null })), '', 'a missing count invents none');
        assert.strictEqual(label(qingdao({ population_scope: null })), '10,071,722 people (2020 count)', 'a row stored before the scope was kept names none');
        assert.strictEqual(label(qingdao({ population_year: null })), '10,071,722 people in the municipality', 'no year, no year shown');
        assert.strictEqual(label({ slug: 'mumbai', population: 12442373, population_year: 2011, population_scope: 'city' }), '12,442,373 people in the city itself (2011 count)');
        const html = views.cityPage({ city: qingdao() });
        const line = /<p class="tr-fine">([^\n]*?people[^\n]*?)<\/p>/.exec(html)[1];
        assert.ok(line.startsWith('10,071,722 people in the municipality (2020 count) · <a href="https://www.wikidata.org/wiki/Q170322" rel="noopener">Wikidata</a> · '), line);
        assert.ok(line.includes('>Wikivoyage</a>'), 'the summary keeps its own source');
        assert.ok(!views.cityPage({ city: qingdao({ source: 'wikidata', source_url: 'https://www.wikidata.org/wiki/Q170322' }) }).includes('(2020 count) · <a href="https://www.wikidata.org'), 'no second Wikidata link when the line already names it');
        assert.ok(!views.cityPage({ city: qingdao({ wikidata_id: 'javascript:alert(1)' }) }).includes('javascript:'), 'only a Q id is linked');
    });

    const t = await boot();
    try {
        await check('a cities run recorded by the release before this one is not fresh: the first boot refetches the scope', async () => {
            const id = await t.ctx.store.recordJobStart('cities');
            await t.ctx.store.recordJobFinish(id, { status: 'ok', counts: { catalog: 100, cities: 100, withSummary: 90, version: 'country-now-5' } });
            assert.strictEqual(await t.ctx.jobs.isFresh('cities'), false, 'rows from country-now-5 have no population_scope');
        });

        await check('from the Wikidata claim through the cities job to the page and the API', async () => {
            const out = await t.ctx.jobs.runOnce('cities', { limit: 100 });
            assert.strictEqual(out.status, 'ok', JSON.stringify(out));
            assert.strictEqual(await t.ctx.jobs.isFresh('cities'), true, 'a run under this release is fresh');
            const row = await t.ctx.s.db.maybe("SELECT population, population_year, population_scope, source FROM tours_cities WHERE slug = 'shanghai'");
            assert.deepStrictEqual([Number(row.population), row.population_year, row.population_scope, row.source], [24870895, 2020, 'municipality', 'wikivoyage']);
            const page = await t.get('/city/shanghai?sso=none');
            assert.strictEqual(page.status, 200);
            assert.ok(page.text.includes('24,870,895 people in the municipality (2020 count) · <a href="https://www.wikidata.org/wiki/Q8686" rel="noopener">Wikidata</a>'), 'Shanghai: count, scope, year and its own source');
            assert.ok(!page.text.includes('in the city itself'), 'a municipality-wide count is not the city itself');
            const paris = await t.get('/city/paris?sso=none');
            assert.ok(paris.text.includes('2,140,526 people in the city itself (2021 count)'), 'Paris keeps the city scope');
            const api = (await t.get('/api/v1/cities/shanghai')).json();
            const city = api.city || api;
            assert.deepStrictEqual([city.population, city.population_year, city.population_scope], [24870895, 2020, 'municipality'], 'the API says the same');
        });

        await check('a row stored before this release shows its count with no scope until the job runs again', async () => {
            await t.ctx.s.db.exec("UPDATE tours_cities SET population_scope = NULL WHERE slug = 'shanghai'");
            const page = await t.get('/city/shanghai?sso=none');
            assert.ok(page.text.includes('24,870,895 people (2020 count) · '), 'no scope guessed');
            assert.ok(!page.text.includes('in the city itself') && !page.text.includes('in the municipality'));
            await t.ctx.jobs.runOnce('cities', { limit: 100 });
            assert.strictEqual((await t.ctx.s.db.maybe("SELECT population_scope FROM tours_cities WHERE slug = 'shanghai'")).population_scope, 'municipality');
        });

        await check('the scope column takes only city or municipality', async () => {
            await assert.rejects(t.ctx.s.db.exec("UPDATE tours_cities SET population_scope = 'metro' WHERE slug = 'shanghai'"), /tours_cities_population_scope/);
        });
    } finally {
        await t.close();
    }
    done('city-population-source');
})();
