'use strict';

const assert = require('node:assert/strict');
const { home } = require('../server/views/index');

const html = String(home());
const form = html.match(/<form class="sc-room-box"[\s\S]*?<\/form>/)?.[0];
assert.match(form, /method="get" action="\/cities"/);
assert.match(form, /<label[^>]+for="sc-room-q">Find a city<\/label>/);
assert.match(form, /type="search" name="q" placeholder="Any city: Seattle, Lisbon, Tokyo…"/);
assert.doesNotMatch(form, /data-ov-typed/);
const drawing = html.match(/<svg[^>]*class="tr-vis-svg"[\s\S]*?<\/svg>/)?.[0];
assert.match(drawing, /visibility="hidden">/);
assert.match(drawing, /class="tr-grid" fill="none"/);
assert.match(drawing, /class="tr-arc"/);
assert.match(drawing, /class="tr-walk"/);
console.log('Tours home submits a steady city search and renders the artwork together.');
