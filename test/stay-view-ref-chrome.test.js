'use strict';
// Mount the real public renderers with installed kit and site CSS. Fill a count locally;
// don't load the tracker, request Rent/Media, or navigate off the fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const browserHarness = require('openvibe-shared/browser-harness');
const chrome = require('./helpers/chrome');
const { BUILTIN_THEMES, deriveTokens } = require('openvibe-shared/builtin-themes');
const rooms = require('openvibe-shared/rooms');
const views = require('../server/views');

chrome.needChrome('stay-view-ref-chrome');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const css = ['kit.css', 'room.css', 'showcase.css', 'theme-loader.css', 'ov-views.css', 'ov-small-actions.css']
    .map(name => fs.readFileSync(path.join(shared, name), 'utf8')).join('\n')
    + '\n' + fs.readFileSync(path.join(__dirname, '../public/css/tours.css'), 'utf8');
const stay = { id: 'sty_01J00000000000000000000000', external_id: 'rnt_01J00000000000000000000001',
    title: 'Fixture stay', city_name: 'Fixture city', kind: 'room', price: 42, currency: 'USD', period: 'day',
    neighbourhood: 'West park', url: 'https://example.invalid/listings/fixture' };
const city = { id: 'cty_01J00000000000000000000000', slug: 'fixture', name: 'Fixture city',
    country: 'Exampleland', lat: 0, lon: 0, source: 'wikivoyage', source_url: 'https://example.invalid/city' };
const pages = { home: views.home({stays:[stay]}), city: views.cityPage({city,stays:[stay]}), stays: views.staysPage({stays:[stay]}) };
const selector = '[data-ov-view="rent:listing:' + stay.external_id + '"] [data-ov-view-count]';
function documentFor(body, theme) {
    const t = BUILTIN_THEMES.find(x => x.id === theme);
    const tokens = Object.entries(deriveTokens(t.variables, t.mode)).map(([k,v]) => k+':'+v).join(';');
    return '<!doctype html><html data-theme="'+t.id+'" data-theme-mode="'+t.mode+'" data-ov-motion="off" style="'+tokens+'"><head>'
        + '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; connect-src \'none\'">'
        + '<style>'+css+'</style></head><body><main id="main" class="tr ov-room" style="'+rooms.style('tours')+'">'+body+'</main></body></html>';
}
(async () => {
    const browser = await chrome.start();
    try {
        const context = await browser.newContext();
        for (const [name, body] of Object.entries(pages)) for (const width of [390,1280]) for (const theme of ['paper','vibe']) {
            const label = name+' '+width+' '+theme;
            const p = await browserHarness.openPage(browser, context, {width,height:860,block:['https://*','http://*']});
            try {
                if (width === 390) await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                await p.goto('data:text/html;base64,'+Buffer.from(documentFor(body,theme)).toString('base64'),{maxMs:10000});
                const empty = await p.evaluate(`(() => { const el=document.querySelector(${JSON.stringify(selector)}); return el && {display:getComputedStyle(el).display, overflow:Math.max(0,document.documentElement.scrollWidth-innerWidth)}; })()`);
                assert.deepEqual(empty,{display:'none',overflow:0},label+': unknown count takes no room');
                await p.evaluate(`(() => {
                    const el=document.querySelector(${JSON.stringify(selector)});
                    el.classList.add('ov-view-count'); el.setAttribute('role','button'); el.setAttribute('tabindex','0');
                    el.setAttribute('aria-label','42 views'); el.textContent='42 views';
                    window.activated=0;
                    el.addEventListener('click',e=>{e.preventDefault();window.activated++});
                    el.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();window.activated++}});
                    el.scrollIntoView({block:'center',inline:'nearest'});
                })()`);
                const shown = await p.evaluate(`(() => {
                    const el=document.querySelector(${JSON.stringify(selector)}), row=el.closest('[data-ov-view]'), r=el.getBoundingClientRect(), c=row.getBoundingClientRect(), s=getComputedStyle(el), meta=getComputedStyle(el.parentElement);
                    const canvas=document.createElement('canvas'); canvas.width=canvas.height=1; const g=canvas.getContext('2d');
                    const lum=color=>{g.clearRect(0,0,1,1);g.fillStyle=color;g.fillRect(0,0,1,1);
                        const rgb=Array.from(g.getImageData(0,0,1,1).data).slice(0,3).map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
                        return rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722;};
                    const a=lum(s.color), b=lum(s.backgroundColor);
                    return {contrast:(Math.max(a,b)+.05)/(Math.min(a,b)+.05), font:s.fontSize, parentFont:meta.fontSize, nested:!!el.closest('a'),
                        visible:r.width>0&&r.height>0, inside:r.left>=c.left-.5&&r.right<=c.right+.5&&r.bottom<=c.bottom+.5,
                        overflow:Math.max(0,document.documentElement.scrollWidth-innerWidth), border:s.borderColor, ink:s.color, parentInk:meta.color,
                        coarse:matchMedia('(pointer: coarse)').matches, height:r.height, width:r.width,
                        hit:el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),
                        x:r.x+r.width/2,y:r.y+r.height/2};
                })()`);
                assert.equal(shown.visible&&shown.inside,true,label+': count fits card '+JSON.stringify(shown));
                assert.equal(shown.overflow,0,label+': no sideways scroll');
                assert.equal(shown.border,'rgba(0, 0, 0, 0)',label+': no nested visible border');
                assert.equal(shown.ink,shown.parentInk,label+': count inherits meta ink');
                assert.equal(shown.font,shown.parentFont,label+': count inherits meta size');
                assert.ok(shown.contrast>=4.5,label+': readable '+shown.contrast);
                assert.equal(shown.hit,true,label+': count remains reachable');
                assert.equal(shown.nested,false,label+': no interactive element inside listing link');
                assert.ok(shown.height>=44&&shown.width>=44,label+': interactive count target');
                if (width === 390) {
                    assert.ok(shown.coarse&&shown.height>=44&&shown.width>=44,label+': '+JSON.stringify(shown));
                    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:shown.x,y:shown.y}]});
                    await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                } else {
                    await p.evaluate(`(() => { const el=document.querySelector(${JSON.stringify(selector)}); (el.closest('[data-ov-view]').querySelector('.ovk-card-link') || el.closest('[data-ov-view]').querySelector('a')).focus(); })()`);
                    const tab={key:'Tab',code:'Tab',windowsVirtualKeyCode:9};
                    await p.send('Input.dispatchKeyEvent',{type:'keyDown',...tab});
                    await p.send('Input.dispatchKeyEvent',{type:'keyUp',...tab});
                    assert.equal(await p.evaluate('document.activeElement.getAttribute("aria-label")'),'42 views');
                    const key={key:'Enter',code:'Enter',windowsVirtualKeyCode:13};
                    await p.send('Input.dispatchKeyEvent',{type:'keyDown',...key});
                    await p.send('Input.dispatchKeyEvent',{type:'keyUp',...key});
                }
                await browserHarness.eventually(async()=>assert.equal(await p.evaluate('window.activated'),1,label+': one activation'));
                console.log(label+': empty hidden, filled '+shown.width+'x'+shown.height+', contrast '+shown.contrast.toFixed(2)+', no overflow, reachable');
            } finally { await p.close(); }
        }
    } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exit(1)});
