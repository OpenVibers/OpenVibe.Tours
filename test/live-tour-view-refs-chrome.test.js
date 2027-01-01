'use strict';
// Real public DTO normalizers, wire shape and page/card renderers, without starting Tours or a view collector.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const views = require('../server/views');
const { streamOf, vodOf, clipOf } = require('../server/sources/live');
const { wireLive } = require('../server/store');
const h = require('openvibe-shared/browser-harness');
const chrome = require('./helpers/chrome');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const opts = { fetchedAt: '2026-12-31T00:00:00.000Z', liveUrl: 'https://openvibe.live', videoBase: 'https://openvibe.video' };
const dto = { id: 9700, username: 'fixture', title: 'A walk in an invented town', viewer_count: 7 };
const wire = (x) => wireLive({ id: 'liv_fixture', kind: x.kind, external_id: x.externalId, username: x.username, display_name: x.displayName,
    title: x.title, viewer_count: x.viewerCount, url: x.url, fetched_at: x.fetchedAt });
const stream = wire(streamOf(dto, opts));
const vod = wire(vodOf({ ...dto, vod_id: 12 }, opts));
const clip = wire(clipOf({ ...dto, id: 7 }, opts));
const refs = (html) => [...html.matchAll(/data-ov-view="([^"]+)"/g)].map(m => m[1]).filter(s => /^(?:live|media):/.test(s));
const counts = (html) => (html.match(/data-ov-view-count/g) || []).length;
const ordered = ['live:stream:9700', 'media:vod:12', 'media:clip:7'];
const city = { id: 'cty_0', name: 'Test City', slug: 'test', lat: 0, lon: 0, source_url: 'https://example.invalid' };
const place = { id: 'plc_0', name: 'Test Place', city_name: 'Test City', city_slug: 'test', kind: 'park', lat: 0, lon: 0, source_url: 'https://example.invalid' };
const pages = {
    home: views.home({ live: [stream] }),
    recentHome: views.home({ recent: [vod, clip] }),
    live: views.livePage({ live: [stream], recent: [vod, clip] }),
    city: views.cityPage({ city, live: [stream, vod, clip] }),
    place: views.placePage({ place, live: [stream, vod, clip] }),
};
assert.deepEqual(refs(pages.live), ordered, 'live listing uses Live’s own exact public refs (not Tours ids)');
assert.deepEqual(refs(pages.city), ordered, 'city rows');
assert.deepEqual(refs(pages.place), ordered, 'place rows');
assert.deepEqual(refs(pages.home), [ordered[0], ordered[0]], 'home rail and actual live scene name the same item');
assert.deepEqual(refs(pages.recentHome), [ordered[1], ordered[2], ordered[1]], 'home recent rail and scene name recordings/clips');
for (const page of Object.values(pages)) {
    assert.equal(counts(page), refs(page).length, 'one empty count place for every reference');
    assert.doesNotMatch(page, /data-ov-view-open=/, 'lists do not open counted items');
}
assert.match(pages.live, /7 watching/, 'watching-now remains distinct from views');
// The existing adjacent fixture supplies id=1, a distinct recording id=77 and clip id=5.
const { LIVE } = require('./helpers/upstreams');
const oldLive = wire(streamOf(LIVE.streams[0], opts));
assert.deepEqual(refs(views.home({ live: [oldLive] })), ['live:stream:1', 'live:stream:1']);
assert.deepEqual(refs(views.livePage({ live: [oldLive], recent: [wire(vodOf(LIVE.recent[0], opts)), wire(clipOf(LIVE.clips[0], opts))] })), ['live:stream:1', 'media:vod:77', 'media:clip:5']);
const invalid = [wire(streamOf({ ...dto, id: undefined }, opts)), wire(streamOf({ ...dto, id: 'bad' }, opts)),
    wire(vodOf({ ...dto, vod_id: null }, opts)), { ...vod, external_id: 'vod-123' }, { ...vod, kind: 'clip' },
    { ...clip, external_id: 'clip-8' }, { ...clip, kind: 'vod' }, { ...stream, external_id: '0' }, { ...stream, external_id: '1'.repeat(16) }];
for (const l of invalid) {
    const html = views.livePage({ live: l.kind === 'stream' ? [l] : [], recent: l.kind !== 'stream' ? [l] : [] });
    assert.deepEqual(refs(html), [], `${l.kind} ${l.external_id}: no ref without the real item identity`);
    assert.equal(counts(html), 0);
}
console.log('live-tour-view-refs: exact refs on home, /live, city and place; missing/mismatched ids absent');

