'use strict';
/**
 * GET /api/v1/feed/public — Tours' newest self-guided routes for the one feed (openvibe-shared/feed-source; plan feed
 * coverage v2). Network's server/feed/site-feeds.js reads this list on every open site; Tours is the manifest site
 * `tours`, so it joins the feed with no change there.
 *
 * Only public pages leave: a route is open data anyone can read at /routes/<id>. Trips (private or shared) live in
 * another table and are never read here. Each item links to the route page, carries a licensed photo (its first stop's,
 * else its city's; never one without credit, licence and source) and the route's view ref, newest first by when the
 * route first appeared. Paging is the shared helper's: ?limit=1..100, 50 by default. A list shorter than the limit is
 * every route Tours has, so it says complete; a list cut at the limit does not.
 */
const { createFeedSource, FEED_PATH } = require('openvibe-shared/feed-source');
const views = require('../views');

const iso = (v) => (v instanceof Date ? v.toISOString() : v);
const photoOf = (r, pre) => views.licensedPhoto({
    image_url: r[`${pre}_image_url`], image_credit: r[`${pre}_image_credit`],
    image_license: r[`${pre}_image_license`], image_source_url: r[`${pre}_image_source_url`],
}) || null;

function routeItem(r, origin) {
    const stops = Number(r.stop_count) || 0;
    const bits = [r.city_name ? `A self-guided walk in ${r.city_name}.` : 'A self-guided walk.', stops ? `${stops} stops` : null,
        r.distance_m ? `${(Number(r.distance_m) / 1000).toFixed(1)} km` : null, r.duration_min ? `${Math.round(Number(r.duration_min))} min` : null].filter(Boolean).join(' · ');
    const picture = photoOf(r, 'stop') || photoOf(r, 'city');
    const ref = views.viewRef(r.id);
    return {
        id: r.id,
        type: 'route',
        kind: 'update',
        visibility: 'public',
        title: `${r.title}${r.city_name ? ` — ${r.city_name}` : ''}`,
        text: r.summary || bits,
        url: `${origin}/routes/${encodeURIComponent(r.id)}`,
        at: iso(r.created_at),
        ...(picture ? { picture } : {}),
        ...(ref ? { view_ref: ref } : {}),
        counts: { stops },
    };
}

function createFeed({ config, store, log }) {
    const origin = String(config.baseUrl || '').replace(/\/+$/, '');
    return createFeedSource({
        site: 'tours',
        siteName: 'Tours',
        origin,
        log,
        list: async ({ limit }) => {
            const rows = await store.newestRoutesForFeed(limit);
            return { items: rows.map((r) => routeItem(r, origin)), complete: rows.length < limit };
        },
    });
}

module.exports = { createFeed, routeItem, FEED_PATH };
