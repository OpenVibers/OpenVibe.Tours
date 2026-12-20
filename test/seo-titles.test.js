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
const { renderPage, DEFAULT_DESCRIPTION } = require('../server/render/layout');
const { createDiscoveryRoutes, publicPages, DESCRIPTION } = require('../server/http/discovery');
const { boot } = require('./helpers/boot');
const { seed } = require('./helpers/seed');

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

const config = { baseUrl: 'https://openvibe.tours' };
const page = (o) => String(renderPage({ config, index: true, viewer: { kind: 'anonymous' }, path: '/', body: '<p>x</p>', ...o }));
const HOME_DESCRIPTION = 'Travel routes, flights, stays and city guides: places from OpenStreetMap and Wikivoyage, every stop cited. Trips you can share read-only.';

// Accept as a whole Vary token, case-insensitively (the same matcher the served-home assert uses).
const varyHasAccept = (vary) => String(vary || '').split(',').map((t) => t.trim().toLowerCase()).includes('accept');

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
        assert.strictEqual(desc, HOME_DESCRIPTION);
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
        assert.strictEqual(DEFAULT_DESCRIPTION, HOME_DESCRIPTION, 'layout exports the one homepage description constant');
        assert.strictEqual(DESCRIPTION, HOME_DESCRIPTION, 'discovery serves the same homepage description constant');
        const { send } = require('../server/render/layout');
        const sent = {};
        const mockRes = {
            get: (k) => sent[String(k).toLowerCase()],
            set(k, v) { sent[String(k).toLowerCase()] = v; return this; },
            status() { return this; }, type() { return this; }, send() { return this; },
        };
        send(mockRes, 200, { config: { baseUrl: 'https://openvibe.tours' }, index: true, viewer: { kind: 'anonymous' }, path: '/', body: '<p>x</p>' });
        assert.strictEqual(sent.vary, 'Cookie, Accept', 'HTML responses Vary by Cookie and Accept (the twin is negotiated by Accept)');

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

    await check('Vary Accept fixtures: lower-case, upper-case and mixed-case whole tokens match; substrings do not', async () => {
        assert.strictEqual(varyHasAccept('cookie, accept'), true, 'lower-case fixture');
        assert.strictEqual(varyHasAccept('Cookie, ACCEPT'), true, 'upper-case fixture');
        assert.strictEqual(varyHasAccept('x-other, AcCePt'), true, 'mixed-case fixture');
        assert.strictEqual(varyHasAccept('Accept-Encoding'), false, 'substring is not a whole token');
        assert.strictEqual(varyHasAccept('xaccept'), false, 'prefixed name is not a whole token');
        assert.strictEqual(varyHasAccept('Cookie'), false, 'no accept token');
        assert.strictEqual(varyHasAccept(''), false, 'empty Vary');
        assert.strictEqual(varyHasAccept(null), false, 'missing Vary');
    });

    await check('served home metadata carries the new description in HTML, OG and X, H1 preserved', async () => {
        const t = await boot();
        try {
            await seed(t);
            const r = await t.get('/');
            assert.strictEqual(r.status, 200);
            assert.strictEqual(titleOf(r.text), 'OpenVibe.Tours: Travel Routes, Flights, Stays & City Guides');
            assert.strictEqual(metaOf(r.text, 'description'), HOME_DESCRIPTION);
            assert.strictEqual(metaOf(r.text, 'og:description'), HOME_DESCRIPTION);
            assert.strictEqual(metaOf(r.text, 'twitter:description'), HOME_DESCRIPTION);
            assert.strictEqual(metaOf(r.text, 'og:title'), titleOf(r.text));
            assert.strictEqual(metaOf(r.text, 'twitter:title'), titleOf(r.text));
            assert.ok(r.text.includes('Go anywhere: fly, stay, walk, watch'), 'visible hero H1 preserved');
            for (const [variant, path, headers] of [['.md', '/index.md', {}], ['Accept', '/', { accept: 'text/markdown' }], ['?format=markdown', '/?format=markdown', {}]]) {
                const md = await t.get(path, { headers });
                assert.strictEqual(md.status, 200, `${variant} twin ${md.status}`);
                assert.ok(md.text.includes('Travel Routes, Flights, Stays & City Guides'), `${variant} twin carries the new title`);
                assert.ok(!md.text.includes('Go anywhere: fly, stay, walk, watch. Cities and places'), `${variant} twin does not carry the old description`);
            }
            const stays = await t.get('/stays');
            assert.strictEqual(stays.status, 200);
            assert.ok(metaOf(stays.text, 'description').includes('No payment and no booking fee on Tours'), 'Stays description preserved');
            assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=60', 'home HTML cache header at the mounted origin');
            assert.ok(varyHasAccept(r.headers.get('vary')), 'home Vary carries Accept as a whole token, case-insensitively');
            const llmsH = await t.get('/llms.txt');
            assert.strictEqual(llmsH.headers.get('cache-control'), 'public, max-age=3600, stale-while-revalidate=3600', 'llms.txt cache header at the mounted origin');
            const sm = await t.get('/sitemap.xml');
            assert.strictEqual(sm.headers.get('cache-control'), 'public, max-age=3600, stale-while-revalidate=3600', 'sitemap cache header at the mounted origin');
            const feed = await t.get('/feed.xml');
            assert.strictEqual(feed.headers.get('cache-control'), 'public, max-age=300', 'feed cache header at the mounted origin');
            assert.ok(feed.headers.get('etag'), 'feed carries an ETag');
        } finally { await t.close(); }
    });

    if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
    console.log('\nall passed');
})().catch((e) => { console.error(e); process.exit(1); });
