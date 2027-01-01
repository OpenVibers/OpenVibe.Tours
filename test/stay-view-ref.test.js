'use strict';
// Render the real public stay card surfaces from invented Rent listing metadata.
// No app, database, actual listings, tracker, account or external service.
const assert = require('node:assert/strict');
const views = require('../server/views');
const { stayOf } = require('../server/sources/rent');
const { wireStay, stableId } = require('../server/store');

const city = { id: 'cty_01J00000000000000000000000', slug: 'fixture', name: 'Fixture city',
    country: 'Exampleland', lat: 0, lon: 0, source: 'wikivoyage', source_url: 'https://example.invalid/city' };
function listing(n) {
    const id = 'rnt_01J0000000000000000000000' + n;
    const st = stayOf({ id, kind: 'room', period: 'day', price: 42, currency: 'USD', title: 'Fixture stay ' + n, neighbourhood: 'West park' },
        { cityId: city.id, cityName: city.name, rentUrl: 'https://example.invalid', fetchedAt: '2027-01-01T00:00:00Z' });
    assert.equal(st.externalId, id);
    return wireStay({ id: stableId('sty', st.externalId), external_id: st.externalId, city_id: st.cityId,
        city_name: st.cityName, title: st.title, kind: st.kind, price: st.price, currency: st.currency,
        period: st.period, neighbourhood: st.neighbourhood, url: st.url, fetched_at: st.fetchedAt });
}
const stays = [listing(1), listing(2)];
const render = {
    home: rows => views.home({ stays: rows }),
    city: rows => views.cityPage({ city, stays: rows }),
    stays: rows => views.staysPage({ stays: rows }),
};
const rentRefs = html => Array.from(html.matchAll(/data-ov-view="(rent:listing:[^"]+)"/g), m => m[1]);
for (const [name, page] of Object.entries(render)) {
    const html = page(stays);
    assert.deepEqual(rentRefs(html), stays.map(s => 'rent:listing:' + s.external_id), name + ': exact Rent IDs');
    for (const stay of stays) {
        const ref = 'rent:listing:' + stay.external_id;
        const card = html.match(new RegExp('<(?:article|li)\\b[^>]*data-ov-view="' + ref + '"[\\s\\S]*?</(?:article|li)>'))?.[0];
        assert.ok(card, name + ': ref on its own card');
        assert.ok(card.includes(stay.url) && card.includes(stay.title));
        assert.equal((card.match(/data-ov-view-count/g) || []).length, 1);
        assert.match(card, /<span class="tr-vc(?:-card)?" data-ov-view-count><\/span>/);
        assert.doesNotMatch(card, /data-ov-views=|data-ov-view-open/);
    }
    for (const ext of [null, '', stays[0].id, 'rnt_short']) {
        const bad = page([{ ...stays[0], external_id: ext }]);
        assert.deepEqual(rentRefs(bad), [], name + ': no guessed external ID');
        assert.ok(bad.includes(stays[0].title), name + ': listing still rendered');
        assert.ok(!bad.includes('rent:listing:'));
        const link = bad.indexOf(stays[0].url);
        const before = Math.max(bad.lastIndexOf('<article', link), bad.lastIndexOf('<li', link));
        const end = bad.indexOf(name === 'home' ? '</article>' : '</li>', link);
        assert.doesNotMatch(bad.slice(before, end), /data-ov-view-count/, name + ': no empty count on missing identity');
    }
    assert.deepEqual(rentRefs(page([])), [], name + ': empty shelf');
}
assert.equal(views.viewRef(stays[0].id), '', 'local stay id is not a Tours ref');
assert.equal(views.viewRef(stays[0].external_id), '', 'the stay-only marker is not a generic Tours page ref');
assert.equal(views.cityPage({ city }).includes('tours:city:' + city.id), true, 'existing city count retained');
console.log('stay-view-ref: public producer, three surfaces, two identities, missing/foreign IDs, empty shelf');
