'use strict';

/**
 * Crawl artifacts for openvibe.tours: robots.txt, sitemap.xml, llms.txt and llms-full.txt. Public cities, places and
 * routes are for search engines and language models; sign-in, the API, a trip (Always private in search, whatever its audience) and the internal
 * routes are not.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const seo = require('openvibe-shared/seo');
const { robotsGreeting } = require('openvibe-shared/agent-hospitality');
const cache = require('openvibe-shared/cache-policy');
const { asyncRouter } = require('./router');
const { placePath } = require('../store');
const { keyRoute: indexNowKeyRoute } = require('openvibe-shared/indexnow');

const SITE_NAME = 'OpenVibe.Tours';
const { DEFAULT_DESCRIPTION } = require('../render/layout');
const DESCRIPTION = DEFAULT_DESCRIPTION;
const DISALLOW = ['/auth/', '/api/', '/internal', '/metrics', '/trips'];

const dayOf = (ts) => { const m = String(ts == null ? '' : ts).match(/^(\d{4}-\d{2}-\d{2})/); return m ? m[1] : null; };
function siteUpdated() {
    try { return dayOf(JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'STATUS.json'), 'utf8')).updated); } catch { return null; }
}

function homeJsonLd(config) {
    const site = String(config.baseUrl).replace(/\/+$/, '');
    return [
        seo.jsonLd.website({ name: SITE_NAME, url: site, description: DESCRIPTION, searchUrl: `${site}/cities?q={q}` }),
        seo.jsonLd.softwareApp({ name: SITE_NAME, url: site, description: DESCRIPTION, category: 'TravelApplication', keywords: 'openvibe tours, travel, places, self-guided routes, live tours, stays, flights, openstreetmap, wikivoyage, wikidata' }),
        seo.jsonLd.webPage({ name: SITE_NAME, url: `${site}/`, description: DESCRIPTION, siteUrl: site }),
        // The same questions the home shows (the release check: structured data names what is on the page).
        seo.jsonLd.faq(require('../views').HOME_FAQ.map(([q, a]) => ({ q, a }))),
    ];
}

function publicPages() {
    return [
        { path: '/', changefreq: 'daily', priority: 1.0, title: 'Travel routes, flights, stays and city guides', text: 'Self-guided travel routes, city guides and places from OpenStreetMap, Wikivoyage and Wikidata; flights through the official airline-neutral search; stays from OpenVibe.Rent.' },
        { path: '/cities', changefreq: 'daily', priority: 0.9, title: 'Cities', text: 'The top 100 cities from Wikidata and Wikivoyage.' },
        { path: '/routes', changefreq: 'daily', priority: 0.9, title: 'Self-guided routes', text: 'Walks generated from Wikivoyage See lists, with cited stops and OpenStreetMap maps.' },
        { path: '/live', changefreq: 'hourly', priority: 0.8, title: 'Live tours now', text: 'IRL tours live on OpenVibe.Live.' },
        { path: '/stays', changefreq: 'daily', priority: 0.7, title: 'Stays', text: 'Active rentals from OpenVibe.Rent for the cities Tours covers. No payment and no booking fee on Tours.' },
        { path: '/flights', changefreq: 'weekly', priority: 0.6, title: 'Flights', text: 'The official airline-neutral flight search, with no affiliate.' },
        { path: '/developers', changefreq: 'weekly', priority: 0.5, title: 'The OpenVibe.Tours API', text: 'The JSON API, the OpenAPI document, and the sources behind every place.' },
    ];
}

function createDiscoveryRoutes(ctx) {
    const { config, store } = ctx;
    const r = asyncRouter();
    const site = String(config.baseUrl).replace(/\/+$/, '');
    const abs = (p) => `${site}${p}`;
    const TEXT = cache.htmlHeaders({ maxAge: 3600 });
    const pages = publicPages();

    // The public verification file is independent of whether outbound pings are allowed.
    if (config.indexNow?.key) indexNowKeyRoute(r, config.indexNow.key, { host: config.baseUrl });

    r.get('/robots.txt', (_req, res) => {
        res.type('text/plain').set('Cache-Control', TEXT).send(
            robotsGreeting().join('\n') + '\n'
            + '# openvibe.tours: public cities, places and routes are for search engines; sign-in, the API and trips are not.\n'
            + seo.robotsTxt({ sitemaps: [abs('/sitemap.xml')], disallow: DISALLOW }));
    });

    const commandLine = () => `## Command line

Public Tours JSON and Markdown with curl and jq:

\`\`\`sh
curl -fsS "${abs('/api/v1/cities?limit=5')}" | jq '.count'
curl -fsS "${abs('/api/v1/live')}" | jq '{live: (.live | length), recent: (.recent | length)}'
curl -fsS -H "Accept: text/markdown" "${abs('/routes')}" | head -20
\`\`\`
`;
    r.get('/llms.txt', (_req, res) => {
        const llms = seo.llmsTxt({
            name: SITE_NAME,
            // Each of this site's own pages is linked at its Markdown twin (AGT-5; openvibe-shared 4.108.0 leaves
            // files, /api/ and /.well-known/ paths and other sites' links as they are).
            markdown: true,
            base: site,
            summary: DESCRIPTION,
            details: 'GET /api/v1/cities?limit=&offset=&q= lists the top cities; GET /api/v1/cities/:slug adds its places, routes, live tours and stays. GET /api/v1/places/:id and GET /api/v1/routes/:id return one place or one route with its ordered stops. GET /api/v1/live returns IRL tours now and recent IRL VODs. Trips are a signed-in person\'s own: the tours_at session cookie or a Network Bearer token. Every place is OpenStreetMap (ODbL) with its osm.org link and fetch time; route stops cite the Wikivoyage page (CC BY-SA); city images say their Commons licence. No route needs a service token. Flights have no API key in v1; the form only links the official airline-neutral search, with no affiliate.',
            sections: [
                { title: 'Start here', links: [
                    { title: 'OpenVibe.Tours', url: abs('/'), note: 'travel routes, flights, stays and city guides' },
                    { title: 'Cities', url: abs('/cities') },
                    { title: 'Routes', url: abs('/routes') },
                    { title: 'Live tours', url: abs('/live') },
                    { title: 'The API', url: abs('/developers') },
                ] },
                { title: 'Machine-readable', links: [
                    { title: 'Cities (JSON)', url: abs('/api/v1/cities') },
                    { title: 'Live (JSON)', url: abs('/api/v1/live') },
                    { title: 'OpenAPI', url: abs('/api/v1/openapi.json') },
                    { title: 'Feeds', url: abs('/feed.xml'), note: `RSS, Atom (${abs('/feed.atom')}) and JSON Feed (${abs('/feed.json')}) for new self-guided routes` },
                ] },
            ],
            // llmstxt.org's "## Optional": what an agent may skip when it needs a shorter context.
            optional: [
                { title: 'Sitemap', url: abs('/sitemap.xml') },
                { title: 'Full text for language models', url: abs('/llms-full.txt') },
                { title: 'Release metadata (JSON)', url: abs('/release.json') },
                { title: 'OpenVibe.Live', url: 'https://openvibe.live', note: 'the IRL streams' },
                { title: 'OpenVibe.Rent', url: 'https://openvibe.rent', note: 'the listings' },
                { title: 'OpenVibe.Network', url: 'https://openvibe.network', note: 'accounts and sign-in' },
            ],
        });
        const body = llms.includes('\n## Optional\n') ? llms.replace('\n## Optional\n', `\n${commandLine()}\n## Optional\n`) : `${llms}\n${commandLine()}`;
        res.type('text/plain').set('Cache-Control', TEXT).send(body);
    });

    r.get('/llms-full.txt', async (_req, res) => {
        const [cities, routes, places] = await Promise.all([
            store.publicCitiesForLlms(200), store.publicRoutesForSitemap(500), store.publicPlacesForSitemap(5000),
        ]);
        res.type('text/plain').set('Cache-Control', TEXT).send(seo.llmsFull({
            site: SITE_NAME,
            summary: 'Every public city, route and place page on OpenVibe.Tours, from OpenStreetMap, Wikivoyage and Wikidata.',
            base: site, maxBytes: 512 * 1024,
            sections: [
                { title: 'Pages', pages: pages.map((p) => ({ url: p.path, title: p.title, text: p.text })) },
                { title: 'Cities', pages: cities.map((c) => ({ url: `/city/${c.slug}`, title: c.name, text: [c.country, c.summary].filter(Boolean).join(' · ') })) },
                { title: 'Routes', pages: routes.map((r0) => ({ url: `/routes/${r0.id}`, title: 'Self-guided route', text: 'Generated from a Wikivoyage See list.' })) },
                { title: 'Places', pages: places.map((p) => ({ url: placePath(p), title: p.name, text: 'From OpenStreetMap or Wikivoyage.' })) },
            ],
        }));
    });

    r.get('/sitemap.xml', async (_req, res) => {
        const lastmod = siteUpdated();
        const [cities, routes, places] = await Promise.all([
            store.publicCitiesForSitemap(500), store.publicRoutesForSitemap(5000), store.publicPlacesForSitemap(20000),
        ]);
        const urls = [
            ...pages.map((e) => ({ loc: abs(e.path), ...(lastmod ? { lastmod } : {}), changefreq: e.changefreq, priority: e.priority })),
            ...cities.map((e) => ({ loc: abs(`/city/${e.slug}`), lastmod: dayOf(e.updated_at) || lastmod, changefreq: 'weekly', priority: 0.8 })),
            ...cities.map((e) => ({ loc: abs(`/city/${e.slug}/free`), lastmod: dayOf(e.updated_at) || lastmod, changefreq: 'weekly', priority: 0.6 })),
            ...routes.map((e) => ({ loc: abs(`/routes/${e.id}`), lastmod: dayOf(e.updated_at) || lastmod, changefreq: 'weekly', priority: 0.6 })),
            ...places.map((e) => ({ loc: abs(placePath(e)), lastmod: dayOf(e.updated_at) || lastmod, changefreq: 'monthly', priority: 0.4 })),
        ];
        res.type('application/xml').set('Cache-Control', TEXT).send(seo.sitemapXml(urls));
    });

    // New self-guided routes as RSS, Atom and JSON Feed through openvibe-shared/seo.feedXml. Trips are private/shared
    // and never in the public feed: only the public cities/places/routes source pages are.
    async function feedItems() {
        const rows = await store.publicRoutesForFeed(50);
        return rows.map((r) => {
            const title = `${r.title}${r.city_name ? ` — ${r.city_name}` : ''}`;
            const bits = [r.city_name ? `A self-guided walk in ${r.city_name}.` : 'A self-guided walk.', r.stop_count ? `${r.stop_count} stops` : null,
                r.distance_m ? `${(Number(r.distance_m) / 1000).toFixed(1)} km` : null, r.duration_min ? `${Math.round(Number(r.duration_min))} min` : null].filter(Boolean).join(' · ');
            return {
                title: String(title).slice(0, 160),
                link: abs(`/routes/${encodeURIComponent(r.id)}`),
                guid: `urn:openvibe.tours:route:${r.id}`,
                description: String(r.summary || bits).replace(/\s+/g, ' ').trim().slice(0, 500),
                ...(r.updated_at ? { published: r.updated_at, updated: r.updated_at } : {}),
            };
        });
    }
    const feedUpdatedOf = (items) => items.reduce((max, it) => { const d = it.updated || it.published; const t = d ? Date.parse(d) : NaN; return Number.isFinite(t) && (!max || t > Date.parse(max)) ? new Date(t).toISOString() : max; }, null) || '1970-01-01T00:00:00.000Z';
    const sendFeed = async (req, res, format) => {
        const items = await feedItems();
        const xml = seo.feedXml({
            title: 'OpenVibe.Tours: new self-guided routes',
            link: abs('/routes'),
            description: 'Self-guided walks on OpenVibe.Tours, generated from Wikivoyage See lists with cited stops and OpenStreetMap maps.',
            language: 'en',
            selfUrl: abs(format === 'rss' ? '/feed.xml' : format === 'atom' ? '/feed.atom' : '/feed.json'),
            publisher: { name: SITE_NAME, url: abs('/') },
            updated: feedUpdatedOf(items),
            items,
        }, { format });
        const etag = `"${crypto.createHash('sha256').update(xml).digest('hex').slice(0, 32)}"`;
        res.type(format === 'rss' ? 'application/rss+xml' : format === 'atom' ? 'application/atom+xml' : 'application/feed+json').set('Cache-Control', 'public, max-age=300').set('ETag', etag);
        const inm = req.headers && req.headers['if-none-match'];
        if (inm && String(inm).split(',').some((t) => t.trim() === etag || t.trim() === `W/${etag}`)) return res.status(304).end();
        return res.send(xml);
    };
    r.get('/feed.xml', async (req, res) => { await sendFeed(req, res, 'rss'); });
    r.get('/feed.atom', async (req, res) => { await sendFeed(req, res, 'atom'); });
    r.get('/feed.json', async (req, res) => { await sendFeed(req, res, 'json'); });

    return r;
}

module.exports = { createDiscoveryRoutes, homeJsonLd, publicPages, DESCRIPTION, SITE_NAME };
