'use strict';
/**
 * GET /api/v1/feed/public — Tours' newest public self-guided routes for the one feed (openvibe-shared/feed-source),
 * the same public list server/http/discovery.js publishes as RSS/Atom (store.publicRoutesForFeed). Trips are
 * private/shared and never appear; only the public routes source pages do.
 */
const { createFeedSource, FEED_PATH } = require('openvibe-shared/feed-source');

const iso = (v) => (v instanceof Date ? v.toISOString() : v);

function routeItem(r, origin) {
    const title = `${r.title}${r.city_name ? ` — ${r.city_name}` : ''}`;
    const bits = [r.city_name ? `A self-guided walk in ${r.city_name}.` : 'A self-guided walk.', r.stop_count ? `${r.stop_count} stops` : null,
        r.distance_m ? `${(Number(r.distance_m) / 1000).toFixed(1)} km` : null, r.duration_min ? `${Math.round(Number(r.duration_min))} min` : null].filter(Boolean).join(' · ');
    const stops = Number(r.stop_count);
    return {
        id: `route-${r.id}`,
        type: 'route',
        kind: 'post',
        title: String(title).slice(0, 300),
        text: String(r.summary || bits).replace(/\s+/g, ' ').trim(),
        url: `${origin}/routes/${encodeURIComponent(r.id)}`,
        at: iso(r.updated_at),
        ...(r.stop_count != null && Number.isFinite(stops) ? { counts: { stops } } : {}),
    };
}

function createFeed(ctx) {
    const origin = String(ctx.config.baseUrl || '').replace(/\/+$/, '');
    return createFeedSource({
        site: 'tours',
        siteName: 'Tours',
        origin,
        log: ctx.log,
        list: async ({ limit }) => (await ctx.store.publicRoutesForFeed(limit)).map((r) => routeItem(r, origin)),
    });
}

module.exports = { createFeed, FEED_PATH, routeItem };
