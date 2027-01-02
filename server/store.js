'use strict';

/**
 * Tours' data: the open place database (cities, places, routes and their stops), the Live/VOD and Rent rows the
 * jobs refresh, the job receipts the home shows, and a person's trips.
 *
 * Source rows carry their source URL and fetch time. A trip belongs to one Network subject; only its owner can
 * change it, and only a shared trip is readable by anyone else. No row holds a token.
 */
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { sharedStopAudio, storedStopAudio, stopKey } = require('./places/stop-audio');
const { stopAccess, routeAccess } = require('./places/route-access');
const { VISIBILITY } = require('./sharing');

/** The audiences the old column calls 'shared' (Everyone, Anyone with the link); every other one is 'private'. */
const SHARED_AUDIENCES = Object.keys(VISIBILITY).filter((a) => VISIBILITY[a] === 'shared');

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const VISIBILITIES = Object.freeze(['private', 'shared']);
const LIVE_KINDS = Object.freeze(['stream', 'vod', 'clip']);

/** A stable id from a natural key, so re-running a source job updates the same page instead of orphaning it. */
function stableId(prefix, key) {
    const h = crypto.createHash('sha256').update(String(key)).digest();
    let out = '';
    for (let i = 0; i < 26; i += 1) out += ALPHABET[h[i] % 32];
    return `${prefix}_${out}`;
}

function slugify(value) {
    return String(value == null ? '' : value).normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 90);
}
const placePath = (p) => `/place/${slugify(p.name_en || p.name) || 'place'}-${p.id}`;

const iso = (v) => (v == null ? null : (v instanceof Date ? v.toISOString() : String(v)));
const day = (v) => (v == null ? null : (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)));
const num = (v) => (v == null ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
const int = (v, def = 0) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : def);
const clean = (v, max = 1000) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const refusal = (status, code, message) => ({ ok: false, status, code, message });
const isIsoDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

function wireCity(row) {
    if (!row) return null;
    return {
        id: row.id, slug: row.slug, name: row.name, country: row.country, country_code: row.country_code || null,
        region: row.region || null, lat: num(row.lat), lon: num(row.lon), population: row.population == null ? null : Number(row.population), population_year: row.population_year == null ? null : Number(row.population_year),
        population_scope: row.population_scope || null,
        wikidata_id: row.wikidata_id, wikipedia_title: row.wikipedia_title || null, wikivoyage_title: row.wikivoyage_title || null,
        summary: row.summary || null, image_url: row.image_url || null, image_credit: row.image_credit || null,
        image_license: row.image_license || null, image_license_url: row.image_license_url || null,
        image_source_url: row.image_source_url || null,
        source: row.source, source_url: row.source_url, fetched_at: iso(row.fetched_at),
        osm_fetched_at: iso(row.osm_fetched_at),
        osm_attempted_at: iso(row.osm_attempted_at),
        created_at: iso(row.created_at), updated_at: iso(row.updated_at),
        ...(row.place_count != null ? { place_count: Number(row.place_count) } : {}),
        ...(row.route_count != null ? { route_count: Number(row.route_count) } : {}),
    };
}

function wirePlace(row) {
    if (!row) return null;
    return {
        id: row.id, city_id: row.city_id, city_slug: row.city_slug || null, city_name: row.city_name || null,
        osm_type: row.osm_type, osm_id: row.osm_id, name: row.name, name_en: row.name_en || null, kind: row.kind, lat: num(row.lat), lon: num(row.lon),
        address: row.address || null, website: row.website || null, opening_hours: row.opening_hours || null,
        wheelchair: row.wheelchair || null, fee: row.fee || null, wikidata_id: row.wikidata_id || null,
        wikipedia: row.wikipedia || null, image_url: row.image_url || null, image_credit: row.image_credit || null,
        image_license: row.image_license || null, image_license_url: row.image_license_url || null,
        image_source_url: row.image_source_url || null, gallery: typeof row.gallery === 'string' ? JSON.parse(row.gallery) : (row.gallery || []), description: row.description || null,
        guide_why: row.guide_why || null, guide_features: row.guide_features || null, guide_visit: row.guide_visit || null,
        guide_season: row.guide_season && String(row.guide_season).toLowerCase().includes(String(row.name).toLowerCase()) ? row.guide_season : null,
        source: row.source, source_url: row.source_url, fetched_at: iso(row.fetched_at),
        osm_url: ['wikivoyage', 'wikidata'].includes(row.osm_type) ? null : `https://www.openstreetmap.org/${row.osm_type}/${row.osm_id}`,
        map_url: `https://www.openstreetmap.org/?mlat=${row.lat}&mlon=${row.lon}#map=16/${row.lat}/${row.lon}`,
    };
}

function wireRoute(row, extra = {}) {
    if (!row) return null;
    return {
        id: row.id, city_id: row.city_id, city_slug: row.city_slug || null, city_name: row.city_name || null,
        slug: row.slug, title: String(row.title || '').replace(/: more of the See list$/i, ': more places to walk'), summary: row.summary || null, source: row.source, source_url: row.source_url,
        fetched_at: iso(row.fetched_at), distance_m: Number(row.distance_m) || 0, duration_min: Number(row.duration_min) || 0,
        stop_count: Number(row.stop_count) || 0, generated: row.generated !== false,
        created_at: iso(row.created_at), updated_at: iso(row.updated_at), ...extra,
    };
}

function wireStop(row) {
    if (!row) return null;
    return {
        position: Number(row.position), place_id: row.place_id || null, title: row.title, note: row.note || null,
        lat: num(row.lat), lon: num(row.lon), source: row.source, source_url: row.source_url,
        audio_status: row.audio_status || 'none', audio_url: row.audio_url || null,
        audio_licence: row.audio_licence || null, audio_credit: row.audio_credit || null,
        audio_source_url: row.audio_source_url || null, audio_transcript: row.audio_transcript || null,
        map_url: `https://www.openstreetmap.org/?mlat=${row.lat}&mlon=${row.lon}#map=17/${row.lat}/${row.lon}`,
        access: stopAccess(row),
    };
}

function wireLive(row) {
    if (!row) return null;
    return {
        id: row.id, kind: row.kind, external_id: row.external_id, username: row.username, display_name: row.display_name || null,
        title: row.title, category: row.category || null, thumbnail_url: row.thumbnail_url || null,
        viewer_count: Number(row.viewer_count) || 0, city_id: row.city_id || null, city_name: row.city_name || null,
        url: row.url, started_at: iso(row.started_at), ended_at: iso(row.ended_at), fetched_at: iso(row.fetched_at),
    };
}

function wireStay(row) {
    if (!row) return null;
    return {
        id: row.id, external_id: row.external_id, city_id: row.city_id || null, city_name: row.city_name,
        title: row.title, kind: row.kind, price: num(row.price), currency: row.currency, period: row.period,
        neighbourhood: row.neighbourhood || null, url: row.url, fetched_at: iso(row.fetched_at),
    };
}

function wireTrip(row) {
    if (!row) return null;
    return {
        id: row.id, slug: row.slug, title: row.title, city_id: row.city_id || null,
        starts_on: day(row.starts_on), ends_on: day(row.ends_on), notes: row.notes || null,
        visibility: row.visibility, revision: Number(row.revision) || 1,
        created_at: iso(row.created_at), updated_at: iso(row.updated_at),
    };
}

