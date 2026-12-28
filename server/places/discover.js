'use strict';

const { fetchJson, createPacer, SourceError } = require('../sources/http');
const { createWikidata } = require('../sources/wikidata');
const { createWikivoyage } = require('../sources/wikivoyage-client');
const { parseCityPage } = require('../sources/wikivoyage');
const { placeFromElement } = require('../sources/osm');
const { slugify } = require('../store');
const { createPhotoCache } = require('./photo-cache');

function createDiscover({ config, s, store, jobs, fetchImpl = globalThis.fetch, log = console }) {
    const nominatimPace = createPacer(Math.max(1100, config.openData.minIntervalMs));
    const wikidata = createWikidata({ config, fetchImpl, pace: s.pace, log });
    const wikivoyage = createWikivoyage({ config, fetchImpl, pace: s.pace });
    const photoCache = createPhotoCache({ config, s, fetchImpl, log });
    const pending = new Map();
    const keyOf = (q) => String(q || '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 120);

    async function search(q, limit = 5) {
        const url = `${config.upstreams.nominatim}/search?${new URLSearchParams({ q, format: 'jsonv2', addressdetails: '1', extratags: '1', namedetails: '1', limit: String(limit) })}`;
        const { json } = await fetchJson(url, {
            fetchImpl, pace: nominatimPace, userAgent: config.openData.userAgent,
            timeoutMs: Math.min(12_000, config.upstreams.timeoutMs), label: 'Nominatim', retries: 0,
        });
        // Only a list is an answer: an error object (a temporary application error answered with 200) is a failed
        // search, so it is never remembered as "no such place" or "no such city".
        if (!Array.isArray(json)) throw new SourceError('Nominatim answered something that is not a list of places');
        return json;
    }

    async function ensureCity(name, { populate = true } = {}) {
        const key = keyOf(name);
        if (key.length < 2 || key.length > 80) return null;
        const existing = await store.cityBySlug(slugify(key));
        if (existing) {
            if (!populate) return existing;
            if (pending.has(`city:${key}`)) return pending.get(`city:${key}`);
            const task = (async () => {
                const source = await store.citySource(existing.id);
                let stored = null;
                try { stored = JSON.parse(source?.wikitext || 'null'); } catch { /* old source format */ }
                let pages = Array.isArray(stored?.pages) ? [...stored.pages] : [];
                // A district link that is a redirect or a missing page never matches a stored title: the titles already
                // asked for are kept with the source, so each one is fetched once, not on every visit.
                const tried = new Set(Array.isArray(stored?.tried) ? stored.tried : []);
                let added = false;
                if (!pages.length) {
                    try {
                        const main = await wikivoyage.page(existing.wikivoyage_title || existing.name);
                        if (main) { pages = [main]; added = true; }
                    } catch (err) { log.warn(`[Tours discover] Wikivoyage ${existing.name}: ${err.message}`); }
                }
                const districts = pages.length ? parseCityPage(pages[0].wikitext, pages[0].title,
                    { districts: config.openData.districtPages }).districts : [];
                const known = new Set(pages.map((p) => p.title));
                const missing = districts.filter((title) => !known.has(title) && !tried.has(title));
                let answered = 0;
                for (const title of missing) {
                    try {
                        const sub = await wikivoyage.page(title);
                        tried.add(title);
                        answered += 1;
                        if (sub && !known.has(sub.title)) { pages.push(sub); known.add(sub.title); added = true; }
                    } catch (err) { log.warn(`[Tours discover] Wikivoyage ${title}: ${err.message}`); }
                }
                if (pages.length && (!source || added || answered)) await store.upsertCitySource(existing.id, {
                    wikivoyageTitle: pages[0].title, wikitext: JSON.stringify({ pages, tried: [...tried] }),
                    sourceUrl: pages[0].sourceUrl, fetchedAt: pages[0].fetchedAt,
                });
                // Overpass and the photo lookups run only when the city's OpenStreetMap data is stale and no try started
                // in the last 15 minutes (a failed query leaves osm_fetched_at empty); a new district page alone only
                // adds its Wikivoyage places.
                const osmFresh = existing.osm_fetched_at && Date.now() - new Date(existing.osm_fetched_at).getTime() < 7 * 86_400_000;
                const triedLately = existing.osm_attempted_at && Date.now() - new Date(existing.osm_attempted_at).getTime() < 15 * 60_000;
                try {
                    if (!osmFresh && !triedLately) await jobs.places.populateCity(existing);
                    else if (added) await jobs.places.seedWikivoyage(existing);
                } catch (err) { log.warn(`[Tours discover] places ${existing.name}: ${err.message}`); }
                return store.cityBySlug(existing.slug);
            })().finally(() => pending.delete(`city:${key}`));
            pending.set(`city:${key}`, task);
            return task;
        }
        const cached = await s.db.maybe('SELECT city_id FROM tours_city_lookup WHERE query=$1 AND expires_at > now()', [key]);
        if (cached) return cached.city_id ? store.cityById(cached.city_id) : null;
        if (pending.has(`city:${key}`)) return pending.get(`city:${key}`);
        const task = (async () => {
            const hits = await search(name);
            const hit = hits.find((h) => ['city', 'town', 'municipality', 'village'].includes(h.addresstype || h.type)) || hits[0];
            const cityName = hit && (hit.address?.city || hit.address?.town || hit.address?.municipality || hit.address?.village || hit.name);
            const qid = hit?.extratags?.wikidata || null;
            const resolved = qid ? { qid } : (await wikidata.resolveQids([cityName || name])).get(cityName || name);
            if (!hit || !resolved || !/^Q[1-9][0-9]{0,11}$/.test(resolved.qid)) {
                await s.db.exec(`INSERT INTO tours_city_lookup(query, city_id, expires_at) VALUES ($1,NULL,now()+interval '1 day')
                    ON CONFLICT(query) DO UPDATE SET city_id=NULL, expires_at=EXCLUDED.expires_at`, [key]);
                return null;
            }
            const entity = (await wikidata.entities([resolved.qid])).get(resolved.qid);
            const nameOut = entity?.label || cityName || String(name).trim();
            const file = entity?.image ? (/^File:/i.test(entity.image) ? entity.image : `File:${entity.image}`) : null;
            const image = await photoCache.cache(file ? (await wikidata.imageInfo([file])).get(file) : null);
            const now = new Date().toISOString();
            const city = {
                name: nameOut, slug: slugify(nameOut), country: hit.address?.country || 'Unknown',
                countryCode: hit.address?.country_code?.toUpperCase() || null, region: hit.address?.state || null,
                lat: Number(hit.lat), lon: Number(hit.lon), population: entity?.population || null,
                populationYear: entity?.populationYear || null, populationScope: entity?.populationScope || null,
                wikidataId: resolved.qid, wikipediaTitle: nameOut, wikivoyageTitle: entity?.wikivoyageTitle || nameOut,
                imageUrl: image?.url || null, imageCredit: image?.credit || null, imageLicense: image?.license || null,
                imageLicenseUrl: image?.licenseUrl || null, imageSourceUrl: image?.sourceUrl || null,
                source: 'wikidata', sourceUrl: `https://www.wikidata.org/wiki/${resolved.qid}`, fetchedAt: now,
            };
            let page = null;
            try { page = await wikivoyage.page(city.wikivoyageTitle); } catch (err) { log.warn(`[Tours discover] Wikivoyage ${nameOut}: ${err.message}`); }
            if (page) {
                city.summary = parseCityPage(page.wikitext, page.title, { districts: 0 }).summary;
                city.wikivoyageTitle = page.title;
            }
            const cityId = await store.upsertCity(city);
            if (page) {
                const pages = [page];
                const tried = [];
                const districts = parseCityPage(page.wikitext, page.title, { districts: config.openData.districtPages }).districts;
                for (const district of districts) {
                    try {
                        const sub = await wikivoyage.page(district);
                        tried.push(district);
                        if (sub && !pages.some((p) => p.title === sub.title)) pages.push(sub);
                    } catch (err) { log.warn(`[Tours discover] Wikivoyage ${district}: ${err.message}`); }
                }
                await store.upsertCitySource(cityId, {
                    wikivoyageTitle: page.title, wikitext: JSON.stringify({ pages, tried }),
                    sourceUrl: page.sourceUrl, fetchedAt: page.fetchedAt,
                });
            }
            await s.db.exec(`INSERT INTO tours_city_lookup(query, city_id, expires_at) VALUES ($1,$2,now()+interval '30 days')
                ON CONFLICT(query) DO UPDATE SET city_id=EXCLUDED.city_id, expires_at=EXCLUDED.expires_at`, [key, cityId]);
            const stored = await store.cityById(cityId);
            if (populate) {
                try { await jobs.places.populateCity(stored); } catch (err) { log.warn(`[Tours discover] places ${nameOut}: ${err.message}`); }
            }
            return store.cityById(cityId);
        })().finally(() => pending.delete(`city:${key}`));
        pending.set(`city:${key}`, task);
        return task;
    }

    async function ensurePlace(name) {
        const key = keyOf(name);
        if (key.length < 3 || key.length > 120) return null;
        if (pending.has(`place:${key}`)) return pending.get(`place:${key}`);
        const task = (async () => {
            // The same name asked again is answered from its stored lookup (like tours_city_lookup), without a new
            // Nominatim search or photo lookup. A lookup whose place is gone is asked again.
            const cached = await s.db.maybe('SELECT place_id FROM tours_place_lookup WHERE query=$1 AND expires_at > now()', [key]);
            if (cached && !cached.place_id) return null;
            if (cached) {
                const stored = await store.placeById(cached.place_id);
                if (stored) return enrichPlace(stored);
            }
            // Only a clear answer is stored: a failed search or source throws before any of these.
            const remember = (placeId, ttl) => s.db.exec(`INSERT INTO tours_place_lookup(query, place_id, expires_at) VALUES ($1,$2,now()+$3::interval)
                ON CONFLICT(query) DO UPDATE SET place_id=EXCLUDED.place_id, expires_at=EXCLUDED.expires_at`, [key, placeId, ttl]);
            const none = async () => { await remember(null, '1 day'); return null; };
            const hits = await search(name, 3);
            const hit = hits.find((h) => h.osm_type && h.osm_id && h.name && Number.isFinite(Number(h.lat)) && Number.isFinite(Number(h.lon)));
            if (!hit) return none();
            const cityName = hit.address?.city || hit.address?.town || hit.address?.municipality || hit.address?.village;
            if (!cityName) return none();
            const city = await ensureCity(cityName, { populate: false });
            if (!city) return none();
            const tags = { name: hit.name, ...hit.extratags };
            if (!tags.tourism && !tags.leisure) tags[['park', 'garden'].includes(hit.type) ? 'leisure' : 'tourism'] = hit.type || 'attraction';
            const place = placeFromElement({ type: hit.osm_type, id: hit.osm_id, lat: hit.lat, lon: hit.lon, tags }, city.id, new Date().toISOString());
            if (!place) return none();
            const [photographed] = await jobs.places.photosFor([place]);
            const id = await store.upsertPlace(photographed);
            await remember(id, '30 days');
            return enrichPlace(await store.placeById(id));
        })().finally(() => pending.delete(`place:${key}`));
        pending.set(`place:${key}`, task);
        return task;
    }

    async function enrichPlace(place) {
        if (!place || place.description || (!place.wikipedia && !place.wikidata_id)) return place;
        try {
            // Checked this week for this same Wikipedia tag and Wikidata item and no guide found: the page answers as it
            // is, without asking Wikidata again. A place refreshed with another tag or item is checked at once.
            const checkedFor = `${place.wikipedia || ''}|${place.wikidata_id || ''}`;
            const tried = await s.db.maybe(`SELECT 1 AS tried FROM tours_places WHERE id=$1 AND guide_tried_for=$2
                AND guide_tried_at > now() - interval '7 days'`, [place.id, checkedFor]);
            if (tried) return place;
            const fromTag = String(place.wikipedia || '').match(/^en:(.{2,120})$/)?.[1] || null;
            const entity = !fromTag && place.wikidata_id ? (await wikidata.entities([place.wikidata_id])).get(place.wikidata_id) : null;
            const title = fromTag || entity?.wikipediaTitle;
            const guide = title ? await wikidata.article(title) : null;
            if (guide) return store.updatePlaceGuide(place.id, guide);
            // No English article (or none worth quoting) is remembered for this tag and item; a failed request, or an
            // error answered as JSON, threw above and is asked again.
            await s.db.exec('UPDATE tours_places SET guide_tried_at = now(), guide_tried_for = $2 WHERE id = $1', [place.id, checkedFor]);
            return place;
        } catch (err) { log.warn(`[Tours discover] Wikipedia ${place.id}: ${err.message}`); return place; }
    }

    return { ensureCity, ensurePlace, enrichPlace, search };
}

module.exports = { createDiscover };
