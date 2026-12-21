'use strict';
// RSS, Atom and JSON Feed for the newest public self-guided routes (seo.feedXml), ETag and 304, head links, llms Feeds line and command line.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const assertAtomRfc4287 = (xml, name, url) => {
    assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom"/, 'Atom root');
    assert.ok(xml.includes(`<author><name>${name}</name><uri>${url}</uri></author>`), 'feed-level author');
    assert.match(xml, /<updated>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z<\/updated>/, 'feed updated');
    const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];
    assert.ok(entries.length > 0, 'Atom entries');
    for (const e of entries) {
        assert.match(e, /<id>[^<]+<\/id>/, 'entry id');
        assert.match(e, /<title>[^<]+<\/title>/, 'entry title');
        assert.match(e, /<link href="https?:\/\/[^"]+"\/>/, 'entry link');
        assert.match(e, /<updated>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z<\/updated>/, 'entry updated');
    }
};
const { seed } = require('./helpers/seed');

(async () => {
    const t = await boot();
    try {
        await seed(t);
        const route = await t.ctx.s.db.maybe('SELECT id FROM tours_routes ORDER BY updated_at DESC LIMIT 1');
        await check('feed.xml/feed.atom/feed.json: public routes only, newest first, public cache and ETag/304', async () => {
            const rss = await t.get('/feed.xml');
            assert.strictEqual(rss.status, 200, rss.text);
            assert.match(rss.headers.get('content-type'), /^application\/rss\+xml/);
            assert.strictEqual(rss.headers.get('cache-control'), 'public, max-age=300');
            assert.ok(rss.headers.get('etag'), 'ETag');
            assert.ok(rss.text.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
            assert.ok(rss.text.includes('<rss version="2.0"'));
            assert.ok(rss.text.includes(`https://openvibe.tours/routes/${route.id}`));
            assert.ok(!rss.text.includes('/trips/'), 'private/shared trips stay out');
            const rss304 = await t.get('/feed.xml', { headers: { 'If-None-Match': rss.headers.get('etag') } });
            assert.strictEqual(rss304.status, 304);

            const atom = await t.get('/feed.atom');
            assert.strictEqual(atom.status, 200, atom.text);
            assert.match(atom.headers.get('content-type'), /^application\/atom\+xml/);
            assert.ok(atom.text.includes('<feed xmlns="http://www.w3.org/2005/Atom"'));
            assert.ok(atom.text.includes('href="https://openvibe.tours/feed.atom"'));
            assert.ok(atom.text.includes(`https://openvibe.tours/routes/${route.id}`));
            const atom304 = await t.get('/feed.atom', { headers: { 'If-None-Match': atom.headers.get('etag') } });
            assert.strictEqual(atom304.status, 304);
            const stale = await t.get('/feed.atom', { headers: { 'If-None-Match': '"stale"' } });
            assert.strictEqual(stale.status, 200);

            const json = await t.get('/feed.json');
            assert.strictEqual(json.status, 200, json.text);
            assert.match(json.headers.get('content-type'), /^application\/feed\+json/);
            assert.strictEqual(json.headers.get('cache-control'), 'public, max-age=300');
            assert.ok(json.headers.get('etag'), 'ETag');
            const body = JSON.parse(json.text);
            assert.strictEqual(body.version, 'https://jsonfeed.org/version/1.1');
            assert.strictEqual(body.title, 'OpenVibe.Tours: new self-guided routes');
            assert.strictEqual(body.feed_url, 'https://openvibe.tours/feed.json');
            assert.strictEqual(body.home_page_url, 'https://openvibe.tours/routes');
            assert.ok(body.items.length >= 1);
            assert.ok(body.items.some((it) => it.url === `https://openvibe.tours/routes/${route.id}`));
            assert.ok(!json.text.includes('/trips/'), 'private/shared trips stay out of the JSON feed');
            assert.strictEqual((await t.get('/feed.json', { headers: { 'If-None-Match': json.headers.get('etag') } })).status, 304);
        });
        await check('head links on home and listing, and llms.txt Feeds line', async () => {
            for (const path of ['/', '/routes']) {
                const page = await t.get(path);
                assert.strictEqual(page.status, 200, path);
                assert.ok(page.text.includes('type="application/rss+xml"') && page.text.includes('href="/feed.xml"'), `${path}: RSS link`);
                assert.ok(page.text.includes('type="application/atom+xml"') && page.text.includes('href="/feed.atom"'), `${path}: Atom link`);
                assert.ok(page.text.includes('type="application/feed+json"') && page.text.includes('href="/feed.json"'), `${path}: JSON Feed link`);
            }
            const llms = await t.get('/llms.txt');
            assert.ok(llms.text.includes('https://openvibe.tours/feed.xml'));
            assert.ok(llms.text.includes('https://openvibe.tours/feed.atom'));
            assert.ok(llms.text.includes('https://openvibe.tours/feed.json'));
            assert.ok(/Feeds/.test(llms.text));
            assert.ok(llms.text.includes('## Command line'), 'llms.txt has a Command line section');
            assert.ok(llms.text.includes(`curl -fsS "https://openvibe.tours/api/v1/cities?limit=5" | jq '.count'`));
            assert.ok(llms.text.includes(`curl -fsS "https://openvibe.tours/api/v1/live" | jq '{live: (.live | length), recent: (.recent | length)}'`));
            assert.ok(llms.text.includes(`curl -fsS -H "Accept: text/markdown" "https://openvibe.tours/routes" | head -20`));
            assert.ok(llms.text.indexOf('## Command line') < llms.text.indexOf('## Optional\n'), 'command line comes before Optional');
        });
        await check('Atom output is valid RFC 4287 with a feed-level author and entry updates', async () => {
            const r = await t.get('/feed.atom');
            assert.strictEqual(r.status, 200, r.text);
            assertAtomRfc4287(r.text, 'OpenVibe.Tours', 'https://openvibe.tours/');
            const again = await t.get('/feed.atom');
            assert.strictEqual(r.text, again.text, 'Atom is stable between calls');
        });
    } finally { await t.close(); }
    done();
})();
