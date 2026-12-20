'use strict';
/**
 * Searched titles (M6-1): the home/fallback title names what people search for (travel routes, flights,
 * stays, city guides) instead of the brand slogan alone; the fallback description and the llms summary
 * lead with those words; llms-full titles match the served HTML titles; a long place name keeps its full
 * text in the title fields. Per-place titles live in the held http/pages.js (#356) and are unchanged here.
 */
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const http = require('http');
const express = require('express');
const { renderPage } = require('../server/render/layout');
const { createDiscoveryRoutes, publicPages, DESCRIPTION } = require('../server/http/discovery');

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

const config = { baseUrl: 'https://openvibe.tours' };
const page = (o) => String(renderPage({ config, index: true, viewer: { kind: 'anonymous' }, path: '/', body: '<p>x</p>', ...o }));

(async () => {
    let failed = 0;
    const check = async (name, fn) => {
        try { await fn(); console.log(`  ✓ ${name}`); }
        catch (e) { failed++; console.log(`  ✗ ${name}\n      ${e.message}`); }
    };

    await check('the home fallback title carries the searched travel words', () => {
        const html = page({});
        assert.strictEqual(titleOf(html), 'OpenVibe.Tours: Travel Routes, Flights, Stays & City Guides');
        assert.ok(titleOf(html).length <= 60, `home title too long (${titleOf(html).length})`);
        assert.strictEqual(metaOf(html, 'og:title'), titleOf(html));
        assert.strictEqual(metaOf(html, 'twitter:title'), titleOf(html));
    });

    await check('the fallback description leads with the searched travel words', () => {
        const html = page({ title: 'Cities', path: '/cities' });
        const desc = metaOf(html, 'description');
        assert.ok(desc.startsWith('Travel routes, flights, stays and city guides'), desc);
        assert.ok(desc.length <= 160, `fallback description too long (${desc.length})`);
    });

    await check('a short title still carries the site suffix', () => {
        const html = page({ title: 'Cities', path: '/cities' });
        assert.strictEqual(titleOf(html), 'Cities · OpenVibe.Tours');
    });

    const LONG_PLACE = 'The Schlesisches Tor U-Bahn Station In Berlin';
    assert.ok(LONG_PLACE.length > 42 && LONG_PLACE.length <= 60, `fixture place name ${LONG_PLACE.length} chars`);
    await check('a long place title keeps the full name instead of a clipped suffix', () => {
        const html = page({ title: LONG_PLACE, path: '/places/x' });
        assert.strictEqual(titleOf(html), LONG_PLACE);
        assert.strictEqual(metaOf(html, 'og:title'), LONG_PLACE);
        assert.strictEqual(metaOf(html, 'twitter:title'), LONG_PLACE);
        assert.ok(titleOf(html).length <= 60, 'long title within 60 chars');
    });

    await check('discovery titles match the served HTML titles and the summary leads with travel words', async () => {
        const pages = publicPages();
        const byPath = Object.fromEntries(pages.map((p) => [p.path, p]));
        assert.strictEqual(byPath['/'].title, 'Travel routes, flights, stays and city guides');
        assert.strictEqual(byPath['/stays'].text, 'Active rentals from OpenVibe.Rent for the cities Tours covers. No payment and no booking fee on Tours.');
        assert.ok(DESCRIPTION.startsWith('OpenVibe.Tours plans trips people can walk themselves'), DESCRIPTION.slice(0, 80));

        const app = express();
        app.use(createDiscoveryRoutes({ config, store: {} }));
        const server = app.listen(0, '127.0.0.1');
        await new Promise((r) => server.once('listening', r));
        try {
            const text = await new Promise((resolve, reject) => {
                http.get({ host: '127.0.0.1', port: server.address().port, path: '/llms.txt', agent: false }, (res) => {
                    let body = '';
                    res.setEncoding('utf8');
                    res.on('data', (d) => { body += d; });
                    res.on('end', () => resolve(body));
                }).on('error', reject);
            });
            assert.ok(text.includes(`> ${DESCRIPTION}`), 'served summary is the discovery summary verbatim');
            assert.ok(text.includes('travel routes, flights, stays and city guides'), 'Start here home note carries the searched words');
            assert.ok(!text.includes('go anywhere: fly, stay, walk, watch'), 'the slogan alone no longer stands in for the description');
        } finally { server.close(); }
    });

    if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
    console.log('\nall passed');
})().catch((e) => { console.error(e); process.exit(1); });
