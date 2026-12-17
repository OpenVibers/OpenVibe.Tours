'use strict';
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
(async () => {
    const t = await boot();
    try {
        await check('robots.txt greets agents before site-specific comments', async () => {
            const r = await t.get('/robots.txt');
            assert.strictEqual(r.status, 200);
            const lines = r.text.split('\n');
            assert.match(lines[0], /^# Hello, crawlers and AI agents:/, 'the greeting is line 1');
            assert.match(lines[1], /^# Start at \/llms\.txt/);
            assert.ok(r.text.includes('# openvibe.tours: public cities, places and routes are for search engines'));
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { process.stderr.write(String((e && e.stack) || e) + '\n'); process.exit(1); });
