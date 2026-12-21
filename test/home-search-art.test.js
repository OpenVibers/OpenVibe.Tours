'use strict';

const assert = require('node:assert/strict');
const { home } = require('../server/views/index');

const html = String(home());
const form = html.match(/<form class="sc-room-box"[\s\S]*?<\/form>/)?.[0];
assert.match(form, /method="get" action="\/cities"/);
assert.match(form, /<label[^>]+for="sc-room-q">Find a city<\/label>/);
assert.match(form, /type="search" name="q" placeholder="Any city: Seattle, Lisbon, Tokyo…"/);
assert.doesNotMatch(form, /data-ov-typed/);
const drawing = html.match(/<svg[^>]*class="tr-vis-svg"[\s\S]*?<\/svg>/)?.[0];
assert.match(drawing, /visibility="hidden">/);
assert.match(drawing, /class="tr-grid" fill="none"/);
assert.match(drawing, /class="tr-arc"/);
assert.match(drawing, /class="tr-walk"/);
console.log('Tours home submits a steady city search and renders the artwork together.');

const browserHarness = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers/boot');

async function checkArtworkMotion() {
    if (process.env.OV_SKIP_BROWSER === '1' || !browserHarness.findChrome()) {
        process.stdout.write('Tours chart motion: skipped (Chrome unavailable)\n');
        return;
    }
    const t = await boot();
    let browser;
    try {
        browser = await browserHarness.launch();
        const context = await browser.newContext();
        const cases = [
            [390, 'paper', 'off', 'no-preference', 'off', false],
            [390, 'vibe', 'reduced', 'no-preference', 'reduced', false],
            [1280, 'paper', 'auto', 'reduce', 'reduced', false],
            [1280, 'vibe', 'auto', 'no-preference', null, true],
            [1280, 'vibe', 'full', 'reduce', 'full', true],
        ];
        for (const [width, theme, motion, deviceMotion, resolved, animated] of cases) {
            const page = await browserHarness.openPage(browser, context, { width, block: ['https://*'] });
            try {
                await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: deviceMotion }] });
                await page.send('Page.addScriptToEvaluateOnNewDocument', {
                    source: `
                        localStorage.setItem('ov_theme', JSON.stringify({ id: ${JSON.stringify(theme)} }));
                        localStorage.setItem('ov_display', JSON.stringify({ seasonal: 'off', scheme: 'manual', motion: ${JSON.stringify(motion)} }));
                    `,
                });
                await page.goto(t.base + '/', { maxMs: 15000 });
                await browserHarness.eventually(async () => {
                    const state = await page.evaluate(`(() => {
                        const chart = document.querySelector('.tr-vis-svg');
                        const form = document.querySelector('.sc-room-box');
                        const styles = getComputedStyle(chart);
                        return {
                            theme: document.documentElement.dataset.theme,
                            motion: document.documentElement.getAttribute('data-ov-motion'),
                            viewport: innerWidth,
                            overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
                            target: form.querySelector('button').getBoundingClientRect().height,
                            visibility: styles.visibility,
                            opacity: styles.opacity,
                            animation: styles.animationName,
                        };
                    })()`);
                    const label = `${width}px ${theme}: ${motion}, device ${deviceMotion}`;
                    assert.equal(state.theme, theme, label);
                    assert.equal(state.motion, resolved, label);
                    assert.equal(state.viewport, width, label);
                    assert.equal(state.overflow, false, label);
                    assert.ok(state.target >= 44, label);
                    assert.equal(state.visibility, 'visible', label);
                    assert.equal(state.animation, animated ? 'tr-vis-in' : 'none', label);
                    if (!animated) assert.equal(state.opacity, '1', label);
                }, { timeout: 2500 });
            } finally {
                await page.close();
            }
        }
        await context.dispose();
        process.stdout.write('Tours chart: full fades and Off, Reduced and Auto with reduced device motion are immediate.\n');
    } finally {
        await browser?.close();
        await t.close();
    }
}

checkArtworkMotion().catch(err => { process.stderr.write(err.stack + "\n"); process.exitCode = 1; });
