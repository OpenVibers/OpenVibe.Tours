'use strict';
// A city's introduction never starts with a Wikivoyage hatnote (12-16, Codex's UI note #1372: Tokyo began ":This article
// is about the prefecture of Japan. For other places with the same name, see …"). An indented line is never the lead.
const assert = require('assert');
const { leadSummary } = require('../server/sources/wikivoyage');
const tokyo = `{{pagebanner|Tokyo banner.jpg}}
:''This article is about the prefecture of Japan. For other places with the same name, see [[Tokyo (disambiguation)]].''
'''[[w:Tokyo|Tokyo]]''' is the enormous and wealthy capital of Japan, and its main city, overflowing with culture, commerce, and most of all, people.

==Understand==`;
const lead = leadSummary(tokyo);
assert.ok(lead.startsWith('Tokyo is the enormous and wealthy capital of Japan'), lead);
assert.ok(!/This article is about|disambiguation/.test(lead), 'no hatnote');
const plain = leadSummary(`'''Osaka''' is Japan's third largest city and a centre of commerce, food and nightlife for the Kansai region.`);
assert.ok(plain.startsWith("Osaka is Japan's third largest city"), 'a plain lead is unchanged');
console.log('lead-hatnote: a city\'s introduction starts with its own first sentence');
