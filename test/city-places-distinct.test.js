'use strict';
/**
 * One card per attraction (12-16, Codex's UI note #1330: Delhi listed Humayun's Tomb twice in its first four, with the
 * same photo; OpenStreetMap holds it as more than one object). Two places with the same name (case and punctuation
 * aside) are one when they lie within 500 m or share a photo; the better-ranked one stays. The same name far apart is
 * two places.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { seed } = require('./helpers/seed');
const osm = require('../server/sources/osm');

(async () => {
    const t = await boot();
    try {
        await seed(t);
        const city = await t.ctx.s.db.maybe('SELECT id FROM tours_cities ORDER BY id LIMIT 1');
        const at = new Date().toISOString();
        const place = (id, name, lat, lon) => ({ ...osm.placeFromElement({ type: 'node', id, lat, lon, tags: { tourism: 'attraction', name } }, city.id, at) });
        await t.ctx.store.upsertPlace({ ...place(92001, "Humayun's Tomb", 28.5933, 77.2507), rankScore: 9000 });
        await t.ctx.store.upsertPlace({ ...place(92002, 'Humayuns tomb', 28.5936, 77.2504), rankScore: 8000 });
        await t.ctx.store.upsertPlace({ ...place(92003, 'Clock Tower', 28.60, 77.20), rankScore: 7000 });
        await t.ctx.store.upsertPlace({ ...place(92004, 'Clock Tower', 28.70, 77.30), rankScore: 6000 });

        await check('the same attraction twice is one card; the same name far apart is two places', async () => {
            const names = (await t.ctx.store.cityPlaces(city.id, { limit: 200 })).filter((p) => [92001, 92002, 92003, 92004].includes(Number(p.osm_id))).map((p) => `${p.osm_id} ${p.name}`);
            assert.deepStrictEqual(names.filter((n) => /Humayun/i.test(n)), ["92001 Humayun's Tomb"], 'one tomb, the better-ranked record');
            assert.strictEqual(names.filter((n) => /Clock Tower/.test(n)).length, 2, 'two clock towers 14 km apart');
        });
    } finally {
        await done(t);
    }
})();
