'use strict';
// An empty Stays shelf says when Rent was last checked, never "fetched —" (12-16, Codex's UI note #1279).
const assert = require('assert');
const views = require('../server/views');
const text = (h) => String(h).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const empty = text(views.staysPage({ stays: [], checkedAt: '2026-12-16T03:00:00.000Z' }));
assert.match(empty, /public API, checked 2026-12-16 03:00:00 UTC\s*\./, empty.slice(-400));
assert.doesNotMatch(empty, /fetched —/);
assert.match(text(views.staysPage({ stays: [] })), /public API,\s*not checked yet\./);
const one = text(views.staysPage({ stays: [{ title: 'Room', url: 'https://openvibe.rent/l/1', fetched_at: '2026-12-16T02:00:00.000Z', city: 'Paris' }], checkedAt: '2026-12-16T03:00:00.000Z' }));
assert.match(one, /public API, fetched 2026-12-16 02:00:00 UTC\s*\./, 'a listing keeps its own time');
console.log('stays-checked: an empty shelf says when Rent was checked');