chrome.needChrome('live-tour-view-refs-chrome');
(async () => {
    const shared = path.dirname(require.resolve('openvibe-shared/kit'));
    const css = ['kit.css', 'room.css', 'showcase.css', 'ov-views.css'].map(x => fs.readFileSync(path.join(shared, x), 'utf8')).join('\n') + fs.readFileSync(path.join(__dirname, '../public/css/tours.css'), 'utf8');
    const browser = await chrome.start();
    try {
        let cells = 0, targets = 0;
        for (const width of [390, 1280]) for (const theme of BUILTIN_THEMES.filter(x => ['paper', 'vibe'].includes(x.id))) {
            const context = await browser.newContext();
            const page = await h.openPage(browser, context, { width, height: 900, block: ['https://*', 'http://*'] });
            try {
                await page.send('Emulation.setTouchEmulationEnabled', { enabled: width === 390, maxTouchPoints: 1 });
                for (const [name, body] of Object.entries(pages)) {
                    // Count visuals are an inert invented count; no Shared collector JS or other scripts are loaded.
                    const filled = body.replace(/<span class="([^"]*)" data-ov-view-count><\/span>/g, '<span class="$1 ov-view-count" data-ov-view-count role="button" tabindex="0">123 views</span>');
                    const variables = Object.entries(theme.variables).map(([k,v]) => `${k}:${v}`).join(';');
                    const html = `<!doctype html><html data-theme="${theme.id}" data-theme-mode="${theme.mode}" data-ov-motion="off"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;"><style>:root{${variables}} *{box-sizing:border-box}body{margin:0}${css}</style></head><body>${filled}</body></html>`;
                    await page.goto('data:text/html;base64,' + Buffer.from(html).toString('base64'), { maxMs: 6000, quietMs: 50 });
                    const result = await page.evaluate(`(() => { const nodes=[...document.querySelectorAll('[data-ov-view-count]')];
                        return {width:document.documentElement.scrollWidth, targets:nodes.map(n=>{n.scrollIntoView({block:'center',inline:'center'});n.focus();const r=n.getBoundingClientRect(), hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return {w:r.width,h:r.height,focus:document.activeElement===n,hit:hit===n||n.contains(hit),nested:!!n.closest('a'),ref:n.closest('[data-ov-view]')?.dataset.ovView};})};})()`);
                    assert.equal(result.targets.length, refs(body).length, `${name} ${width} ${theme.id}`);
                    assert.ok(result.width <= width, `${name} ${width} ${theme.id}: overflow ${result.width}`);
                    for (const t of result.targets) assert.ok(t.w >= 44 && t.h >= 44 && t.focus && t.hit && !t.nested && ordered.includes(t.ref), `${name} ${width} ${theme.id}: ${JSON.stringify(t)}`);
                    // Exercise the actual browser's keyboard order and phone touch hit dispatch. The only
                    // listener is an inert counter, not view collection or a network-dependent action.
                    const first = await page.evaluate(`(() => { const n=document.querySelector('[data-ov-view-count]');
                        n.scrollIntoView({block:'center',inline:'center'}); n.focus(); window.fixtureCountClicks=0;
                        n.addEventListener('click', e=>{e.preventDefault();window.fixtureCountClicks++;});
                        return true;})()`);
                    assert.equal(first, true);
                    for (const type of ['keyDown','keyUp']) await page.send('Input.dispatchKeyEvent', { type, key:'Tab', code:'Tab', windowsVirtualKeyCode:9 });
                    for (const type of ['keyDown','keyUp']) await page.send('Input.dispatchKeyEvent', { type, key:'Tab', code:'Tab', windowsVirtualKeyCode:9, modifiers:8 });
                    assert.equal(await page.evaluate('document.activeElement===document.querySelector("[data-ov-view-count]")'), true, `${name} ${width} ${theme.id}: Tab away and back`);
                    if (width === 390) {
                        const at = await page.evaluate(`(() => { const n=document.querySelector('[data-ov-view-count]'); n.scrollIntoView({block:'center',inline:'center'});const r=n.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
                        await page.send('Input.dispatchTouchEvent', { type:'touchStart', touchPoints:[at] });
                        await page.send('Input.dispatchTouchEvent', { type:'touchEnd', touchPoints:[] });
                        await h.eventually(async () => assert.equal(await page.evaluate('window.fixtureCountClicks'), 1, `${name} ${theme.id}: independent touch hit`));
                    }
                    targets += result.targets.length; cells++;
                }
            } finally { await page.close(); await context.dispose(); }
        }
        console.log(`live-tour-view-refs: ${cells} offline width/theme/page cells, ${targets} distinct 44px focus/hit targets`);
    } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode=1; });
