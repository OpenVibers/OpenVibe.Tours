'use strict';
/**
 * Step-free access on a self-guided route (plan 229). The burden of proof is on the route: a stop's OpenStreetMap
 * wheelchair tag is a mapper's report about that one place, not about the paths between stops, so a route is never
 * called step-free from its stops alone. Tours has no sourced data for the paths (steps, kerbs, slopes), toilets or
 * rest stops yet, and says so instead of leaving them out.
 *
 * A stop takes a place's tag only when the place is that stop: the routes job links a stop to a place of the same name,
 * or else to any place within 250 m (server/jobs/routes.js), and a neighbour's ramp says nothing about this stop. A
 * place that is gone, untagged, or not from OpenStreetMap leaves the stop "not known", never step-free.
 */

const TAGS = { yes: 'step_free', limited: 'partly', no: 'not_step_free' };

function sameName(a, b) {
    const x = String(a || '').trim().toLowerCase();
    return x !== '' && x === String(b || '').trim().toLowerCase();
}

/** One stop's access from the row joined to its place (store.js routeStops): place_name, place_wheelchair, … */
function stopAccess(row) {
    const own = row && row.place_id && (sameName(row.place_name, row.title) || sameName(row.place_name_en, row.title));
    const osm = own && ['node', 'way', 'relation'].includes(row.place_osm_type) && row.place_osm_id;
    const status = osm ? TAGS[row.place_wheelchair] : null;
    if (!status) return { status: 'unknown', basis: null, source: null, source_url: null, fetched_at: null };
    return {
        status, basis: 'reported', source: 'OpenStreetMap',
        source_url: `https://www.openstreetmap.org/${row.place_osm_type}/${encodeURIComponent(row.place_osm_id)}`,
        fetched_at: row.place_fetched_at ? new Date(row.place_fetched_at).toISOString() : null,
    };
}

/** The route's access from its wired stops: what is reported, what is not known, and the paths, never assumed. */
function routeAccess(stops = []) {
    const count = (status) => stops.filter((s) => s.access && s.access.status === status).length;
    const blocked = stops.filter((s) => s.access && s.access.status === 'not_step_free').map((s) => s.position);
    return {
        // No source checks the paths yet, so no route is shown to be step-free; a stop reported without access makes it not.
        verdict: blocked.length ? 'not_step_free' : 'not_shown',
        not_step_free_stops: blocked,
        stops: { step_free: count('step_free'), partly: count('partly'), not_step_free: blocked.length, unknown: stops.length - count('step_free') - count('partly') - blocked.length },
        paths: { count: Math.max(0, stops.length - 1), status: 'unknown' },
        toilets: 'unknown',
        rest_stops: 'unknown',
    };
}

module.exports = { stopAccess, routeAccess };
