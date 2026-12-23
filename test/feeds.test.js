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
// The only three recipes the runner knows; served llms.txt must match these lines exactly, and execution uses
// these fixed paths, headers, filters and arguments (never a program or argument chosen by served text).
const PUBLIC_ORIGIN = 'https://openvibe.tours';
const HEAD_EOF_GRACE_MS = 200;
const EXPECTED_RECIPES = [
    { name: 'cities', path: '/api/v1/cities?limit=5', header: null, stage: { name: 'jq', args: ['.count'] },
        line: `curl -fsS "${PUBLIC_ORIGIN}/api/v1/cities?limit=5" | jq '.count'` },
    { name: 'live', path: '/api/v1/live', header: null, stage: { name: 'jq', args: ['{live: (.live | length), recent: (.recent | length)}'] },
        line: `curl -fsS "${PUBLIC_ORIGIN}/api/v1/live" | jq '{live: (.live | length), recent: (.recent | length)}'` },
    { name: 'markdown', path: '/routes', header: 'Accept: text/markdown', stage: { name: 'head', args: ['-20'] },
        line: `curl -fsS -H "Accept: text/markdown" "${PUBLIC_ORIGIN}/routes" | head -20` },
];
function recipesFor(llms, base) {
    const origin = fixtureOrigin(base);
    const block = /## Command line[\s\S]*?```sh\n([\s\S]*?)```/.exec(llms);
    assert.ok(block, 'llms.txt has a fenced Command line shell block');
    const commands = block[1].split('\n').map((line) => line.trim()).filter((line) => line.startsWith('curl '));
    assert.strictEqual(commands.length, EXPECTED_RECIPES.length, 'three allowlisted curl recipes');
    const remaining = new Set(EXPECTED_RECIPES.map((r) => r.name));
    for (const line of commands) {
        const def = EXPECTED_RECIPES.find((r) => r.line === line);
        assert.ok(def && remaining.has(def.name), `recipe line is not one of the three allowlisted recipes: ${line}`);
        remaining.delete(def.name);
    }
    assert.strictEqual(remaining.size, 0, 'all three allowlisted recipes are present');
    return EXPECTED_RECIPES.map((def) => ({ name: def.name, origin }));
}
async function runRecipe(recipe, { timeoutMs = 10_000 } = {}) {
    assert.ok(recipe && typeof recipe === 'object', 'recipe object is required');
    const def = EXPECTED_RECIPES.find((r) => r.name === recipe.name);
    assert.ok(def, `recipe is not allowlisted: ${recipe.name}`);
    const origin = fixtureOrigin(recipe.origin);
    const target = new URL(def.path, origin);
    assert.ok(LOOPBACK_HOSTS.has(hostnameOf(target)), 'recipe target must be loopback');
    assert.strictEqual(target.origin, origin, 'recipe target must stay on the fixture origin');
    const curlArgs = ['-q', '-fsS', '--proto', '=http,https', '--noproxy', '*'];
    // A fully formed 20-line Markdown prefix can be smaller than curl's stdout buffer.
    if (def.header) curlArgs.push('--no-buffer', '-H', def.header);
    curlArgs.push(target.href);
    const stage = def.stage ? { name: def.stage.name, args: [...def.stage.args] } : null;
    const childEnv = { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', LANG: process.env.LANG || 'C', LC_ALL: process.env.LC_ALL || 'C', HOME: '/nonexistent', NO_PROXY: '*' };
    return await new Promise((resolve, reject) => {
        const procs = [];
        const results = new Map();
        const out = [];
        const err = [];
        let settled = false;
        let timer = null;
        let cutoffTimer = null;
        const fail = (e) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearTimeout(cutoffTimer);
            for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* already gone */ } }
            reject(e);
        };
        const spawnProc = (name, args, stdio) => {
            const p = spawn(name, args, { shell: false, stdio, env: childEnv });
            procs.push(p);
            p.on('error', (e) => fail(e));
            return p;
        };
        const curl = spawnProc('curl', curlArgs, ['ignore', 'pipe', 'pipe']);
        let curlReportedError = false;
        curl.stderr.on('data', (d) => { curlReportedError = true; err.push(d); });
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
        let canceledForHead = false;
        for (const p of procs) {
            p.on('close', (code, signal) => {
                results.set(p, { code, signal });
                remaining--;
                if (p === curl) clearTimeout(cutoffTimer);
                if (settled) return;
                if (p === finalProc && stage?.name === 'head' && code === 0
                    && curl.exitCode == null && curl.signalCode == null
                    && (Buffer.concat(out).toString('utf8').match(/\n/g) || []).length === 20) {
                    // A closed head can leave curl running. Drain stdout so a finite transfer can report
                    // EOF or truncation normally; only a still-open tail is deliberately canceled.
                    curl.stdout.unpipe();
                    curl.stdout.resume();
                    cutoffTimer = setTimeout(() => {
                        if (!settled && !curlReportedError && curl.exitCode == null && curl.signalCode == null) {
                            canceledForHead = curl.kill('SIGTERM');
                        }
                    }, HEAD_EOF_GRACE_MS);
                }
                if (remaining > 0) return;
                const final = results.get(finalProc) || {};
                let failure = null;
                if (final.code !== 0) failure = { stage: finalProc === curl ? 'curl' : stage.name, code: final.code, signal: final.signal };
                if (!failure) {
                    for (const proc of procs) {
                        if (proc === finalProc) continue;
                        const r = results.get(proc) || {};
                        if (r.code === 0) continue;
                        // Only our verified stop is success. Preserve any HTTP, partial transfer
                        // or other write failure that curl reports independently.
                        if (proc === curl && canceledForHead && !curlReportedError && r.signal === 'SIGTERM') continue;
                        failure = { stage: 'curl', code: r.code, signal: r.signal };
                        break;
                    }
                }
                if (!failure) {
                    settled = true;
                    clearTimeout(timer);
                    clearTimeout(cutoffTimer);
                    resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
                } else {
                    const detail = Buffer.concat(err).toString('utf8').trim();
                    const code = failure.code == null ? failure.signal : failure.code;
                    fail(Object.assign(new Error(`recipe pipeline failed at ${failure.stage} (${code})${detail ? `: ${detail}` : ''}`), failure));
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

            // Execute every allowlisted recipe from llms.txt against the booted test server.
            const [citiesRecipe, liveRecipe, markdownRecipe] = recipesFor(llms.text, t.base);
            const citiesOut = (await runRecipe(citiesRecipe)).stdout;
            assert.match(citiesOut.trim(), /^\d+$/, 'cities recipe prints a numeric count');
            assert.ok(Number(citiesOut.trim()) >= 1, 'cities recipe finds fixture cities');
            const liveOut = (await runRecipe(liveRecipe)).stdout;
            const liveJson = JSON.parse(liveOut);
            assert.ok(Number.isInteger(liveJson.live) && Number.isInteger(liveJson.recent), 'live recipe prints live/recent counts');
            const markdownOut = (await runRecipe(markdownRecipe)).stdout;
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
        const lines = ['---', 'title: "Fixture routes"', '---',
            ...Array.from({ length: 17 }, (_, i) => 'Walking route ' + (i + 1))];
        const first = lines.join('\n') + '\n';
        const short = '---\ntitle: "Fixture routes"\n---\n';
        const tail = 'Another public walking route, with a longer description.\n';
        for (const mode of ['short', 'exact', 'exact without newline', 'long', 'compact paused', 'fixed-length paused', 'trickled paused',
            'large paused', 'incomplete paused', 'not found', 'interrupted before cutoff', 'interrupted at cutoff']) {
            await check(`Markdown recipe: ${mode}`, async () => {
                let closed;
                const close = new Promise((resolve) => { closed = resolve; });
                const local = http.createServer((req, res) => {
                    assert.equal(req.url, '/routes');
                    assert.equal(req.headers.accept, 'text/markdown');
                    res.on('close', () => closed(res.writableEnded));
                    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
                    if (mode === 'not found') return res.writeHead(404).end('Not found');
                    if (mode.startsWith('interrupted')) {
                        res.writeHead(200, { 'Content-Length': 1000, Connection: 'close' });
                        return res.end(mode === 'interrupted before cutoff' ? short : first);
                    }
                    if (mode === 'short') return res.end(short);
                    if (mode === 'exact') return res.end(first);
                    if (mode === 'exact without newline') return res.end(first.slice(0, -1));
                    if (mode === 'long') return res.end(first + tail.repeat(24000));
                    if (mode === 'compact paused') return res.write(first);
                    if (mode === 'fixed-length paused') {
                        res.setHeader('Content-Length', Buffer.byteLength(first + tail));
                        return res.write(first);
                    }
                    if (mode === 'large paused') return res.write(first + tail.repeat(1200));
                    if (mode === 'incomplete paused') return res.write(first.slice(0, -1));
                    let index = 0;
                    // Deliver 20 genuinely separate small writes, then deliberately leave the tail open.
                    const tick = setInterval(() => {
                        res.write(lines[index++] + '\n');
                        if (index === lines.length) clearInterval(tick);
                    }, 5);
                    res.once('close', () => clearInterval(tick));
                });
                await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve));
                const origin = 'http://127.0.0.1:' + local.address().port;
                try {
                    const run = runRecipe({ name: 'markdown', origin }, { timeoutMs: 1600 });
                    if (mode === 'not found') await assert.rejects(run, { stage: 'curl', code: 22 });
                    else if (mode.startsWith('interrupted')) await assert.rejects(run, { stage: 'curl', code: 18 });
                    else if (mode === 'incomplete paused') await assert.rejects(run, { code: 'ETIMEDOUT' });
                    else {
                        const result = await run;
                        const expected = mode === 'short' ? short : mode === 'exact without newline' ? first.slice(0, -1) : first;
                        assert.equal(result.stdout, expected);
                    }
                    if (mode.endsWith('paused')) {
                        const ended = await Promise.race([close, new Promise((resolve) => {
                            setTimeout(() => resolve(null), 250).unref();
                        })]);
                        assert.equal(ended, false, 'pipeline closed the loopback request before EOF');
                    }
                } finally {
                    local.closeAllConnections?.();
                    await new Promise((resolve) => local.close(resolve));
                }
            });
        }

        await check('recipe runner allowlists the three recipes, fixes filters and arguments, checks every stage and bounds the pipeline', async () => {
            const blockOf = (lines) => `## Command line\n\n\`\`\`sh\n${lines.join('\n')}\n\`\`\``;
            const allowed = EXPECTED_RECIPES.map((r) => r.line);
            assert.throws(() => recipesFor(blockOf(allowed), 'https://example.com'), /fixture base must be a loopback/);
            assert.throws(() => recipesFor(blockOf([allowed[0].replace("jq '.count'", "jq 'env'"), allowed[1], allowed[2]]), t.base), /not one of the three allowlisted recipes/);
            assert.throws(() => recipesFor(blockOf([allowed[0], allowed[1], allowed[2], `curl -fsS "https://evil.example/"`]), t.base), /three allowlisted curl recipes/);
            assert.throws(() => recipesFor(blockOf([`${allowed[0]} && id`, allowed[1], allowed[2]]), t.base), /not one of the three allowlisted recipes/);
            assert.throws(() => recipesFor(blockOf([allowed[0], allowed[1], allowed[2].replace('head -20', 'sh')]), t.base), /not one of the three allowlisted recipes/);
            await assert.rejects(runRecipe({ name: 'cities', origin: 'https://example.com' }), /fixture base must be a loopback/);
            await assert.rejects(runRecipe({ name: 'evil', origin: t.base }), /recipe is not allowlisted/);
            // Extra fields on a recipe object cannot change the fixed stage/filter or curl arguments.
            const fixed = await runRecipe({ name: 'cities', origin: t.base, stage: { name: 'jq', args: ['env'] }, curlArgs: ['-K', '/etc/evil'] });
            assert.match(fixed.stdout.trim(), /^\d+$/, 'fixed cities filter still prints a numeric count');

            // A local 404 makes the curl stage fail; jq can exit 0 on empty input, so every stage must be checked.
            let seen404 = 0;
            const missing = http.createServer((req, res) => { seen404++; res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); });
            await new Promise((resolve) => missing.listen(0, '127.0.0.1', resolve));
            const missingBase = `http://127.0.0.1:${missing.address().port}`;
            try {
                let caught;
                try { await runRecipe({ name: 'cities', origin: missingBase }); } catch (err) { caught = err; }
                assert.ok(caught && caught.stage === 'curl' && caught.code === 22, `404 fails the curl stage (${caught && caught.message})`);
                assert.strictEqual(seen404, 1);
            } finally {
                missing.closeAllConnections?.();
                await new Promise((resolve) => missing.close(resolve));
            }

            // An interrupted transfer whose body is already parseable JSON still fails the curl stage.
            let seenCut = 0;
            const cut = http.createServer((req, res) => {
                seenCut++;
                res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
                res.write('{"count":1}');
                setTimeout(() => res.destroy(), 20);
            });
            await new Promise((resolve) => cut.listen(0, '127.0.0.1', resolve));
            const cutBase = `http://127.0.0.1:${cut.address().port}`;
            try {
                let caught;
                try { await runRecipe({ name: 'cities', origin: cutBase }); } catch (err) { caught = err; }
                assert.ok(caught && /recipe pipeline failed/.test(caught.message), `interrupted transfer fails (${caught && caught.message})`);
                assert.strictEqual(seenCut, 1);
            } finally {
                cut.closeAllConnections?.();
                await new Promise((resolve) => cut.close(resolve));
            }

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
                    await runRecipe({ name: 'cities', origin: slowBase }, { timeoutMs: 150 });
                } catch (err) { caught = err; }
                assert.ok(caught && caught.killed === true && caught.code === 'ETIMEDOUT', `slow recipe timed out (${caught && caught.message})`);
                const req = await Promise.race([closed, new Promise((resolve) => setTimeout(() => resolve(null), 100))]);
                assert.ok(req && req.url === '/api/v1/cities?limit=5' && req.ended === false, 'timed-out request is closed by the pipeline timeout');
            } finally {
                slow.closeAllConnections?.();
                await new Promise((resolve) => slow.close(resolve));
            }
        });
    } finally { await t.close(); }
    done();
})();
