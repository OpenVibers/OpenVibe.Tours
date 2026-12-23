'use strict';
// Tours' request analytics is the SDK's forService (its long test lives in OpenVibe.SDK). This checks only Tours'
// wiring: off in a drill, labels carry Tours' mount prefixes, no account and no raw address, and the stop runs last.
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { createLifecycle } = require('../server/index');

(async () => {
    const batches = [];
    const ingest = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => { batches.push(JSON.parse(Buffer.concat(chunks).toString())); res.writeHead(202); res.end(); });
    });
    await new Promise((r) => ingest.listen(0, '127.0.0.1', r));
    process.env.ANALYTICS_INGEST_URL = `http://127.0.0.1:${ingest.address().port}/api/v1/analytics/ingest`;
    process.env.ANALYTICS_VISITOR_KEY = Buffer.alloc(32, 7).toString('base64url');

    await check('a restore drill counts nothing', async () => {
        const t = await boot();
        try { assert.strictEqual(t.ctx.traffic, null); } finally { await t.close(); }
    });

    await check('requests are counted under their route templates, and the stop is the last close step', async () => {
        const t = await boot({ env: { TOURS_DRILL: null } });
        try {
            assert.ok(t.ctx.traffic, 'configured: mounted');
            const headers = { 'x-forwarded-for': '203.0.113.9' };
            await t.get('/api/v1/cities/nowhere-at-all', { headers });
            assert.strictEqual((await t.get('/auth/me', { headers, as: { id: 'usr_traveller1', subject: 'usr_traveller1', username: 'traveller', display_name: 'Traveller' } })).status, 200);
            await t.get('/.well-known/agent.json', { headers });
            const order = [];
            const ctx = {
                jobs: { stop() {} }, keys: { client: { stop() {} } }, telemetry: { stop() {} },
                s: { close: () => order.push('store') }, traffic: { stop: () => order.push('traffic') },
            };
            await createLifecycle({ ctx, exit() {}, signals: false, extra: [() => order.push('extra')] }).stop();
            assert.deepStrictEqual(order, ['store', 'extra', 'traffic']);
            await t.ctx.traffic.stop();
            const events = batches.flatMap((b) => b.events);
            const routes = events.map((e) => e.route);
            assert.ok(routes.includes('/api/v1/cities/:slug'), routes.join(','));
            assert.ok(routes.includes('/auth/me'), routes.join(','));
            // /.well-known/agent.json is answered by the first handler on the app: it is counted only when the
            // collector is mounted ahead of it (it has no router route, so no label).
            assert.strictEqual(events.length, 3, `all three requests counted: ${routes.join(',')}`);
            assert.ok(events.every((e) => e.site === 'openvibe.tours' && e.account === null), JSON.stringify(events[0]));
            const sent = JSON.stringify(batches);
            assert.ok(!sent.includes('203.0.113.9') && !sent.includes('usr_traveller1'), 'no raw address and no account');
        } finally { await t.close(); }
    });

    await new Promise((r) => ingest.close(r));
    done();
})();
