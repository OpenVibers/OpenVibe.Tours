'use strict';
/**
 * Sourced stop narration (plan 228): a stop carries audio only when it is shared under an open licence with its credit,
 * source page and full text. The route page then gives a player that loads nothing until pressed, a file to save for
 * walking with no signal, and the text; every other stop says plainly that it has no audio. No speech provider is used.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { stableId } = require('../server/store');
const { sharedStopAudio } = require('../server/places/stop-audio');

const AUDIO = {
    url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Alfama_walk.ogg',
    sourceUrl: 'https://commons.wikimedia.org/wiki/File:Alfama_walk.ogg',
    licence: 'CC BY-SA 4.0', credit: 'Ana Guide',
    transcript: 'You are standing below the castle walls, where the old Moorish town began.',
};

(async () => {
    await check('only openly licensed, credited, sourced audio with a text version is kept', async () => {
        assert.deepStrictEqual(sharedStopAudio(AUDIO), AUDIO);
        assert.strictEqual(sharedStopAudio({ ...AUDIO, licence: 'CC BY-NC 4.0' }), null, 'no NC');
        assert.strictEqual(sharedStopAudio({ ...AUDIO, licence: 'CC BY-ND 4.0' }), null, 'no ND');
        assert.strictEqual(sharedStopAudio({ ...AUDIO, licence: 'All rights reserved' }), null);
        assert.strictEqual(sharedStopAudio({ ...AUDIO, transcript: '   ' }), null, 'a text version is required');
        assert.strictEqual(sharedStopAudio({ ...AUDIO, credit: '' }), null, 'a credit is required');
        assert.strictEqual(sharedStopAudio({ ...AUDIO, sourceUrl: 'http://commons.wikimedia.org/x' }), null);
        assert.strictEqual(sharedStopAudio({ ...AUDIO, url: 'http://upload.wikimedia.org/a.ogg' }), null);
        assert.strictEqual(sharedStopAudio({ ...AUDIO, url: 'https://example.org/page.html' }), null, 'an audio file, not a page');
        assert.strictEqual(sharedStopAudio({ ...AUDIO, url: 'https://u:p@example.org/a.mp3' }), null);
        assert.strictEqual(sharedStopAudio(null), null);
        assert.strictEqual(sharedStopAudio({ ...AUDIO, licence: 'CC0' }).licence, 'CC0');
    });

    const t = await boot();
    try {
        const db = t.ctx.s.db;
        const cityId = stableId('cty', 'Q597');
        await db.exec(`INSERT INTO tours_cities (id, slug, name, country, lat, lon, wikidata_id, source_url, fetched_at)
            VALUES ($1, 'lisbon', 'Lisbon', 'Portugal', 38.72, -9.13, 'Q597', 'https://www.wikidata.org/wiki/Q597', now())
            ON CONFLICT (id) DO NOTHING`, [cityId]);
        const stop = (n, extra) => ({ title: `Stop ${n}`, note: `Note ${n}.`, lat: 38.71 + n / 1000, lon: -9.13, ...extra });
        await t.ctx.store.replaceRoutesForCity(cityId, [{
            key: 'Q597:audio', slug: 'lisbon-audio', title: 'Lisbon: a self-guided walk', sourceUrl: 'https://en.wikivoyage.org/wiki/Lisbon',
            distanceM: 1200, durationMin: 20,
            stops: [stop(1, { audio: AUDIO }), stop(2, { audio: { ...AUDIO, licence: 'CC BY-NC 4.0' } }), stop(3), stop(4, { note: null })],
        }]);
        const routeId = stableId('rte', 'Q597:audio');

        await check('the store keeps the shared audio and drops what may not be shared', async () => {
            const rows = await db.many('SELECT position, audio_status, audio_url, audio_licence, audio_credit, audio_transcript FROM tours_route_stops WHERE route_id = $1 ORDER BY position', [routeId]);
            assert.deepStrictEqual(rows.map((r) => r.audio_status), ['ready', 'none', 'none', 'none']);
            assert.strictEqual(rows[0].audio_licence, 'CC BY-SA 4.0');
            assert.strictEqual(rows[1].audio_url, null);
            const api = await t.get(`/api/v1/routes/${routeId}`);
            assert.strictEqual(api.status, 200);
            const s1 = api.json().route.stops[0];
            assert.strictEqual(s1.audio_credit, 'Ana Guide');
            assert.strictEqual(s1.audio_source_url, AUDIO.sourceUrl);
            assert.strictEqual(s1.audio_transcript, AUDIO.transcript);
        });

        await check('the database refuses ready audio without a licence, credit, source or text', async () => {
            await assert.rejects(db.exec(`UPDATE tours_route_stops SET audio_status = 'ready', audio_url = 'https://a.example/x.mp3'
                WHERE route_id = $1 AND position = 3`, [routeId]), /tours_route_stops_audio_sourced/);
        });

        await check('the route page: a player on demand, a file to keep, the text, and an honest no-audio line', async () => {
            const r = await t.get(`/routes/${routeId}`);
            assert.strictEqual(r.status, 200);
            const html = r.text;
            assert.strictEqual((html.match(/<audio /g) || []).length, 1, 'one player, for the one shared recording');
            assert.match(html, /<audio class="tr-audio-player" controls preload="none" src="https:\/\/upload\.wikimedia\.org\/wikipedia\/commons\/a\/ab\/Alfama_walk\.ogg"/);
            assert.match(html, /Narration by Ana Guide · CC BY-SA 4\.0 · <a href="https:\/\/commons\.wikimedia\.org\/wiki\/File:Alfama_walk\.ogg"/);
            assert.match(html, /<a class="tr-btn tr-btn-quiet" href="[^"]+Alfama_walk\.ogg" download rel="noopener">Save audio file<\/a>/);
            assert.match(html, /<summary>Read the narration<\/summary><p>You are standing below the castle walls/);
            assert.strictEqual((html.match(/No audio for this stop: read the note above\./g) || []).length, 2, 'the NC stop and the plain stop');
            assert.match(html, /No audio for this stop\.<\/p>/, 'a stop without a note does not point at one');
            assert.doesNotMatch(html, /speech-synthesis|not available/);
        });
    } finally {
        await t.close();
    }
    done();
})();
