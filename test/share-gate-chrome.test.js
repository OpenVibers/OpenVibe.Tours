'use strict';
/**
 * The "not on the list" gate in a real headless Chrome (openvibe-shared 4.123.0's [data-ov-share-gate]): the trip page
 * carries markup only, ov-share.js draws the gate when it loads, signed out it offers Sign in, and a signed-in person
 * who is not on the list is offered Ask for access — with no console error and no CSP refusal.
 *
 * Skipped (exit 0) without Chrome, or with OV_SKIP_BROWSER=1; OV_REQUIRE_BROWSER=1 makes a missing Chrome an error. The
 * page is served by this repo's own app on a temporary database, so the CSP headers the browser sees are Tours'.
 */
const assert = require('assert');
const h = require('openvibe-shared/browser-harness');
const c = require('./helpers/chrome');
c.needChrome('share-gate-chrome');
const { boot, check, done } = require('./helpers/boot');
const { seed } = require('./helpers/seed');

(async () => {
    const t = await boot();
    const ada = t.network.addUser('ada');
    const cy = t.network.addUser('cy');
    const cookieOf = (user) => {
        const [name, ...rest] = t.signIn(user).split('=');
        return [name, rest.join('=')];
    };

    let browser;
    const pages = [];
    // Every console error, page error and browser log entry (a CSP refusal is one) of every page this test opened.
    const errors = () => pages.flatMap((p) => p.state.errors);
    const settled = async (p) => {
        await c.until(p, "document.querySelector('#trip-share-gate .ov-share-gate')", { timeout: 8000, why: 'the gate is drawn' });
        return await p.evaluate("document.querySelector('#trip-share-gate').textContent.replace(/\\s+/g, ' ').trim()");
    };
    const open = async (as) => {
        const ctx = await browser.newContext();
        const p = await h.openPage(browser, ctx);
        pages.push(p);
        if (as) await c.setCookie(p, ...cookieOf(as), t.base);
        await p.goto(`${t.base}/trips/${slug}`);
        return { p, ctx };
    };

    let slug;
    try {
        await check('a trip shared with Specific people, with nobody on the list yet', async () => {
            await seed(t);
            const made = await t.get('/api/v1/trips', { as: ada, json: { title: 'Lisbon in November', city_slug: 'lisbon', starts_on: '2026-11-10', ends_on: '2026-11-14' } });
            assert.strictEqual(made.status, 201, made.text);
            slug = made.json().slug;
            await t.ctx.sharing.setAudience({ subject: ada.subject }, slug, 'people');
        });

        await check('headless Chrome: the gate draws itself, signed out, with Sign in', async () => {
            browser = await c.start();
            const { p, ctx } = await open(null);
            assert.strictEqual(p.state.doc && p.state.doc.status, 404, 'the gate answers 404, never the trip');
            const text = await settled(p);
            assert.ok(/Sign in/.test(text), `signed out the gate offers Sign in, got: ${text}`);
            const href = await p.evaluate("document.querySelector('#trip-share-gate .ov-share-gate a').getAttribute('href')");
            assert.match(href, /^\/auth\/login\?next=/);
            await p.close();
            await ctx.dispose();
        });

        await check('headless Chrome: signed in as somebody not on the list, Ask for access', async () => {
            const { p, ctx } = await open(cy);
            const text = await settled(p);
            assert.ok(/Ask for access/.test(text), `a stranger is offered Ask for access, got: ${text}`);
            assert.ok(/@cy/.test(text), 'the gate names the account it is signed in as');
            await p.close();
            await ctx.dispose();
        });

        await check('headless Chrome: no uncaught error and no CSP refusal on the gate page', async () => {
            const refused = c.broken(errors());
            assert.deepStrictEqual(refused, [], `the gate page was refused: ${refused.join(' | ')}`);
        });

        await check('headless Chrome: that check sees a SyntaxError and a CSP refusal on the same page', async () => {
            // The same page, broken on purpose in the browser (kept out of the pages above): what this browser records
            // for a script that does not parse and one the CSP refuses must count, or the check above passes on anything.
            const ctx = await browser.newContext();
            const p = await h.openPage(browser, ctx);
            await p.goto(`${t.base}/trips/${slug}`);
            await p.evaluate(`(() => {
                const bad = document.createElement('script'); bad.textContent = 'let = ;'; document.head.append(bad);
                const away = document.createElement('script'); away.src = 'https://elsewhere.invalid/x.js'; document.head.append(away);
            })()`);
            await h.eventually(async () => {
                const seen = c.broken(p.state.errors);
                assert.ok(seen.some((e) => /SyntaxError/.test(e)), `a SyntaxError counts, saw: ${seen.join(' | ')}`);
                assert.ok(seen.some((e) => /Content Security Policy/.test(e)), `a CSP refusal counts, saw: ${seen.join(' | ')}`);
            }, { timeout: 8000 });
            await p.close();
            await ctx.dispose();
        });
    } finally {
        if (browser) await browser.close().catch(() => {});
        await t.close();
        done();
    }
})();
