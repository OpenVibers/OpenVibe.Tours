'use strict';
// RSS, Atom and JSON Feed for the newest public self-guided routes (seo.feedXml), ETag and 304, head links, llms Feeds line and command line.
const assert = require('assert');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { boot, check, done } = require('./helpers/boot');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const hostnameOf = (u) => String(u.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
function fixtureOrigin(base) {
    let u;
    try { u = new URL(String(base)); } catch { throw new Error(`fixture base is not a valid URL: ${base}`); }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !LOOPBACK_HOSTS.has(hostnameOf(u)) || u.username || u.password) {
        throw new Error(`fixture base must be a loopback http(s) origin: ${base}`);
    }
    return u.origin;
}
// Only the exact recipe forms published in llms.txt: GET curl -fsS with an optional Accept: text/markdown
// header, optionally piped to one jq expression or head -20. No shell, flags, redirects or extra commands.
const RECIPE_RE = /^curl -fsS(?: -H "([^"]*)")? "([^"\s]+)"(?: \| (jq '([^']*)'|head -20))?$/;
function parseRecipe(command, base) {
    const origin = fixtureOrigin(base);
    const text = String(command);
    if (/[\n\r]/.test(text)) throw new Error('refusing multiline recipe command');
    const m = RECIPE_RE.exec(text);
    if (!m) throw new Error('refusing unsupported recipe command');
    const header = m[1] === undefined ? null : m[1];
    if (header !== null && header !== 'Accept: text/markdown') throw new Error(`refusing unsupported recipe header: ${header}`);
    let u;
    try { u = new URL(m[2]); } catch { throw new Error(`recipe target is not a valid URL: ${m[2]}`); }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) throw new Error(`refusing non-loopback recipe target: ${m[2]}`);
    if (!LOOPBACK_HOSTS.has(hostnameOf(u))) throw new Error(`refusing non-loopback recipe target: ${m[2]}`);
    if (u.origin !== origin) throw new Error(`recipe target is outside the fixture origin ${origin}: ${m[2]}`);
    const curlArgs = ['-fsS'];
    if (header !== null) curlArgs.push('-H', header);
    curlArgs.push(u.href);
    const stage = m[3] ? (m[4] !== undefined ? { name: 'jq', args: [m[4]] } : { name: 'head', args: ['-20'] }) : null;
    return { curlArgs, stage };
}
function recipesFor(llms, base) {
    fixtureOrigin(base);
    const block = /## Command line[\s\S]*?```sh\n([\s\S]*?)```/.exec(llms);
    assert.ok(block, 'llms.txt has a fenced Command line shell block');
    const commands = block[1].split('\n').map((line) => line.trim()).filter((line) => line.startsWith('curl '));
    assert.strictEqual(commands.length, 3, 'three curl recipes');
    return commands.map((command) => command.replaceAll('https://openvibe.tours', base));
}
async function runRecipe(command, { base, timeoutMs = 10_000 } = {}) {
    const { curlArgs, stage } = parseRecipe(command, base);
    return await new Promise((resolve, reject) => {
        const procs = [];
        const out = [];
        const err = [];
        let settled = false;
        let timer = null;
        const fail = (e) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* already gone */ } }
            reject(e);
        };
        const spawnProc = (name, args, stdio) => {
            const p = spawn(name, args, { shell: false, stdio });
            procs.push(p);
            p.on('error', (e) => fail(e));
            return p;
        };
        const curl = spawnProc('curl', curlArgs, ['ignore', 'pipe', 'pipe']);
        curl.stderr.on('data', (d) => err.push(d));
        let finalProc = curl;
        if (stage) {
            const next = spawnProc(stage.name, stage.args, ['pipe', 'pipe', 'pipe']);
            next.stderr.on('data', (d) => err.push(d));
            next.stdout.on('data', (d) => out.push(d));
            curl.stdout.pipe(next.stdin);
            curl.stdout.on('error', () => {});
            next.stdin.on('error', () => {});
            finalProc = next;
        } else {
            curl.stdout.on('data', (d) => out.push(d));
        }
        let remaining = procs.length;
        let finalCode = null;
        for (const p of procs) {
            p.on('close', (code, signal) => {
                if (p === finalProc) finalCode = { code, signal };
                remaining--;
                if (remaining > 0 || settled) return;
                if (finalCode.code === 0) {
                    settled = true;
                    clearTimeout(timer);
                    resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
                } else {
                    fail(Object.assign(new Error(`recipe pipeline failed (${finalCode.code == null ? finalCode.signal : finalCode.code}): ${Buffer.concat(err).toString('utf8').trim()}`), { code: finalCode.code, signal: finalCode.signal }));
                }
            });
        }
        timer = setTimeout(() => {
            const e = new Error(`recipe timed out after ${timeoutMs} ms`);
            e.killed = true;
            e.code = 'ETIMEDOUT';
            fail(e);
        }, timeoutMs);
    });
}
const rssIds = (xml) => [...xml.matchAll(/<item>[\s\S]*?<guid[^>]*>([^<]+)<\/guid>[\s\S]*?<\/item>/g)].map((m) => m[1]);
const rssLinks = (xml) => [...xml.matchAll(/<item>[\s\S]*?<link>([^<]+)<\/link>[\s\S]*?<\/item>/g)].map((m) => m[1]);
const atomIds = (xml) => [...xml.matchAll(/<entry>[\s\S]*?<id>([^<]+)<\/id>/g)].map((m) => m[1]);
const atomLinks = (xml) => [...xml.matchAll(/<entry>[\s\S]*?<link href="([^"]+)"\/>/g)].map((m) => m[1]);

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

            // Execute every recipe line from llms.txt against the booted test server.
            const [citiesCmd, liveCmd, markdownCmd] = recipesFor(llms.text, t.base);
            const citiesOut = (await runRecipe(citiesCmd, { base: t.base })).stdout;
            assert.match(citiesOut.trim(), /^\d+$/, 'cities recipe prints a numeric count');
            assert.ok(Number(citiesOut.trim()) >= 1, 'cities recipe finds fixture cities');
            const liveOut = (await runRecipe(liveCmd, { base: t.base })).stdout;
            const liveJson = JSON.parse(liveOut);
            assert.ok(Number.isInteger(liveJson.live) && Number.isInteger(liveJson.recent), 'live recipe prints live/recent counts');
            const markdownOut = (await runRecipe(markdownCmd, { base: t.base })).stdout;
            assert.ok(markdownOut.replace(/\n$/, '').split('\n').length <= 20, 'Markdown recipe pipes through head');
            assert.match(markdownOut, /^---\n[\s\S]*title:/, 'Markdown recipe returns the Markdown twin, not HTML');
        });
        await check('RSS, Atom and JSON Feed carry the same items in the same order', async () => {
            const rss = await t.get('/feed.xml');
            const atom = await t.get('/feed.atom');
            const json = await t.get('/feed.json');
            assert.strictEqual(rss.status, 200);
            assert.strictEqual(atom.status, 200);
            assert.strictEqual(json.status, 200);
            const body = JSON.parse(json.text);
            const rIds = rssIds(rss.text), aIds = atomIds(atom.text), jIds = body.items.map((item) => item.id);
            const rLinks = rssLinks(rss.text), aLinks = atomLinks(atom.text), jLinks = body.items.map((item) => item.url);
            assert.ok(rIds.length >= 1, 'feed carries at least one route');
            assert.deepStrictEqual(rIds, aIds, 'RSS and Atom ids are in the same order');
            assert.deepStrictEqual(rIds, jIds, 'RSS and JSON Feed ids are in the same order');
            assert.deepStrictEqual(rLinks, aLinks, 'RSS and Atom links are in the same order');
            assert.deepStrictEqual(rLinks, jLinks, 'RSS and JSON Feed links are in the same order');
        });
        await check('Atom output is valid RFC 4287 with a feed-level author and entry updates', async () => {
            const r = await t.get('/feed.atom');
            assert.strictEqual(r.status, 200, r.text);
            assertAtomRfc4287(r.text, 'OpenVibe.Tours', 'https://openvibe.tours/');
            const again = await t.get('/feed.atom');
            assert.strictEqual(r.text, again.text, 'Atom is stable between calls');
        });
        await check('recipe runner restricts commands to approved forms on the fixture origin and bounds the pipeline', async () => {
            assert.throws(() => recipesFor('## Command line\n```sh\ncurl -fsS "https://openvibe.tours/llms.txt"\n```', 'https://example.com'), /fixture base must be a loopback/);
            for (const [command, pattern] of [
                ['curl -fsS "https://example.com/"', /refusing non-loopback recipe target/],
                ['curl -fsS "http://10.1.2.3/"', /refusing non-loopback recipe target/],
                ['curl -fsS "http://127.0.0.1:1/elsewhere"', /outside the fixture origin/],
                [`curl -fsS "${t.base}/llms.txt" && touch /tmp/opencode/recipe-should-not-run`, /refusing unsupported recipe command/],
                [`curl -fsS "${t.base}/llms.txt" | sh`, /refusing unsupported recipe command/],
                [`curl -fsS "${t.base}/llms.txt" ; touch /tmp/opencode/recipe-should-not-run`, /refusing unsupported recipe command/],
                [`URL=${t.base}; curl -fsS "$URL/llms.txt"`, /refusing unsupported recipe command/],
                [`curl -fsS -H "X-Evil: 1" "${t.base}/llms.txt"`, /refusing unsupported recipe/],
                ['echo no-url', /refusing unsupported recipe command/],
            ]) await assert.rejects(runRecipe(command, { base: t.base }), pattern, command);

            // A timed-out pipeline kills curl too, closing the loopback request promptly instead of leaving it open.
            let onClose;
            const closed = new Promise((resolve) => { onClose = resolve; });
            const slow = http.createServer((req, res) => {
                req.on('close', () => onClose({ url: req.url, ended: res.writableEnded }));
            });
            await new Promise((resolve) => slow.listen(0, '127.0.0.1', resolve));
            const slowBase = `http://127.0.0.1:${slow.address().port}`;
            try {
                let caught;
                try {
                    await runRecipe(`curl -fsS "${slowBase}/slow?kind=city" | jq '.count'`, { base: slowBase, timeoutMs: 150 });
                } catch (err) { caught = err; }
                assert.ok(caught && caught.killed === true && caught.code === 'ETIMEDOUT', `slow recipe timed out (${caught && caught.message})`);
                const req = await Promise.race([closed, new Promise((resolve) => setTimeout(() => resolve(null), 100))]);
                assert.ok(req && req.url === '/slow?kind=city' && req.ended === false, 'timed-out request is closed by the pipeline timeout');
            } finally {
                slow.closeAllConnections?.();
                await new Promise((resolve) => slow.close(resolve));
            }
        });
    } finally { await t.close(); }
    done();
})();
