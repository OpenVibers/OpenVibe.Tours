'use strict';
// A city's country is the one that holds now, and its intro keeps a space between sentences (12-16, Codex's UI notes
// #1457 and #1458: Moscow's country read "Duchy of Moscow", Wikidata's first P17 claim, ended 1547; Tianjin's intro
// read "Binhai New Area.Tianjin is about 120 km", as Wikivoyage's own page has it).
const assert = require('assert');
const { currentClaim, parseEntity } = require('../server/sources/wikidata');
const { stripWiki, leadSummary, scopePopulation } = require('../server/sources/wikivoyage');

const claim = (id, rank = 'normal', ended = false) => ({ rank, mainsnak: { datavalue: { value: { id } } }, ...(ended ? { qualifiers: { P582: [{}] } } : {}) });
const moscow = { id: 'Q649', claims: { P17: [claim('Q11750528', 'normal', true), claim('Q15180', 'normal', true), claim('Q159', 'preferred')] } };
assert.strictEqual(parseEntity(moscow).countryQid, 'Q159', 'the preferred claim (Russia), not the first (the Grand Duchy)');
assert.strictEqual(currentClaim({ claims: { P17: [claim('Q1', 'normal', true), claim('Q2')] } }, 'P17').id, 'Q2', 'with no preferred one, one that has not ended');
assert.strictEqual(currentClaim({ claims: { P17: [claim('Q1', 'deprecated'), claim('Q2', 'normal', true)] } }, 'P17').id, 'Q2', 'never a deprecated one');
assert.strictEqual(currentClaim({ claims: {} }, 'P17'), null);

assert.strictEqual(stripWiki('the old city and the Binhai New Area.Tianjin is about 120 km'), 'the old city and the Binhai New Area. Tianjin is about 120 km');
assert.strictEqual(stripWiki('Visit St.Louis or the U.S.Army museum in Washington, D.C. Tomorrow.'), 'Visit St. Louis or the U.S.Army museum in Washington, D.C. Tomorrow.', 'only a lower-case word before the stop');
assert.strictEqual(stripWiki('Version 2.5 of example.com stays as it is.'), 'Version 2.5 of example.com stays as it is.');
const lead = leadSummary("'''Tianjin''' is one of the largest cities in China, with the old city and the Binhai New Area.Tianjin is about 120 km from Beijing by rail.");
assert.ok(lead.includes('New Area. Tianjin is about'), lead);
assert.strictEqual(scopePopulation('Qingdao, with a population of around 7.2 million, is a port city.'), 'Qingdao is a port city.', 'the undated approximate figure is omitted (note #1500)');
assert.strictEqual(scopePopulation('It has a population of about 2.1 million. The old town is walkable.'), 'The old town is walkable.', 'a broken sentence is dropped, not left as "It has."');
assert.strictEqual(scopePopulation('It has a population of 2.1 million (2020 census). The old town is walkable.'), 'It has a population of 2.1 million (2020 census). The old town is walkable.', 'a dated count stays');
assert.strictEqual(scopePopulation('In 2020 it had a population of around 7.2 million. The port grew.'), 'In 2020 it had a population of around 7.2 million. The port grew.', 'a date before the clause keeps the count');
assert.strictEqual(scopePopulation('The town, with a population of around 2 million people, sits by the sea.'), 'The town sits by the sea.', 'removal leaves the surrounding words apart');
assert.strictEqual(scopePopulation('Qingdao has a population of around 7.2 million and is a major port city.'), 'Qingdao is a major port city.', 'a broken has-and clause is rebuilt');
console.log('city-country-spacing: the country that holds now, sentences kept apart, and no unsourced population clause');
