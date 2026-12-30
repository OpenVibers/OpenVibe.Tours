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
const chrome = require('./helpers/chrome');
const { boot } = require('./helpers/boot');

function recordFirstChartFrame() {
    if (location.pathname !== '/') return;
    function sample() {
        const chart = document.querySelector('.tr-vis-svg');
        const style = chart && getComputedStyle(chart);
        if (!style || style.visibility !== 'visible' || style.display === 'none' || Number(style.opacity) === 0) {
            requestAnimationFrame(sample);
            return;
        }
        const drawsStroke = (selector) => {
            const path = chart.querySelector(selector);
            if (!path) return false;
            const ink = getComputedStyle(path);
            return ink.visibility === 'visible' && ink.display !== 'none' && ink.stroke !== 'none' &&
                Number(ink.opacity) > 0 && Number(ink.strokeOpacity) > 0 && parseFloat(ink.strokeWidth) > 0 && path.getTotalLength() > 0;
        };
        window.firstChartFrame = {
            opacity: Number(style.opacity),
            animation: style.animationName,
            grid: drawsStroke('.tr-grid'),
            arc: drawsStroke('.tr-arc'),
            walk: drawsStroke('.tr-walk'),
        };
    }
    requestAnimationFrame(sample);
}

async function submitCitySearch(page, useTouch) {
    await page.evaluate("document.querySelector('#sc-room-q').focus()");
    await page.send('Input.insertText', { text: 'Lis' });
    if (useTouch) {
        const point = await page.evaluate(`(() => {
            const button = document.querySelector('.sc-room-box button');
            button.scrollIntoView({ block: 'center' });
            const box = button.getBoundingClientRect();
            return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        })()`);
        await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
        await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
        const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
        await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...enter, text: '\r' });
        await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
    }
    await browserHarness.eventually(async () => {
        const result = await page.evaluate(`(() => ({
            path: location.pathname + location.search,
            links: Array.from(document.querySelectorAll('.tr-city-list .tr-city-row > a'), (link) => link.getAttribute('href')),
        }))()`);
        assert.equal(result.path, '/cities?q=Lis', 'the browser submits the typed query to the city directory');
        assert.deepEqual(result.links, ['/city/lisbon'], 'the directory renders the matching city');
    }, { timeout: 5000 });
}

