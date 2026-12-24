'use strict';
// A city's population says what it covers and when it was counted (12-16, Codex's UI note #1412: Mumbai's intro said
// over 20 million in its metro area, the line below "12,442,373 people" with no scope or year).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { populationClaim, parseEntity } = require('../server/sources/wikidata');

const claim = (amount, year, rank = 'normal') => ({
    rank,
    mainsnak: { datavalue: { value: { amount: `+${amount}` } } },
    qualifiers: year ? { P585: [{ datavalue: { value: { time: `+${year}-03-01T00:00:00Z` } } }] } : undefined,
});
// Wikidata's preferred count wins; else the latest counted; never a deprecated one.
assert.deepStrictEqual(populationClaim({ claims: { P1082: [claim(9925891, 1991), claim(12442373, 2011, 'preferred'), claim(11978450, 2001)] } }), { amount: 12442373, year: 2011 });
assert.deepStrictEqual(populationClaim({ claims: { P1082: [claim(100, 2001), claim(300, 2021), claim(200, 2011)] } }), { amount: 300, year: 2021 });
assert.deepStrictEqual(populationClaim({ claims: { P1082: [claim(999, 2024, 'deprecated'), claim(500, null)] } }), { amount: 500, year: null });
assert.strictEqual(populationClaim({ claims: {} }), null);

if (typeof parseEntity === 'function') {
    const e = parseEntity({ id: 'Q1156', claims: { P1082: [claim(12442373, 2011, 'preferred')] }, labels: { en: { value: 'Mumbai' } }, sitelinks: {} });
    assert.strictEqual(e.population, 12442373);
    assert.strictEqual(e.populationYear, 2011);
}

// The page says the number is the city itself, and the year when known.
const view = fs.readFileSync(path.join(__dirname, '..', 'server', 'views', 'index.js'), 'utf8');
const views = require('../server/views');
const { cityPopulationLabel } = views;
assert.strictEqual(cityPopulationLabel({ slug: 'mumbai', population: 12442373, population_year: 2011, population_scope: 'city' }), '12,442,373 people in the city itself (2011 count)');
assert.strictEqual(cityPopulationLabel({ slug: 'qingdao', population: 10071722, population_year: 2020, population_scope: 'municipality' }), '10,071,722 people in the municipality (2020 count)', 'one consistent Qingdao scope and year');
assert.ok(view.includes('cityPopulationLabel(city)'), 'the city page renders the labelled population');
const qingdaoHtml = views.cityPage({ city: { slug: 'qingdao', name: 'Qingdao', country: 'China', summary: 'Qingdao, with a population of around 7.2 million, is a major port city.', lat: 36.06, lon: 120.38, population: 10071722, population_year: 2020, population_scope: 'municipality', source: 'wikidata', source_url: 'https://www.wikidata.org/wiki/Q170322', fetched_at: '2026-12-17T00:00:00Z' } });
assert.ok(qingdaoHtml.includes('10,071,722 people in the municipality (2020 count)'), 'rendered Qingdao figure carries its 2020 municipality scope');
assert.ok(!qingdaoHtml.includes('7.2 million') && !qingdaoHtml.includes('municipality census count') && !qingdaoHtml.includes('in the city itself'), 'the rendered page has one Qingdao label, no competing figure or disclaimer');
assert.ok(fs.readFileSync(path.join(__dirname, '..', 'migrations', '0012_city_population_year.sql'), 'utf8').startsWith('-- phase: expand'), 'an expand migration');
console.log('city-population-year: the preferred count, its year, and a page that says what the number covers');