function createStore(s, { config = {}, sharing = null } = {}) {
    const db = s.db;
    const indexNow = require('./index-now').createIndexNow({ baseUrl: config.baseUrl,
        key: config.isProduction && !config.drill ? config.indexNow?.key : '' });
    const q = (t) => t || db;

    /** The viewer as openvibe-sdk/share wants it. Tours' pages and API both name the person by subject. */
    const asShareViewer = (viewer) => (viewer && viewer.subject ? { subject: viewer.subject } : null);
    /**
     * A trip's share row decides who may read it. A trip without one predates the backfill (a fixture, or a row made
     * by a migration): its old column decides, and it fails closed unless it was shared by link. A lookup that fails
     * opens it to nobody but its owner.
     */
    async function shareAccess(viewer, row) {
        if (!sharing) return { registered: false, view: row.visibility === 'shared', edit: false, audience: null };
        let audience = null;
        try { audience = await sharing.audienceOf(row.slug); } catch { return { registered: false, failed: true, view: false, edit: false, audience: null }; }
        if (!audience) return { registered: false, view: row.visibility === 'shared', edit: false, audience: null };
        const v = asShareViewer(viewer);
        const [view, edit] = await Promise.all([
            sharing.canView(v, row.slug).catch(() => false),
            sharing.canEdit(v, row.slug).catch(() => false),
        ]);
        return { registered: true, view, edit, audience };
    }

    // ── Cities ──────────────────────────────────────────────
    async function listCities({ limit = 100, offset = 0, q: query = null } = {}) {
        const lim = Math.min(200, Math.max(1, int(limit, 100)));
        const off = Math.max(0, int(offset, 0));
        const term = query ? `%${clean(query, 80).replace(/[%_]/g, '')}%` : null;
        const rows = await db.many(`
            SELECT c.*,
                   (SELECT COUNT(*) FROM tours_places p WHERE p.city_id = c.id)::int AS place_count,
                   (SELECT COUNT(*) FROM tours_routes r WHERE r.city_id = c.id)::int AS route_count
            FROM tours_cities c
            ${term ? 'WHERE c.name ILIKE $3 OR c.country ILIKE $3' : ''}
            ORDER BY c.population DESC NULLS LAST, c.name
            LIMIT $1 OFFSET $2`, term ? [lim, off, term] : [lim, off]);
        return rows.map(wireCity);
    }

    async function cityBySlug(slug) {
        const row = await db.maybe(`
            SELECT c.*,
                   (SELECT COUNT(*) FROM tours_places p WHERE p.city_id = c.id)::int AS place_count,
                   (SELECT COUNT(*) FROM tours_routes r WHERE r.city_id = c.id)::int AS route_count
            FROM tours_cities c WHERE c.slug = $1`, [String(slug || '')]);
        return wireCity(row);
    }

    async function cityById(id) {
        return wireCity(await db.maybe('SELECT * FROM tours_cities WHERE id=$1', [String(id || '')]));
    }

    /**
     * One card per attraction (12-16, UI note #1330: Delhi listed Humayun's Tomb twice in its first four, with the same
     * photo; OpenStreetMap holds it as more than one object). Two places with the same name, read without case and
     * punctuation, are one when they share a photo or lie within 500 m; the better-ranked (first) one stays.
     */
    function distinctPlaces(places) {
        const key = (p) => String(p.name_en || p.name || '').toLowerCase().normalize('NFKD').replace(/['\u2019`\u0301]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
        const near = (a, b) => {
            if (![a.lat, a.lon, b.lat, b.lon].every(Number.isFinite)) return false;
            const dy = (a.lat - b.lat) * 111320, dx = (a.lon - b.lon) * 111320 * Math.cos(a.lat * Math.PI / 180);
            return Math.hypot(dx, dy) < 500;
        };
        const kept = [];
        for (const p of places) {
            const k = key(p);
            if (k && kept.some((q) => key(q) === k && ((p.image_url && p.image_url === q.image_url) || near(p, q)))) continue;
            kept.push(p);
        }
        return kept;
    }

    async function cityPlaces(cityId, { limit = 60 } = {}) {
        const rows = await db.many(`SELECT p.*, c.slug AS city_slug, c.name AS city_name
            FROM tours_places p JOIN tours_cities c ON c.id = p.city_id
            WHERE p.city_id = $1
            -- The places a visitor can use first: a picture, a description, a name they can read; then by kind and name
            -- (by kind alone, Chongqing's list opened on an artwork with a Chinese-only name, 2026-11-02).
            ORDER BY (p.image_url IS NOT NULL AND p.image_credit IS NOT NULL AND p.image_license IS NOT NULL AND p.image_source_url IS NOT NULL) DESC,
                     p.rank_score DESC, (p.description IS NOT NULL) DESC,
                     (p.name_en IS NOT NULL OR p.name ~ '[A-Za-z]') DESC, p.kind, p.name LIMIT $2`, [String(cityId), Math.min(200, Math.max(1, int(limit, 60)))]);
        return distinctPlaces(rows.map(wirePlace));
    }

    async function cityRoutes(cityId) {
        const rows = await db.many(`SELECT r.*, c.slug AS city_slug, c.name AS city_name
            FROM tours_routes r JOIN tours_cities c ON c.id = r.city_id
            WHERE r.city_id = $1 ORDER BY r.stop_count DESC, r.id`, [String(cityId)]);
        return rows.map((r) => wireRoute(r));
    }

    async function citiesForOsm(limit = 10) {
        return await db.many(`SELECT id, slug, name, lat, lon FROM tours_cities
            WHERE osm_fetched_at IS NULL OR osm_fetched_at < now() - interval '7 days'
            ORDER BY population DESC NULLS LAST, id LIMIT $1`, [Math.min(100, Math.max(0, int(limit, 10)))]);
    }

    async function markCityOsmFetched(cityId) {
        await db.exec('UPDATE tours_cities SET osm_fetched_at = now() WHERE id = $1', [String(cityId)]);
    }

    async function markCityOsmAttempted(cityId) {
        await db.exec('UPDATE tours_cities SET osm_attempted_at = now() WHERE id = $1', [String(cityId)]);
    }

    async function cityLive(cityId) {
        const rows = await db.many(`SELECT * FROM tours_live WHERE city_id = $1 ORDER BY kind, fetched_at DESC LIMIT 12`, [String(cityId)]);
        return rows.map(wireLive);
    }

    async function placeLive(placeId) {
        const rows = await db.many('SELECT * FROM tours_live WHERE place_id = $1 ORDER BY kind, fetched_at DESC LIMIT 12', [String(placeId)]);
        return rows.map(wireLive);
    }

    async function cityStays(cityId) {
        const rows = await db.many(`SELECT * FROM tours_stays WHERE city_id = $1 ORDER BY price LIMIT 12`, [String(cityId)]);
        return rows.map(wireStay);
    }

    // ── Places and routes ───────────────────────────────────
    async function placeById(id) {
        const row = await db.maybe(`SELECT p.*, c.slug AS city_slug, c.name AS city_name
            FROM tours_places p JOIN tours_cities c ON c.id = p.city_id WHERE p.id = $1`, [String(id || '')]);
        return wirePlace(row);
    }

    async function updatePlaceGuide(id, guide) {
        await db.exec(`UPDATE tours_places SET description=$2, guide_features=$3, guide_visit=$4, guide_season=$5,
            source='wikipedia', source_url=$6, guide_why=$7, updated_at=now() WHERE id=$1`,
        [String(id), clean(guide.intro, 600), guide.features ? clean(guide.features, 400) : null,
            guide.visit ? clean(guide.visit, 400) : null, guide.season ? clean(guide.season, 400) : null, guide.url,
            guide.why ? clean(guide.why, 600) : null]);
        return placeById(id);
    }

    async function routeById(id) {
        const row = await db.maybe(`SELECT r.*, c.slug AS city_slug, c.name AS city_name
            FROM tours_routes r JOIN tours_cities c ON c.id = r.city_id WHERE r.id = $1`, [String(id || '')]);
        if (!row) return null;
        return await routeWithStops(row);
    }

    // A route with its stops, each joined to its place for the access the place reports (places/route-access.js). The
    // route page, the API and a trip's route all read it here, so they say the same.
    async function routeWithStops(row) {
        const stops = (await db.many(`SELECT s.*, p.name AS place_name, p.name_en AS place_name_en, p.wheelchair AS place_wheelchair,
                p.lat AS place_lat, p.lon AS place_lon, p.osm_type AS place_osm_type, p.osm_id AS place_osm_id, p.fetched_at AS place_fetched_at
            FROM tours_route_stops s LEFT JOIN tours_places p ON p.id = s.place_id WHERE s.route_id = $1 ORDER BY s.position`, [row.id])).map(wireStop);
        return wireRoute(row, { stops, access: routeAccess(stops) });
    }

    async function routesForPlace(placeId) {
        const rows = await db.many(`SELECT DISTINCT r.*, c.slug AS city_slug, c.name AS city_name
            FROM tours_route_stops s JOIN tours_routes r ON r.id = s.route_id JOIN tours_cities c ON c.id = r.city_id
            WHERE s.place_id = $1 ORDER BY r.city_id, r.id`, [String(placeId || '')]);
        return rows.map((r) => wireRoute(r));
    }

    async function routes({ limit = 12, cityId = null } = {}) {
        const rows = cityId
            ? await db.many(`SELECT r.*, c.slug AS city_slug, c.name AS city_name FROM tours_routes r JOIN tours_cities c ON c.id = r.city_id
                WHERE r.city_id = $1 ORDER BY r.stop_count DESC, r.id LIMIT $2`, [cityId, Math.min(100, Math.max(1, int(limit, 12)))])
            : await db.many(`SELECT r.*, c.slug AS city_slug, c.name AS city_name FROM tours_routes r JOIN tours_cities c ON c.id = r.city_id
                ORDER BY r.stop_count DESC, r.id LIMIT $1`, [Math.min(100, Math.max(1, int(limit, 12)))]);
        return rows.map((r) => wireRoute(r));
    }

    /** The same place for everyone for a whole UTC day; no model call, no personalisation. */
    async function placeOfTheDay(dateKey) {
        const row = await db.maybe(`SELECT p.*, c.slug AS city_slug, c.name AS city_name
            FROM tours_places p JOIN tours_cities c ON c.id = p.city_id
            ORDER BY (p.image_url IS NOT NULL) DESC, (p.description IS NOT NULL) DESC, md5($1 || p.id) LIMIT 1`, [String(dateKey || new Date(s.now()).toISOString().slice(0, 10))]);
        return wirePlace(row);
    }

    // ── Live and stays ──────────────────────────────────────
    async function liveNow({ limit = 24 } = {}) {
        const rows = await db.many(`SELECT * FROM tours_live WHERE kind = 'stream' ORDER BY viewer_count DESC, fetched_at DESC LIMIT $1`,
            [Math.min(100, Math.max(1, int(limit, 24)))]);
        return rows.map(wireLive);
    }

    async function recentTours({ limit = 12 } = {}) {
        const rows = await db.many(`SELECT * FROM tours_live WHERE kind IN ('vod', 'clip') ORDER BY COALESCE(ended_at, fetched_at) DESC LIMIT $1`,
            [Math.min(100, Math.max(1, int(limit, 12)))]);
        return rows.map(wireLive);
    }

    async function stays({ limit = 12, cityId = null } = {}) {
        const rows = cityId
            ? await db.many('SELECT * FROM tours_stays WHERE city_id = $1 ORDER BY price LIMIT $2', [cityId, Math.min(100, Math.max(1, int(limit, 12)))])
            : await db.many('SELECT * FROM tours_stays ORDER BY fetched_at DESC, price LIMIT $1', [Math.min(100, Math.max(1, int(limit, 12)))]);
        return rows.map(wireStay);
    }

    // ── Counts, jobs and discovery ──────────────────────────
    async function counts() {
        const row = await db.maybe(`SELECT
            (SELECT COUNT(*)::int FROM tours_cities) AS cities,
            (SELECT COUNT(*)::int FROM tours_places) AS places,
            (SELECT COUNT(*)::int FROM tours_routes) AS routes,
            (SELECT COUNT(*)::int FROM tours_live WHERE kind = 'stream') AS live,
            (SELECT COUNT(*)::int FROM tours_live WHERE kind IN ('vod', 'clip')) AS vods,
            (SELECT COUNT(*)::int FROM tours_stays) AS stays`);
        return row || { cities: 0, places: 0, routes: 0, live: 0, vods: 0, stays: 0 };
    }

    async function latestJobRuns() {
        return await db.many(`SELECT DISTINCT ON (job) job, status, counts, error, finished_at
            FROM tours_job_runs ORDER BY job, started_at DESC`);
    }

    async function recordJobStart(job) {
        const row = await db.maybe(`INSERT INTO tours_job_runs (job, started_at, status) VALUES ($1, now(), 'running') RETURNING id`,
            [String(job)]);
        return row ? Number(row.id) : null;
    }

    async function recordJobFinish(id, { status = 'ok', counts: c = {}, error = null } = {}) {
        if (id == null) return;
        await db.exec(`UPDATE tours_job_runs SET finished_at = now(), status = $2, counts = $3::jsonb, error = $4 WHERE id = $1`,
            [id, ['ok', 'partial', 'failed'].includes(status) ? status : 'partial', JSON.stringify(c || {}), error ? String(error).slice(0, 2000) : null]);
    }

    async function publicCitiesForSitemap(limit = 500) {
        return await db.many('SELECT slug, updated_at FROM tours_cities ORDER BY population DESC NULLS LAST LIMIT $1', [limit]);
    }
    async function publicRoutesForSitemap(limit = 5000) {
        return await db.many('SELECT id, updated_at FROM tours_routes ORDER BY id LIMIT $1', [limit]);
    }
    async function publicPlacesForSitemap(limit = 20000) {
        return await db.many('SELECT id, name, name_en, updated_at FROM tours_places ORDER BY id LIMIT $1', [limit]);
    }
    async function publicCitiesForLlms(limit = 200) {
        return await db.many('SELECT slug, name, country, summary FROM tours_cities ORDER BY population DESC NULLS LAST LIMIT $1', [limit]);
    }
    async function publicRoutesForFeed(limit = 50) {
        return await db.many(`SELECT r.id, r.slug, r.title, r.summary, r.distance_m, r.duration_min, r.stop_count, r.updated_at,
                                     c.slug AS city_slug, c.name AS city_name
                              FROM tours_routes r JOIN tours_cities c ON c.id = r.city_id
                              ORDER BY r.updated_at DESC, r.id DESC LIMIT $1`, [Math.min(50, Math.max(1, int(limit, 50)))]);
    }

    // The newest routes for the one feed (server/http/feed.js), by when each first appeared (a refresh rewrites
    // updated_at on every run, created_at stays). Each carries the licensed photo of its first stop that has one and
    // its city's, so the feed card can show a picture with its credit known; trips are another table and never here.
    async function newestRoutesForFeed(limit = 50) {
        return await db.many(`SELECT r.id, r.title, r.summary, r.distance_m, r.duration_min, r.stop_count, r.created_at,
                                     c.name AS city_name,
                                     c.image_url AS city_image_url, c.image_credit AS city_image_credit,
                                     c.image_license AS city_image_license, c.image_source_url AS city_image_source_url,
                                     p.image_url AS stop_image_url, p.image_credit AS stop_image_credit,
                                     p.image_license AS stop_image_license, p.image_source_url AS stop_image_source_url
                              FROM tours_routes r JOIN tours_cities c ON c.id = r.city_id
                              LEFT JOIN LATERAL (
                                  SELECT pl.image_url, pl.image_credit, pl.image_license, pl.image_source_url
                                  FROM tours_route_stops st JOIN tours_places pl ON pl.id = st.place_id
                                  WHERE st.route_id = r.id AND pl.image_url IS NOT NULL AND pl.image_credit IS NOT NULL
                                    AND pl.image_license IS NOT NULL AND pl.image_source_url IS NOT NULL
                                  ORDER BY st.position LIMIT 1) p ON true
                              ORDER BY r.created_at DESC, r.id DESC LIMIT $1`, [Math.min(100, Math.max(1, int(limit, 50)))]);
    }

    // ── Job upserts ─────────────────────────────────────────
    async function upsertCity(c) {
        const id = stableId('cty', c.wikidataId);
        const slug = c.slug || slugify(c.name);
        await db.exec(`INSERT INTO tours_cities
            (id, slug, name, country, country_code, region, lat, lon, population, wikidata_id, wikipedia_title, wikivoyage_title,
             summary, image_url, image_credit, image_license, image_license_url, source, source_url, fetched_at, updated_at, image_source_url, population_year, population_scope)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,now(),$21,$22,$23)
            ON CONFLICT (id) DO UPDATE SET
              slug = EXCLUDED.slug, name = EXCLUDED.name, country = EXCLUDED.country, country_code = EXCLUDED.country_code,
              region = EXCLUDED.region, lat = EXCLUDED.lat, lon = EXCLUDED.lon, population = EXCLUDED.population,
              wikidata_id = EXCLUDED.wikidata_id, wikipedia_title = EXCLUDED.wikipedia_title, wikivoyage_title = EXCLUDED.wikivoyage_title,
              summary = COALESCE(EXCLUDED.summary, tours_cities.summary), image_url = EXCLUDED.image_url,
              image_credit = EXCLUDED.image_credit, image_license = EXCLUDED.image_license, image_license_url = EXCLUDED.image_license_url,
              source = EXCLUDED.source, source_url = EXCLUDED.source_url, fetched_at = EXCLUDED.fetched_at,
              image_source_url = EXCLUDED.image_source_url, population_year = EXCLUDED.population_year,
              population_scope = EXCLUDED.population_scope, updated_at = now()`,
        [id, slug, clean(c.name, 120), clean(c.country, 120), c.countryCode || null, c.region ? clean(c.region, 120) : null,
            Number(c.lat), Number(c.lon), c.population == null ? null : Number(c.population), c.wikidataId,
            c.wikipediaTitle || null, c.wikivoyageTitle || null, c.summary ? clean(c.summary, 1200) : null,
            c.imageUrl || null, c.imageCredit ? clean(c.imageCredit, 250) : null, c.imageLicense ? clean(c.imageLicense, 120) : null,
            c.imageLicenseUrl || null, c.source || 'wikidata', c.sourceUrl, new Date(c.fetchedAt || s.now()).toISOString(), c.imageSourceUrl || null,
            Number.isInteger(c.populationYear) && c.populationYear > 1000 && c.populationYear < 3000 ? c.populationYear : null,
            ['city', 'municipality'].includes(c.populationScope) ? c.populationScope : null]);
        indexNow.add(`/city/${slug}`);
        indexNow.add(`/city/${slug}/free`);
        return id;
    }

    async function upsertCitySource(cityId, { wikivoyageTitle, wikitext, sourceUrl, fetchedAt }) {
        await db.exec(`INSERT INTO tours_city_sources (city_id, wikivoyage_title, wikitext, source_url, fetched_at)
            VALUES ($1,$2,$3,$4,$5) ON CONFLICT (city_id) DO UPDATE SET
              wikivoyage_title = EXCLUDED.wikivoyage_title, wikitext = EXCLUDED.wikitext,
              source_url = EXCLUDED.source_url, fetched_at = EXCLUDED.fetched_at`,
        [cityId, String(wikivoyageTitle), String(wikitext), sourceUrl, new Date(fetchedAt || s.now()).toISOString()]);
    }

    async function citySourcesMissing() {
        return await db.many(`SELECT c.id, c.slug, c.name, c.wikivoyage_title, c.source_url FROM tours_cities c
            LEFT JOIN tours_city_sources s ON s.city_id = c.id WHERE s.city_id IS NULL ORDER BY c.population DESC NULLS LAST`);
    }

    async function citySource(cityId) {
        return await db.maybe('SELECT * FROM tours_city_sources WHERE city_id = $1', [String(cityId)]);
    }

    async function upsertPlace(p) {
        const id = stableId('plc', `${p.osmType}:${p.osmId}`);
        await db.exec(`INSERT INTO tours_places
            (id, city_id, osm_type, osm_id, name, kind, lat, lon, address, website, opening_hours, wheelchair, fee,
             wikidata_id, wikipedia, image_url, image_credit, image_license, description, source, source_url, fetched_at, name_en, updated_at, image_license_url, image_source_url, gallery, rank_score, guide_why)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,now(),$24,$25,$26::jsonb,$27,$28)
            ON CONFLICT (osm_type, osm_id) DO UPDATE SET
              city_id = EXCLUDED.city_id, name = EXCLUDED.name, name_en = EXCLUDED.name_en, kind = EXCLUDED.kind, lat = EXCLUDED.lat, lon = EXCLUDED.lon,
              address = EXCLUDED.address, website = EXCLUDED.website, opening_hours = EXCLUDED.opening_hours,
              wheelchair = EXCLUDED.wheelchair, fee = EXCLUDED.fee, wikidata_id = EXCLUDED.wikidata_id, wikipedia = EXCLUDED.wikipedia,
              image_url = EXCLUDED.image_url, image_credit = EXCLUDED.image_credit, image_license = EXCLUDED.image_license,
              image_license_url = EXCLUDED.image_license_url, image_source_url = EXCLUDED.image_source_url, gallery = EXCLUDED.gallery, rank_score = EXCLUDED.rank_score,
              description = EXCLUDED.description, guide_why = COALESCE(EXCLUDED.guide_why, tours_places.guide_why), source = EXCLUDED.source, source_url = EXCLUDED.source_url,
              fetched_at = EXCLUDED.fetched_at, updated_at = now()`,
        [id, p.cityId, p.osmType, String(p.osmId), clean(p.name, 200), p.kind, Number(p.lat), Number(p.lon),
            p.address ? clean(p.address, 250) : null, p.website || null, p.openingHours ? clean(p.openingHours, 200) : null,
            p.wheelchair || null, p.fee || null, p.wikidataId || null, p.wikipedia || null, p.imageUrl || null,
            p.imageCredit ? clean(p.imageCredit, 250) : null, p.imageLicense ? clean(p.imageLicense, 120) : null,
            p.description ? clean(p.description, 800) : null, p.source || 'openstreetmap', p.sourceUrl,
            new Date(p.fetchedAt || s.now()).toISOString(), p.nameEn ? clean(p.nameEn, 200) : null,
            p.imageLicenseUrl || null, p.imageSourceUrl || null, JSON.stringify(p.gallery || []), Math.max(0, int(p.rankScore)),
            p.guideWhy ? clean(p.guideWhy, 600) : null]);
        indexNow.add(placePath({ id, name: p.name, name_en: p.nameEn }));
        return id;
    }

    async function replaceRoutesForCity(cityId, routeList) {
        const keep = [];
        for (const r of routeList) {
            const id = r.id || stableId('rte', r.key);
            keep.push(id);
            await db.exec(`INSERT INTO tours_routes
                (id, city_id, slug, title, summary, source, source_url, fetched_at, distance_m, duration_min, stop_count, generated, updated_at)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now())
                ON CONFLICT (id) DO UPDATE SET
                  city_id = EXCLUDED.city_id, slug = EXCLUDED.slug, title = EXCLUDED.title, summary = EXCLUDED.summary,
                  source = EXCLUDED.source, source_url = EXCLUDED.source_url, fetched_at = EXCLUDED.fetched_at,
                  distance_m = EXCLUDED.distance_m, duration_min = EXCLUDED.duration_min, stop_count = EXCLUDED.stop_count,
                  generated = EXCLUDED.generated, updated_at = now()`,
            [id, cityId, r.slug, clean(r.title, 160), r.summary ? clean(r.summary, 800) : null, 'wikivoyage', r.sourceUrl,
                new Date(r.fetchedAt || s.now()).toISOString(), int(r.distanceM), int(r.durationMin), r.stops.length, true]);
            // Narration a stop already has outlives the refresh that rebuilds its route: a stop that comes back with the
            // same title and place keeps it unless the run says otherwise (audio: null withdraws it; new audio replaces
            // it, and audio that may not be shared leaves none). The routes job brings no audio, so it keeps what is there.
            const had = new Map();
            for (const row of await db.many('SELECT * FROM tours_route_stops WHERE route_id = $1', [id])) {
                const kept = storedStopAudio(row);
                if (kept) had.set(stopKey(row.title, row.lat, row.lon), kept);
            }
            await db.exec('DELETE FROM tours_route_stops WHERE route_id = $1', [id]);
            for (const [i, stop] of r.stops.entries()) {
                const audio = stop.audio === undefined
                    ? had.get(stopKey(clean(stop.title, 200), stop.lat, stop.lon)) || null
                    : sharedStopAudio(stop.audio);
                await db.exec(`INSERT INTO tours_route_stops
                    (route_id, position, place_id, title, note, lat, lon, source, source_url, audio_status, audio_url,
                     audio_licence, audio_credit, audio_source_url, audio_transcript)
                    VALUES ($1,$2,$3,$4,$5,$6,$7,'wikivoyage',$8,$9,$10,$11,$12,$13,$14)`,
                [id, i + 1, stop.placeId || null, clean(stop.title, 200), stop.note ? clean(stop.note, 600) : null,
                    Number(stop.lat), Number(stop.lon), r.sourceUrl, audio ? 'ready' : 'none', audio ? audio.url : null,
                    audio ? audio.licence : null, audio ? audio.credit : null, audio ? audio.sourceUrl : null, audio ? audio.transcript : null]);
            }
        }
        if (keep.length) await db.exec('DELETE FROM tours_routes WHERE city_id = $1 AND NOT (id = ANY($2::text[]))', [cityId, keep]);
        else await db.exec('DELETE FROM tours_routes WHERE city_id = $1', [cityId]);
        return keep.length;
    }

    async function upsertLive(item) {
        const id = stableId('liv', `${item.kind}:${item.externalId}`);
        await db.exec(`INSERT INTO tours_live
            (id, kind, external_id, username, display_name, title, category, thumbnail_url, viewer_count, city_id, city_name,
             url, started_at, ended_at, fetched_at, place_id)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
            ON CONFLICT (kind, external_id) DO UPDATE SET
              username = EXCLUDED.username, display_name = EXCLUDED.display_name, title = EXCLUDED.title,
              category = EXCLUDED.category, thumbnail_url = EXCLUDED.thumbnail_url, viewer_count = EXCLUDED.viewer_count,
              city_id = EXCLUDED.city_id, city_name = EXCLUDED.city_name, place_id = EXCLUDED.place_id, url = EXCLUDED.url,
              started_at = EXCLUDED.started_at, ended_at = EXCLUDED.ended_at, fetched_at = EXCLUDED.fetched_at`,
        [id, item.kind, String(item.externalId), item.username, item.displayName ? clean(item.displayName, 80) : null,
            clean(item.title, 240), item.category ? clean(item.category, 40) : null, item.thumbnailUrl || null,
            Math.max(0, int(item.viewerCount)), item.cityId || null, item.cityName ? clean(item.cityName, 120) : null,
            item.url, item.startedAt ? new Date(item.startedAt).toISOString() : null,
            item.endedAt ? new Date(item.endedAt).toISOString() : null, new Date(item.fetchedAt || s.now()).toISOString(), item.placeId || null]);
        return id;
    }

    async function clearLiveStreams() {
        await db.exec("DELETE FROM tours_live WHERE kind = 'stream'");
    }
    async function clearLiveRecordings() {
        await db.exec("DELETE FROM tours_live WHERE kind IN ('vod', 'clip')");
    }
    async function trimLiveVods(keep = 200) {
        await db.exec(`DELETE FROM tours_live WHERE kind = 'vod' AND id NOT IN
            (SELECT id FROM tours_live WHERE kind IN ('vod', 'clip') ORDER BY COALESCE(ended_at, fetched_at) DESC LIMIT $1)`, [keep]);
    }

    async function upsertStay(st) {
        const id = stableId('sty', st.externalId);
        await db.exec(`INSERT INTO tours_stays
            (id, external_id, city_id, city_name, title, kind, price, currency, period, neighbourhood, url, fetched_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
            ON CONFLICT (external_id) DO UPDATE SET
              city_id = EXCLUDED.city_id, city_name = EXCLUDED.city_name, title = EXCLUDED.title, kind = EXCLUDED.kind,
              price = EXCLUDED.price, currency = EXCLUDED.currency, period = EXCLUDED.period,
              neighbourhood = EXCLUDED.neighbourhood, url = EXCLUDED.url, fetched_at = EXCLUDED.fetched_at`,
        [id, st.externalId, st.cityId || null, clean(st.cityName, 120), clean(st.title, 200), st.kind,
            Number(st.price), st.currency, st.period, st.neighbourhood ? clean(st.neighbourhood, 120) : null,
            st.url, new Date(st.fetchedAt || s.now()).toISOString()]);
        return id;
    }

    // ── Trips ───────────────────────────────────────────────
    function tripFields(input, base = null) {
        const v = { ...base };
        if (input.title !== undefined) v.title = clean(input.title, 120);
        if (input.city_slug !== undefined) v.city_slug = clean(input.city_slug, 90);
        if (input.starts_on !== undefined) v.starts_on = String(input.starts_on || '');
        if (input.ends_on !== undefined) v.ends_on = String(input.ends_on || '');
        if (input.notes !== undefined) v.notes = clean(input.notes, 2000);
        if (input.visibility !== undefined) v.visibility = String(input.visibility || '');
        return v;
    }

    async function validateTrip(v, { partial = false } = {}) {
        if (!partial || v.title !== undefined) {
            if (String(v.title || '').length < 3 || String(v.title || '').length > 120) return refusal(400, 'tours.trip.invalid', 'title must be 3 to 120 characters');
        }
        if (!partial || v.starts_on !== undefined) {
            if (!isIsoDay(v.starts_on)) return refusal(400, 'tours.trip.invalid', 'starts_on must be a date (YYYY-MM-DD)');
        }
        if (!partial || v.ends_on !== undefined) {
            if (!isIsoDay(v.ends_on)) return refusal(400, 'tours.trip.invalid', 'ends_on must be a date (YYYY-MM-DD)');
        }
        if (isIsoDay(v.starts_on) && isIsoDay(v.ends_on)) {
            const days = (Date.parse(`${v.ends_on}T00:00:00Z`) - Date.parse(`${v.starts_on}T00:00:00Z`)) / 86_400_000;
            if (days < 0) return refusal(400, 'tours.trip.invalid', 'ends_on must not be before starts_on');
            if (days > 60) return refusal(400, 'tours.trip.invalid', 'a trip may be at most 60 days');
        }
        if (v.notes != null && String(v.notes).length > 2000) return refusal(400, 'tours.trip.invalid', 'notes are at most 2000 characters');
        if (v.visibility !== undefined && v.visibility !== null && !VISIBILITIES.includes(v.visibility)) return refusal(400, 'tours.trip.invalid', 'visibility must be private or shared');
        return { ok: true };
    }

    async function createTrip({ subject, title, citySlug, startsOn, endsOn, notes = '', visibility }) {
        if (!SUBJECT_RE.test(String(subject || ''))) return refusal(403, 'tours.person_required', 'a person is required');
        // Not given (undefined, null or '') means "my default"; given, it is checked like every other field.
        const asked = visibility === undefined || visibility === null || visibility === '' ? undefined : visibility;
        const v = tripFields({ title, city_slug: citySlug, starts_on: startsOn, ends_on: endsOn, notes, visibility: asked });
        const check = await validateTrip(v);
        if (!check.ok) return check;
        const city = await cityBySlug(v.city_slug);
        if (!city) return refusal(400, 'tours.trip.invalid', 'city_slug must name a city Tours knows');
        const id = `trp_${ids.ulid(s.now())}`;
        const slug = `trip-${crypto.randomBytes(12).toString('hex')}`;
        let row = await db.maybe(`INSERT INTO tours_trips (id, slug, owner_subject, title, city_id, starts_on, ends_on, notes, visibility)
            VALUES ($1,$2,$3,$4,$5,$6::date,$7::date,$8,$9) RETURNING *`,
        [id, slug, subject, v.title, city.id, v.starts_on, v.ends_on, v.notes || null, v.visibility || 'private']);
        // Sharing (design 2026-11-06): the trip is its owner's. The old API word, when given, picks its audience
        // ('shared' is Anyone with the link, 'private' is Only me); otherwise the person's default does. A trip that
        // does not register is still the owner's: every read falls back to its old column.
        if (sharing) {
            try {
                const audience = v.visibility !== undefined
                    ? (v.visibility === 'shared' ? 'link' : 'private')
                    : await sharing.defaultOf(subject).catch(() => 'private');
                await sharing.register({ subject }, slug, audience);
                const registered = await sharing.audienceOf(slug).catch(() => audience);
                // The column and the reply say what the share row says, read again after registering.
                row = await db.maybe('UPDATE tours_trips SET visibility = $2 WHERE id = $1 RETURNING *',
                    [id, VISIBILITY[registered] || 'private']) || row;
            } catch (err) {
                console.warn(`[Tours] trip ${slug}: not registered with the sharing system: ${String((err && err.message) || err).slice(0, 200)}`);
            }
        }
        return { ok: true, trip: wireTrip(row), city };
    }

    // Each trip carries its audience from the share row (Everyone, Anyone with the link, Specific people, Only me), the
    // same one its page names; a trip that predates the share row falls back to its old column.
    async function tripsForSubject(subject) {
        const rows = await db.many(`SELECT t.*, c.slug AS city_slug, c.name AS city_name, s.audience AS share_audience
            FROM tours_trips t LEFT JOIN tours_cities c ON c.id = t.city_id
            LEFT JOIN shares s ON s.service = 'tours' AND s.kind = 'trip' AND s.resource_id = t.slug
            WHERE t.owner_subject = $1 ORDER BY t.starts_on DESC LIMIT 100`, [String(subject || '')]);
        return rows.map((r) => ({ ...wireTrip(r), city_slug: r.city_slug || null, city_name: r.city_name || null,
            audience: VISIBILITY[r.share_audience] ? r.share_audience : (r.visibility === 'shared' ? 'link' : 'private') }));
    }

    async function tripBySlug(slug, { subject = null, viewer = null } = {}) {
        const row = await db.maybe(`SELECT t.*, c.slug AS city_slug, c.name AS city_name, c.lat AS city_lat, c.lon AS city_lon
            FROM tours_trips t LEFT JOIN tours_cities c ON c.id = t.city_id WHERE t.slug = $1`, [String(slug || '')]);
        if (!row) return null;
        const mine = Boolean(subject && row.owner_subject === subject);
        const access = await shareAccess(viewer || (subject ? { subject } : null), row);
        if (!mine && !access.view) return null;
        const [places, route, staysRows] = await Promise.all([
            db.many(`SELECT p.*, c.slug AS city_slug, c.name AS city_name, tp.position, tp.note AS trip_note
                FROM tours_trip_places tp JOIN tours_places p ON p.id = tp.place_id JOIN tours_cities c ON c.id = p.city_id
                WHERE tp.trip_id = $1 ORDER BY tp.position`, [row.id]),
            db.maybe(`SELECT r.*, tr.added_at FROM tours_trip_routes tr JOIN tours_routes r ON r.id = tr.route_id WHERE tr.trip_id = $1`, [row.id]),
            db.many(`SELECT s.*, ts.added_at FROM tours_trip_stays ts JOIN tours_stays s ON s.id = ts.stay_id WHERE ts.trip_id = $1 ORDER BY ts.added_at`, [row.id]),
        ]);
        let routeOut = null;
        if (route) {
            routeOut = await routeWithStops(route);
        }
        return {
            trip: { ...wireTrip(row), city_slug: row.city_slug || null, city_name: row.city_name || null,
                city_lat: num(row.city_lat), city_lon: num(row.city_lon) },
            mine: Boolean(mine),
            canEdit: Boolean(mine || access.edit),
            audience: access.audience || (row.visibility === 'shared' ? 'link' : 'private'),
            places: places.map((p) => ({ ...wirePlace(p), position: Number(p.position), trip_note: p.trip_note || null })),
            route: routeOut,
            stays: staysRows.map(wireStay),
        };
    }

    /**
     * An edit says which revision it started from (the edit form and the API's `revision`); one that started from an
     * older revision changes nothing and answers 409, so a co-editor's newer save is never silently undone. Without a
     * revision (an older app) the fields it sends are merged onto the newest row, and only those fields change.
     */
    async function updateTrip({ subject, slug, input, viewer = null }) {
        const given = input && typeof input === 'object' ? input.revision : undefined;
        const expected = given === undefined || given === null || given === '' ? null : Number(given);
        if (expected !== null && (!Number.isSafeInteger(expected) || expected < 1)) return refusal(400, 'tours.trip.invalid', 'revision must be a whole number from 1');
        for (let attempt = 0; attempt < 3; attempt++) {
            const out = await updateTripOnce({ subject, slug, input, viewer, expected });
            if (!out.stale) return out;
            if (expected !== null) break;
        }
        return refusal(409, 'tours.trip.changed', 'this trip was changed after you opened it; nothing was saved, open it again');
    }

    async function updateTripOnce({ subject, slug, input, viewer, expected }) {
        const row = await db.maybe('SELECT * FROM tours_trips WHERE slug = $1', [String(slug || '')]);
        if (!row) return refusal(404, 'tours.trip_not_found', 'no such trip');
        const mine = row.owner_subject === subject;
        const access = await shareAccess(viewer || (subject ? { subject } : null), row);
        if (!mine && !access.edit) {
            return refusal(403, 'tours.trip_owner', 'only the people this trip is shared with, with Can edit, can change it');
        }
        const body = { ...(input || {}) };
        delete body.revision;
        // Who can open it is the Share sheet's (the owner's), never an editor's; the old API field still maps onto it.
        if (body.visibility !== undefined && !mine) delete body.visibility;
        const base = {
            title: row.title, city_slug: null, starts_on: day(row.starts_on), ends_on: day(row.ends_on),
            notes: row.notes || '', visibility: row.visibility,
        };
        const merged = tripFields(body, base);
        if (body.city_slug !== undefined) {
            const city = await cityBySlug(merged.city_slug);
            if (!city) return refusal(400, 'tours.trip.invalid', 'city_slug must name a city Tours knows');
            merged.city_id = city.id;
        } else merged.city_id = row.city_id;
        const check = await validateTrip(merged);
        if (!check.ok) return check;
        const revision = Number(row.revision) || 1;
        if (expected !== null && expected !== revision) return { stale: true };
        const asked = body.visibility !== undefined && mine && sharing;
        if (asked && access.failed) return refusal(503, 'tours.sharing_unavailable', 'who can open this trip could not be checked; nothing was changed');
        const STALE = Symbol('stale');
        const REFUSED = Symbol('refused');
        let refused = null;
        try {
            // One transaction: an edit that lost the race to a newer one moves neither the fields nor the audience.
            return await db.tx(async () => {
                // The fields first, only on the revision this edit started from. A Share-sheet or "Apply to all"
                // change advances the revision too (sharing.js onAudienceChange), so an edit opened before one
                // changes nothing here instead of undoing it; this row lock also holds off a concurrent change.
                // The column is written from the share row as it is at this write, so it says what the trip really is.
                const column = sharing
                    ? `COALESCE((SELECT CASE WHEN s.audience = ANY($9::text[]) THEN 'shared' ELSE 'private' END FROM shares s
                        WHERE s.service = 'tours' AND s.kind = 'trip' AND s.resource_id = tours_trips.slug), $7)`
                    : '$7';
                let updated = await db.maybe(`UPDATE tours_trips SET title=$2, city_id=$3, starts_on=$4::date, ends_on=$5::date,
                    notes=$6, visibility=${column}, revision=revision+1, updated_at=now() WHERE id=$1 AND revision=$8 RETURNING *`,
                [row.id, merged.title, merged.city_id, merged.starts_on, merged.ends_on, merged.notes || null, merged.visibility,
                    revision, ...(sharing ? [SHARED_AUDIENCES] : [])]);
                if (!updated) throw STALE;
                // Then the old field, checked against the share row, never the column: Specific people and a trip moved
                // by "Apply to all" can both carry a column that already reads 'private'. 'private' means Only me;
                // 'shared' keeps Everyone or Anyone with the link and turns anything else into Anyone with the link.
                // A refusal here throws, so the fields written above roll back with it.
                if (asked) {
                    const want = merged.visibility === 'shared' ? 'link' : 'private';
                    const already = want === 'private' ? access.audience === 'private' : SHARED_AUDIENCES.includes(access.audience);
                    try {
                        if (!access.registered) await sharing.register({ subject }, row.slug, want);
                        else if (!already) await sharing.setAudience({ subject }, row.slug, want);
                    } catch (err) {
                        refused = refusal(400, 'tours.trip.invalid', String((err && err.message) || 'that audience was not saved'));
                        throw REFUSED;
                    }
                    updated = await db.maybe('SELECT * FROM tours_trips WHERE id = $1', [row.id]) || updated;
                }
                return { ok: true, trip: wireTrip(updated) };
            });
        } catch (err) {
            if (err === STALE) return { stale: true };
            if (err === REFUSED) return refused;
            throw err;
        }
    }

    async function deleteTrip({ subject, slug }) {
        const row = await db.maybe('SELECT * FROM tours_trips WHERE slug = $1', [String(slug || '')]);
        if (!row) return refusal(404, 'tours.trip_not_found', 'no such trip');
        if (row.owner_subject !== subject) return refusal(403, 'tours.trip_owner', 'only the person who made this trip can change it');
        await db.exec('DELETE FROM tours_trips WHERE id = $1', [row.id]);
        return { ok: true };
    }

    async function editableTrip(viewer, slug) {
        const subject = viewer && viewer.subject ? viewer.subject : null;
        const row = await db.maybe('SELECT * FROM tours_trips WHERE slug = $1', [String(slug || '')]);
        if (!row) return { error: refusal(404, 'tours.trip_not_found', 'no such trip') };
        if (subject && row.owner_subject === subject) return { row };
        const access = await shareAccess(viewer, row);
        if (!access.edit) return { error: refusal(403, 'tours.trip_owner', 'only the person who made this trip, or somebody it is shared with with Can edit, can change it') };
        return { row };
    }

    async function addTripPlace({ viewer, subject = null, slug, placeId, note = null }) {
        const own = await editableTrip(viewer || (subject ? { subject } : null), slug);
        if (own.error) return own.error;
        const place = await placeById(placeId);
        if (!place) return refusal(404, 'tours.place_not_found', 'no such place');
        const next = await db.value('SELECT COALESCE(MAX(position), 0) + 1 FROM tours_trip_places WHERE trip_id = $1', [own.row.id]);
        await db.exec(`INSERT INTO tours_trip_places (trip_id, place_id, position, note) VALUES ($1,$2,$3,$4)
            ON CONFLICT (trip_id, place_id) DO UPDATE SET note = EXCLUDED.note`, [own.row.id, place.id, Number(next), note ? clean(note, 500) : null]);
        await db.exec('UPDATE tours_trips SET revision = revision + 1, updated_at = now() WHERE id = $1', [own.row.id]);
        return { ok: true, place };
    }

    async function removeTripPlace({ viewer, subject = null, slug, placeId }) {
        const own = await editableTrip(viewer || (subject ? { subject } : null), slug);
        if (own.error) return own.error;
        await db.exec('DELETE FROM tours_trip_places WHERE trip_id = $1 AND place_id = $2', [own.row.id, String(placeId || '')]);
        await db.exec('UPDATE tours_trips SET revision = revision + 1, updated_at = now() WHERE id = $1', [own.row.id]);
        return { ok: true };
    }

    async function setTripRoute({ viewer, subject = null, slug, routeId }) {
        const own = await editableTrip(viewer || (subject ? { subject } : null), slug);
        if (own.error) return own.error;
        if (!routeId) {
            await db.exec('DELETE FROM tours_trip_routes WHERE trip_id = $1', [own.row.id]);
        } else {
            const route = await routeById(routeId);
            if (!route) return refusal(404, 'tours.route_not_found', 'no such route');
            if (own.row.city_id && route.city_id !== own.row.city_id) return refusal(400, 'tours.trip.invalid', 'the route must be in the trip\'s city');
            await db.exec(`INSERT INTO tours_trip_routes (trip_id, route_id) VALUES ($1,$2)
                ON CONFLICT (trip_id) DO UPDATE SET route_id = EXCLUDED.route_id, added_at = now()`, [own.row.id, route.id]);
        }
        await db.exec('UPDATE tours_trips SET revision = revision + 1, updated_at = now() WHERE id = $1', [own.row.id]);
        return { ok: true };
    }

    async function addTripStay({ viewer, subject = null, slug, stayId }) {
        const own = await editableTrip(viewer || (subject ? { subject } : null), slug);
        if (own.error) return own.error;
        const stay = await db.maybe('SELECT * FROM tours_stays WHERE id = $1', [String(stayId || '')]);
        if (!stay) return refusal(404, 'tours.stay_not_found', 'no such stay');
        if (own.row.city_id && stay.city_id && stay.city_id !== own.row.city_id) return refusal(400, 'tours.trip.invalid', 'the stay must be in the trip\'s city');
        await db.exec('INSERT INTO tours_trip_stays (trip_id, stay_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [own.row.id, stay.id]);
        await db.exec('UPDATE tours_trips SET revision = revision + 1, updated_at = now() WHERE id = $1', [own.row.id]);
        return { ok: true, stay: wireStay(stay) };
    }

    async function removeTripStay({ viewer, subject = null, slug, stayId }) {
        const own = await editableTrip(viewer || (subject ? { subject } : null), slug);
        if (own.error) return own.error;
        await db.exec('DELETE FROM tours_trip_stays WHERE trip_id = $1 AND stay_id = $2', [own.row.id, String(stayId || '')]);
        await db.exec('UPDATE tours_trips SET revision = revision + 1, updated_at = now() WHERE id = $1', [own.row.id]);
        return { ok: true };
    }

    // ── Trip diary (plan 227) ───────────────────────────────
    // An entry is its author's own until they share it; a shared entry is seen only by people who can already open
    // the trip (the caller has checked that). Nothing here changes a trip's audience. Each author's entries are
    // separate rows: one author's entry never blocks, merges with or reveals another's. Every share change bumps
    // `version`, so a share decided against an older state (Media asked, then an unshare landed) never lands.
    const wireDiary = (row, subject) => ({
        id: row.id, place_id: row.place_id, kind: row.media_kind, media_id: row.media_id,
        caption: row.caption || null, shared: Boolean(row.shared), mine: row.author_subject === subject,
        added_at: iso(row.added_at),
    });
    const notFound = () => refusal(404, 'tours.diary_not_found', 'no such entry');

    /**
     * The entries a viewer may see on a trip they can open: all of their own, and the others' shared ones. Each row
     * keeps author_subject for the caller's Media check; the wire form (wireDiary) never carries it.
     */
    async function tripDiary(tripId, subject = null) {
        return db.many(`SELECT * FROM tours_trip_media WHERE trip_id = $1 AND (shared OR author_subject = $2)
            ORDER BY added_at, id`, [String(tripId || ''), subject && SUBJECT_RE.test(subject) ? subject : '']);
    }

    /**
     * Whether `viewer` may put an item on this stop, decided before anyone asks Media about it: a trip they can edit,
     * a stop on it, room for more, and not this author's same item already there.
     */
    async function diaryTarget({ viewer, slug, placeId, kind = null, mediaId = null }) {
        const subject = viewer && viewer.subject;
        if (!SUBJECT_RE.test(String(subject || ''))) return refusal(403, 'tours.person_required', 'a person is required');
        const own = await editableTrip(viewer, slug);
        if (own.error) return own.error;
        const stop = await db.maybe('SELECT 1 FROM tours_trip_places WHERE trip_id = $1 AND place_id = $2', [own.row.id, String(placeId || '')]);
        if (!stop) return refusal(400, 'tours.invalid', 'place_id: save the place to this trip first');
        const count = await db.value('SELECT COUNT(*)::int FROM tours_trip_media WHERE trip_id = $1 AND author_subject = $2', [own.row.id, subject]);
        if (Number(count) >= 200) return refusal(400, 'tours.invalid', 'a trip holds at most 200 of your photos and clips');
        if (kind && mediaId) {
            const dup = await db.maybe(`SELECT 1 FROM tours_trip_media WHERE trip_id = $1 AND place_id = $2 AND author_subject = $3
                AND media_kind = $4 AND media_id = $5`, [own.row.id, String(placeId), subject, kind, mediaId]);
            if (dup) return refusal(409, 'tours.diary_exists', 'you already put that photo or clip on this stop');
        }
        return { ok: true, trip: own.row };
    }

    /** Put a Media item the caller checked on a stop of a trip they can edit. Private unless `shared` is true. */
    async function addTripMedia({ viewer, slug, placeId, kind, mediaId, caption = null, shared = false }) {
        const subject = viewer && viewer.subject;
        const target = await diaryTarget({ viewer, slug, placeId });
        if (!target.ok) return target;
        let row;
        try {
            row = await db.maybe(`INSERT INTO tours_trip_media (id, trip_id, place_id, author_subject, media_kind, media_id, caption, shared)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (trip_id, place_id, author_subject, media_kind, media_id) DO NOTHING RETURNING *`,
            [`tdm_${ids.ulid(s.now())}`, target.trip.id, String(placeId), subject, kind, mediaId, caption ? clean(caption, 300) : null, shared === true]);
        } catch (err) {
            // The stop was taken off while Media was asked.
            if (err && err.code === '23503') return refusal(400, 'tours.invalid', 'place_id: save the place to this trip first');
            throw err;
        }
        if (!row) return refusal(409, 'tours.diary_exists', 'you already put that photo or clip on this stop');
        return { ok: true, entry: wireDiary(row, subject) };
    }

    /**
     * An entry the viewer may know of: their own on this trip, or another's shared one on a trip they can open. Anything
     * else is null. An author keeps their own entry after losing the trip (taken off its people, the trip made
     * private), so they can still make it private or take it off; can_view and can_edit say what they may do on it.
     */
    async function diaryEntry(viewer, slug, id) {
        const subject = viewer && viewer.subject ? viewer.subject : '';
        const trip = await db.maybe('SELECT * FROM tours_trips WHERE slug = $1', [String(slug || '')]);
        if (!trip) return null;
        const owner = Boolean(subject) && trip.owner_subject === subject;
        const access = owner ? { view: true, edit: true } : await shareAccess(viewer, trip);
        const row = await db.maybe('SELECT * FROM tours_trip_media WHERE trip_id = $1 AND id = $2 AND (author_subject = $3 OR ($4 AND shared))',
            [trip.id, String(id || ''), subject, Boolean(access.view)]);
        return row ? { ...row, owner_subject: trip.owner_subject, can_view: Boolean(access.view), can_edit: Boolean(access.view && access.edit) } : null;
    }

    /** Sharing puts the entry in front of the trip's people, so it takes what adding takes: a trip the author can edit. */
    const shareRefusal = (row) => (!row.can_view ? notFound()
        : !row.can_edit ? refusal(403, 'tours.trip_owner', 'only the person who made this trip, or somebody it is shared with with Can edit, can share on it')
            : null);

    /**
     * Only the author shares or unshares an entry; another person's private entry is a 404, as if it did not exist.
     * An unshare always lands. A share lands only on the `version` the caller read before asking Media: if the entry
     * changed meanwhile (an unshare, a withdrawal) it is a 409 and nothing is shared; if it is gone, a 404.
     */
    async function shareTripMedia({ viewer, slug, id, shared, version = null }) {
        const subject = viewer && viewer.subject;
        const row = await diaryEntry(viewer, slug, id);
        if (!row) return notFound();
        if (row.author_subject !== subject) return refusal(403, 'tours.diary_author', 'only the person who added it can share it');
        if (shared === true && shareRefusal(row)) return shareRefusal(row);
        const out = shared === true
            ? await db.maybe('UPDATE tours_trip_media SET shared = true, version = version + 1 WHERE id = $1 AND author_subject = $2 AND version = $3 RETURNING *',
                [row.id, subject, Number.isInteger(version) ? version : Number(row.version)])
            : await db.maybe('UPDATE tours_trip_media SET shared = false, version = version + 1 WHERE id = $1 AND author_subject = $2 RETURNING *', [row.id, subject]);
        if (out) return { ok: true, entry: wireDiary(out, subject) };
        const still = await db.maybe('SELECT * FROM tours_trip_media WHERE id = $1 AND author_subject = $2', [row.id, subject]);
        if (!still) return notFound();
        // A second Share sent beside the first (a double click, a retry) finds the entry already shared by a share that
        // Media allowed: that is the answer it asked for, not "nothing was shared".
        if (still.shared) return { ok: true, entry: wireDiary(still, subject) };
        return refusal(409, 'tours.diary_changed', 'the entry changed while OpenVibe.Media was asked; nothing was shared');
    }

    /**
     * Media said these items may no longer be shown to others: their entries stop being shared. The rows stay (they are
     * their authors' own, private now); only the author or the trip's owner takes one off. Each entry comes with the
     * `version` that was read before Media was asked: an answer about an older state (the author has since unshared
     * and shared again, with Media's newer yes) never undoes the newer share.
     */
    async function withdrawTripMedia(entries) {
        const list = [...new Map((entries || []).filter((e) => e && e.id && Number.isInteger(Number(e.version)))
            .map((e) => [String(e.id), Number(e.version)])).entries()];
        if (!list.length) return 0;
        return db.exec(`UPDATE tours_trip_media m SET shared = false, version = m.version + 1
            FROM (SELECT unnest($1::text[]) AS id, unnest($2::int[]) AS version) w
            WHERE m.id = w.id AND m.version = w.version AND m.shared`, [list.map((e) => e[0]), list.map((e) => e[1])]);
    }

    /** Its author, or the trip's owner, takes an entry off the trip: it is gone for everyone at once. */
    async function removeTripMedia({ viewer, slug, id }) {
        const subject = viewer && viewer.subject;
        const row = await diaryEntry(viewer, slug, id);
        if (!row) return notFound();
        if (row.author_subject !== subject && row.owner_subject !== subject) {
            return refusal(403, 'tours.diary_author', 'only the person who added it, or the trip\'s owner, can take it off');
        }
        // Two clicks can both read the entry before either deletes it: only the one whose DELETE took the row says so.
        if (!(await db.maybe('DELETE FROM tours_trip_media WHERE id = $1 RETURNING id', [row.id]))) return notFound();
        return { ok: true };
    }

    /** Places with a Wikidata item and no photo, not tried in the last week: the best ranked first. */
    async function placesWithoutPhoto({ limit = 60 } = {}) {
        // The newest cities first (a city someone just looked up), then the best ranked places.
        return db.many(`SELECT p.id, p.wikidata_id, p.name FROM tours_places p JOIN tours_cities c ON c.id = p.city_id
            WHERE p.image_url IS NULL AND p.wikidata_id IS NOT NULL
              AND (p.photo_tried_at IS NULL OR p.photo_tried_at < now() - interval '7 days')
            ORDER BY c.created_at DESC, p.rank_score DESC NULLS LAST, p.id LIMIT $1`, [Math.max(1, Math.min(200, Number(limit) || 60))]);
    }
    /** A photo found for a stored place (credited), or only the time it was looked for. */
    async function setPlacePhoto(id, p) {
        if (!p || !p.imageUrl) { await db.exec('UPDATE tours_places SET photo_tried_at = now() WHERE id = $1', [id]); return false; }
        await db.exec(`UPDATE tours_places SET image_url = $2, image_credit = $3, image_license = $4, image_license_url = $5,
            image_source_url = $6, gallery = $7::jsonb, photo_tried_at = now(), updated_at = now() WHERE id = $1`,
        [id, p.imageUrl, p.imageCredit ? clean(p.imageCredit, 250) : null, p.imageLicense ? clean(p.imageLicense, 120) : null,
            p.imageLicenseUrl || null, p.imageSourceUrl || null, JSON.stringify(Array.isArray(p.gallery) ? p.gallery : [])]);
        return true;
    }

    return {
        placesWithoutPhoto, setPlacePhoto,
        counts, listCities, cityBySlug, cityById, cityPlaces, cityRoutes, cityLive, placeLive, cityStays, citiesForOsm, markCityOsmFetched, markCityOsmAttempted,
        placeById, updatePlaceGuide, routeById, routes, routesForPlace, placeOfTheDay, liveNow, recentTours, stays,
        latestJobRuns, recordJobStart, recordJobFinish,
        publicCitiesForSitemap, publicRoutesForSitemap, publicPlacesForSitemap, publicCitiesForLlms, publicRoutesForFeed, newestRoutesForFeed,
        upsertCity, upsertCitySource, citySourcesMissing, citySource, upsertPlace, replaceRoutesForCity,
        upsertLive, clearLiveStreams, clearLiveRecordings, trimLiveVods, upsertStay,
        createTrip, tripsForSubject, tripBySlug, updateTrip, deleteTrip,
        addTripPlace, removeTripPlace, setTripRoute, addTripStay, removeTripStay,
        tripDiary, wireDiary, diaryTarget, diaryEntry, shareRefusal, addTripMedia, shareTripMedia, withdrawTripMedia, removeTripMedia,
    };
}

module.exports = { createStore, stableId, slugify, placePath, wireCity, wirePlace, wireRoute, wireStop, wireLive, wireStay, wireTrip, SLUG_RE, SUBJECT_RE, VISIBILITIES, LIVE_KINDS };