async function checkArtworkMotion() {
    // The one decision every browser test makes (test/helpers/chrome.js): OV_REQUIRE_BROWSER=1 or OV_REQUIRE_CHROME=1
    // turns any skip into a failure.
    const { why: skipReason, error } = chrome.noBrowser();
    if (skipReason) {
        assert.ok(!error, `Tours chart motion requires Chrome (${skipReason})`);
        process.stdout.write(`Tours chart motion: skipped (${skipReason})\n`);
        return;
    }
    const t = await boot();
    let browser;
    try {
        await t.ctx.jobs.runOnce('cities', { limit: 100 });
        browser = await browserHarness.launch();
        const context = await browser.newContext();
        const motionCases = [
            ['off', 'no-preference', 'off', false],
            ['reduced', 'no-preference', 'reduced', false],
            ['auto', 'reduce', 'reduced', false],
            ['auto', 'no-preference', null, true],
            ['full', 'reduce', 'full', true],
        ];
        const cases = [390, 1280].flatMap(width =>
            ['paper', 'vibe'].flatMap(theme => motionCases.map(motionCase => [width, theme, ...motionCase]))
        );
        for (const [width, theme, motion, deviceMotion, resolved, animated] of cases) {
            const page = await browserHarness.openPage(browser, context, { width, block: ['https://*'] });
            try {
                await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: deviceMotion }] });
                await page.send('Page.addScriptToEvaluateOnNewDocument', {
                    source: `
                        localStorage.setItem('ov_theme', JSON.stringify({ id: ${JSON.stringify(theme)} }));
                        localStorage.setItem('ov_display', JSON.stringify({ seasonal: 'off', scheme: 'manual', motion: ${JSON.stringify(motion)} }));
                        (${recordFirstChartFrame})();
                    `,
                });
                const label = `${width}px ${theme}: ${motion}, device ${deviceMotion}`;
                // A returning visitor: openvibe-shared 4.576.0 defers theme-loader.js, and the first frame takes a
                // person's motion from the look it kept on the last visit (ov_paint, read by theme-first.js). The
                // first load keeps that look as the loader does on every visit; the second is the one measured.
                // Since 4.577.0 a chosen motion is kept and Auto keeps none: theme-first.js asks the device again.
                const keptMotion = motion === 'auto' ? null : resolved;
                await page.goto(t.base + '/', { maxMs: 15000 });
                await browserHarness.eventually(async () => {
                    const kept = await page.evaluate(`(() => {
                        const paint = JSON.parse(localStorage.getItem('ov_paint') || 'null');
                        return paint && paint.a ? paint.a['data-ov-motion'] || null : undefined;
                    })()`);
                    assert.equal(kept, keptMotion, `${label}: the visit keeps the look with its motion`);
                }, { timeout: 5000 });
                await page.goto(t.base + '/', { maxMs: 15000 });
                const firstFrame = await browserHarness.eventually(async () => {
                    const frame = await page.evaluate('window.firstChartFrame');
                    assert.ok(frame, `${label}: the route chart painted`);
                    return frame;
                }, { timeout: 5000 });
                assert.equal(firstFrame.animation, animated ? 'tr-vis-in' : 'none', `${label}: first visible frame`);
                assert.deepEqual([firstFrame.grid, firstFrame.arc, firstFrame.walk], [true, true, true], `${label}: grid, flight and walk are all drawn in the first visible frame`);
                if (!animated) assert.equal(firstFrame.opacity, 1, `${label}: visible immediately at full opacity`);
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
                    assert.equal(state.theme, theme, label);
                    assert.equal(state.motion, resolved, label);
                    assert.equal(state.viewport, width, label);
                    assert.equal(state.overflow, false, label);
                    assert.ok(state.target >= 44, label);
                    assert.equal(state.visibility, 'visible', label);
                    assert.equal(state.animation, animated ? 'tr-vis-in' : 'none', label);
                    if (!animated) assert.equal(state.opacity, '1', label);
                }, { timeout: 2500 });
                if (animated) {
                    const reveal = await page.evaluate(`(() => {
                        const chart = document.querySelector('.tr-vis-svg');
                        const animation = chart.getAnimations().find(a => a.animationName === 'tr-vis-in');
                        if (!animation) return null;
                        const duration = animation.effect.getTiming().duration;
                        const keyframes = animation.effect.getKeyframes().map(frame => Number(frame.opacity));
                        // A busy runner may miss the early frames. Seek to the midpoint to test interpolation.
                        animation.pause();
                        animation.currentTime = duration / 2;
                        const midpoint = Number(getComputedStyle(chart).opacity);
                        return { duration, keyframes, midpoint };
                    })()`);
                    assert.ok(reveal?.duration > 0, `${label}: the reveal has a positive duration`);
                    assert.deepEqual(reveal.keyframes, [0, 1], `${label}: the reveal fades from transparent to opaque`);
                    assert.ok(reveal.midpoint > 0 && reveal.midpoint < 1, `${label}: the chart is partially transparent during the reveal`);
                }
                if (width === 390 && theme === 'paper' && motion === 'full') {
                    const unfinished = await page.evaluate(`(() => {
                        const chart = document.querySelector('.tr-vis-svg');
                        chart.nextElementSibling.remove();
                        const style = getComputedStyle(chart);
                        return { visibility: style.visibility, animation: style.animationName };
                    })()`);
                    assert.deepEqual(unfinished, { visibility: 'hidden', animation: 'none' },
                        'the chart stays hidden until HTML parsing reaches the element after the SVG');
                }
                if (width === 390 && theme === 'paper' && motion === 'off') await submitCitySearch(page, true);
                if (width === 1280 && theme === 'vibe' && motion === 'full') await submitCitySearch(page, false);
            } finally {
                await page.close();
            }
        }
        await context.dispose();
        process.stdout.write(`Tours chart: grid and routes share the first visible frame in all ${cases.length} cases. Touch and Enter submit a real city search.\n`);
    } finally {
        await browser?.close();
        await t.close();
    }
}

checkArtworkMotion().catch(err => { process.stderr.write(err.stack + "\n"); process.exitCode = 1; });
