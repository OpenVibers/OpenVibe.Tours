'use strict';

/**
 * Tours' server-rendered pages. Everything works without JavaScript: the trip forms are plain POSTs and every place
 * has its OpenStreetMap link. Public pages are public, max-age=60; a page drawn for a signed-in person or a private
 * trip is private, no-store; a shared trip is readable by anyone with the link.
 */
const express = require('express');
const seo = require('openvibe-shared/seo');
const { asyncRouter } = require('./router');
const { createDiscoveryRoutes, homeJsonLd } = require('./discovery');
const { sameOrigin } = require('./principal');
const { esc, raw } = require('../render/html');
const { send } = require('../render/layout');
const views = require('../views');
const { createFlights } = require('../flights');
const { placePath } = require('../store');

const PUBLIC_CACHE = 'public, max-age=60';
const ovServe = require('openvibe-shared/serve');
/** The one Share sheet, loaded only on a page that carries a Share button or a gate. */
const SHARE_HEAD = `<link rel="stylesheet" href="${ovServe.url('ov-share.css')}"><script src="${ovServe.url('ov-share.js')}" defer></script>`;

function createPageRoutes(ctx) {
    const { config, store, discover, jobs } = ctx;
    const r = asyncRouter();
    r.use(express.urlencoded({ extended: false, limit: '64kb' }));
    const base = () => String(config.baseUrl).replace(/\/+$/, '');
    const page = (req, res, o, status = 200) => send(res, status, { viewer: req.viewer, config, path: req.originalUrl, ...o });
    const signedIn = (req) => req.viewer && req.viewer.kind === 'user' && req.viewer.subject;
    const imageLd = (p) => views.safeImage(p.image_url) && p.image_credit && p.image_license && p.image_source_url
        ? { '@type': 'ImageObject', contentUrl: p.image_url, url: p.image_source_url,
            creditText: p.image_credit, license: p.image_license_url || p.image_license } : undefined;
    const flights = createFlights({ config });

    const notFromHere = (req, res) => page(req, res, {
        title: 'Not from this site',
        body: raw('<div class="tr-wrap tr-page-pad tr-narrow"><div class="tr-empty"><h1>That came from somewhere else</h1><p class="tr-muted">Use the form on <a href="/">OpenVibe.Tours</a>.</p></div></div>'),
    }, 403);
    const guard = (req, res, next) => {
        if (!signedIn(req)) return res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl.split('?')[0])}`);
        if (!sameOrigin(req, config.baseUrl)) return notFromHere(req, res);
        return next();
    };
    const formValues = (body, fields) => Object.fromEntries(fields.map((f) => [f, body && body[f] != null ? String(body[f]) : '']));

    function tripJsonLd(trip, route) {
        return {
            '@context': 'https://schema.org', '@type': 'TouristTrip', name: trip.title,
            description: trip.notes || `${trip.title} in ${trip.city_name || trip.city_slug || ''}, ${trip.starts_on} to ${trip.ends_on}.`,
            url: `${base()}/trips/${trip.slug}`, touristType: 'Independent',
            ...(route ? { itinerary: { '@type': 'ItemList', numberOfItems: route.stops.length, itemListElement: route.stops.map((s, i) => ({ '@type': 'ListItem', position: i + 1, item: { '@type': 'TouristAttraction', name: s.title, geo: { '@type': 'GeoCoordinates', latitude: s.lat, longitude: s.lon } } })) } } : {}),
        };
    }

    // ── Home ─────────────────────────────────────────────────
    r.get('/', async (req, res) => {
        const [counts, live, recent, placeOfDay, cities, routes, stays, jobs] = await Promise.all([
            store.counts(), store.liveNow({ limit: 8 }), store.recentTours({ limit: 8 }), store.placeOfTheDay(new Date().toISOString().slice(0, 10)),
            store.listCities({ limit: 8 }), store.routes({ limit: 8 }), store.stays({ limit: 8 }), store.latestJobRuns(),
        ]);
        const route = routes.length ? await store.routeById(routes[0].id) : null;
        return page(req, res, {
            index: true, cache: PUBLIC_CACHE, title: null,
            description: 'Travel routes, flights, stays and city guides: places from OpenStreetMap and Wikivoyage, every stop cited. Trips you can share read-only.',
            jsonLd: homeJsonLd(config),
            body: raw(views.home({ counts, live, recent, placeOfDay, cities, routes, stays, jobs, route })),
        });
    });

    // ── Cities ───────────────────────────────────────────────
    r.get('/cities', async (req, res) => {
        const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 80) : '';
        let cities = await store.listCities({ limit: 100, q: q || null });
        if (q && !cities.length) {
            try {
                const city = await discover.ensureCity(q);
                if (city) return res.redirect(303, `/city/${encodeURIComponent(city.slug)}`);
            } catch (err) { ctx.log.warn(`[Tours city lookup] ${err.message}`); }
        }
        return page(req, res, {
            index: true, cache: q ? null : PUBLIC_CACHE, title: 'Cities',
            description: 'Find things to do in any city, with places from OpenStreetMap and Wikivoyage.',
            jsonLd: [seo.jsonLd.webPage({ name: 'Cities', url: `${base()}/cities`, description: 'The top 100 cities from open data.', siteUrl: base() })],
            body: raw(views.citiesPage({ cities, q })),
        });
    });

    // A city's first visit gathers it from Nominatim, Wikidata, Wikivoyage (and its districts) and OpenStreetMap, with
    // photos: more than a minute for a big city, past the proxy's timeout (Seattle answered 503, 11-08). The page waits
    // at most CITY_WAIT_MS; the work goes on, and the page answers with what is there and refreshes itself.
    const CITY_WAIT_MS = 20_000;
    const soon = (promise, label) => {
        const work = Promise.resolve(promise).catch((err) => { ctx.log.warn(`[Tours ${label}] ${err.message}`); return null; });
        return Promise.race([work.then((value) => ({ done: true, value })), new Promise((ok) => setTimeout(() => ok({ done: false }), CITY_WAIT_MS).unref())]);
    };
    r.get('/city/:slug', async (req, res) => {
        let city = await store.cityBySlug(String(req.params.slug || ''));
        let gathering = false;
        if (!city) {
            const name = String(req.params.slug || '').replace(/-/g, ' ');
            const got = await soon(discover.ensureCity(name), 'city lookup');
            if (!got.done) {
                res.set('Refresh', '12');
                return page(req, res, { index: false, title: `Gathering ${name}`, body: raw(views.gathering(name)) }, 200);
            }
            city = got.value;
        } else if (city.place_count < 24) {
            // More places are on their way; this visit shows what is stored now.
            const got = await soon(discover.ensureCity(city.name), 'city refresh');
            if (got.done && got.value) city = got.value; else gathering = !got.done;
        }
        if (!city) return page(req, res, { index: false, title: 'Not found', body: raw(views.notFound()) }, 404);
        if (city.slug !== req.params.slug) return res.redirect(301, `/city/${encodeURIComponent(city.slug)}`);
        if (!city.osm_fetched_at && (!city.osm_attempted_at || Date.now() - new Date(city.osm_attempted_at).getTime() > 15 * 60_000)) {
            const got = await soon(jobs.places.populateCity(city), 'city places');
            if (!got.done) gathering = true;
        }
        if (gathering) res.set('Refresh', '15');
        const [places, routes, live, stays] = await Promise.all([
            store.cityPlaces(city.id, { limit: 60 }), store.cityRoutes(city.id), store.cityLive(city.id), store.cityStays(city.id),
        ]);
        const attractions = places.slice(0, 10).map((p) => ({
            '@type': 'TouristAttraction', name: p.name, url: `${base()}${placePath(p)}`,
            geo: { '@type': 'GeoCoordinates', latitude: p.lat, longitude: p.lon },
            ...(p.description ? { description: p.description } : {}), ...(imageLd(p) ? { image: imageLd(p) } : {}),
        }));
        const tripLd = routes.slice(0, 3).map((rt) => ({
            '@type': 'TouristTrip', name: rt.title, url: `${base()}/routes/${rt.id}`, description: rt.summary || undefined,
            itinerary: { '@type': 'ItemList', numberOfItems: rt.stop_count },
        }));
        return page(req, res, {
            index: true, cache: PUBLIC_CACHE, viewOpen: views.viewRef(city.id), title: `Things to do in ${city.name}`,
            description: city.summary ? String(city.summary).slice(0, 180) : `${city.name}: places, self-guided routes, live tours and stays.`,
            jsonLd: [
                { '@context': 'https://schema.org', '@type': 'TouristDestination', name: city.name, url: `${base()}/city/${city.slug}`, description: city.summary || undefined, geo: { '@type': 'GeoCoordinates', latitude: city.lat, longitude: city.lon }, touristType: 'Independent', ...(imageLd(city) ? { image: imageLd(city) } : {}) },
                ...(attractions.length ? [{ '@context': 'https://schema.org', '@type': 'ItemList', name: `Places in ${city.name}`, numberOfItems: attractions.length, itemListElement: attractions.map((a, i) => ({ '@type': 'ListItem', position: i + 1, item: a })) }] : []),
                ...tripLd,
                seo.jsonLd.breadcrumbs([{ name: 'Cities', url: `${base()}/cities` }, { name: city.name, url: `${base()}/city/${city.slug}` }]),
            ],
            body: raw(views.cityPage({ city, places, routes, live, stays })),
        });
    });

    r.get('/city/:slug/free', async (req, res) => {
        let city = await store.cityBySlug(String(req.params.slug || ''));
        if (city && city.place_count < 24) {
            try { city = await discover.ensureCity(city.name); }
            catch (err) { ctx.log.warn(`[Tours city refresh] ${err.message}`); }
        }
        if (!city) return page(req, res, { index: false, title: 'Not found', body: raw(views.notFound()) }, 404);
        const places = (await store.cityPlaces(city.id, { limit: 200 })).filter((p) => p.fee === 'no');
        return page(req, res, {
            index: true, cache: PUBLIC_CACHE, viewOpen: views.viewRef(city.id), title: `Free things to do in ${city.name}`,
            description: `Places in ${city.name} that OpenStreetMap marks as free to visit.`,
            jsonLd: [seo.jsonLd.itemList(`Free things to do in ${city.name}`, places.map((p) => ({ name: p.name, url: `${base()}${placePath(p)}` })), { url: `${base()}/city/${city.slug}/free` })],
            body: raw(views.cityPage({ city, places, free: true })),
        });
    });

    r.get('/places', async (req, res) => {
        const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
        if (!q) return res.redirect(303, '/cities');
        try {
            const place = await discover.ensurePlace(q);
            if (place) return res.redirect(303, placePath(place));
        } catch (err) { ctx.log.warn(`[Tours place lookup] ${err.message}`); }
        return page(req, res, { index: false, title: 'Place not found', body: raw(views.notFound()) }, 404);
    });

    r.get('/remind-place/:id', async (req, res) => {
        const place = await store.placeById(String(req.params.id || ''));
        const date = String(req.query.date || '');
        if (!place || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T18:00:00Z`))
            || Date.parse(`${date}T18:00:00Z`) <= Date.now()) return page(req, res, { index: false, title: 'Choose a future date', body: raw(views.notFound()) }, 400);
        const params = new URLSearchParams({
            title: views.placeName(place), at: `${date}T18:00:00Z`, url: `${base()}${placePath(place)}`, from: 'openvibe.tours',
        });
        return res.redirect(303, `https://openvibe.today/remind?${params}`);
    });

    // ── Places ───────────────────────────────────────────────
    r.get('/place/:id', async (req, res) => {
        const placeId = String(req.params.id || '').match(/plc_[0-9A-HJKMNP-TV-Z]{26}$/)?.[0];
        const place = placeId ? await discover.enrichPlace(await store.placeById(placeId)) : null;
        if (!place) return page(req, res, { index: false, title: 'Not found', body: raw(views.notFound()) }, 404);
        const [routeList, trips, nearby, summary, live] = await Promise.all([
            store.routesForPlace(place.id),
            signedIn(req) ? store.tripsForSubject(req.viewer.subject) : Promise.resolve([]),
            store.cityPlaces(place.city_id, { limit: 20 }),
            ctx.narrative.forPlace(place),
            store.placeLive(place.id),
        ]);
        return page(req, res, {
            index: true, cache: PUBLIC_CACHE, viewOpen: views.viewRef(place.id), path: placePath(place), title: views.localName(place) ? `${views.placeName(place)} (${place.name})` : place.name,
            description: place.description || `${views.placeName(place)} in ${place.city_name}: coordinates, address, opening hours, source and map.`,
            jsonLd: [
                {
                    '@context': 'https://schema.org', '@type': 'TouristAttraction', name: views.placeName(place),
                    ...(views.localName(place) ? { alternateName: place.name } : {}),
                    url: `${base()}${placePath(place)}`, description: place.description || undefined,
                    geo: { '@type': 'GeoCoordinates', latitude: place.lat, longitude: place.lon },
                    ...(place.address ? { address: { '@type': 'PostalAddress', streetAddress: place.address, addressLocality: place.city_name } } : {}),
                    ...(imageLd(place) ? { image: imageLd(place) } : {}),
                    ...(place.fee === 'no' ? { isAccessibleForFree: true } : place.fee === 'yes' ? { isAccessibleForFree: false } : {}),
                    sameAs: [place.osm_url],
                },
                seo.jsonLd.breadcrumbs([{ name: 'Cities', url: `${base()}/cities` }, { name: place.city_name, url: `${base()}/city/${place.city_slug}` }, { name: views.placeName(place), url: `${base()}${placePath(place)}` }]),
            ],
            body: raw(views.placePage({ place, routeList, trips, summary, live, nearby: nearby.filter((p) => p.id !== place.id).slice(0, 6) })),
        });
    });

    // ── Routes ───────────────────────────────────────────────
    r.get('/routes', async (req, res) => {
        const routes = await store.routes({ limit: 60 });
        return page(req, res, {
            index: true, cache: PUBLIC_CACHE, title: 'Self-guided routes',
            description: 'Self-guided walks generated from Wikivoyage See lists, with cited stops, coordinates and OpenStreetMap maps.',
            jsonLd: [seo.jsonLd.itemList('Self-guided routes on OpenVibe.Tours', routes.map((rt) => ({ name: rt.title, url: `${base()}/routes/${rt.id}`, description: rt.summary })), { url: `${base()}/routes` })],
            body: raw(`<div class="tr-wrap" id="tr-routes-page"><header class="tr-page-h"><p class="tr-kicker">Walk</p><h1>Self-guided routes</h1><p class="tr-lede">Ordered stops on a map, generated from Wikivoyage's See lists and marked as generated. Every stop cites the page it came from. Not a guided tour: check opening hours and access before you go.</p></header>
${routes.length ? `<ol class="tr-route-list tr-route-list-big">${routes.map((rt) => `<li${views.viewAttr(rt.id)}><a href="/routes/${esc(rt.id)}"><strong>${esc(rt.title)}</strong><span class="tr-muted">${esc(rt.city_name)} · ${Number(rt.stop_count)} stops · ${(Number(rt.distance_m) / 1000).toFixed(1)} km · ${Number(rt.duration_min)} min${views.viewCount(rt.id)}</span><span class="tr-muted">${esc(rt.summary || '')}</span></a></li>`).join('')}</ol>` : '<p class="tr-muted">No route has been generated yet. The routes job needs a Wikivoyage See list with at least four places that have coordinates.</p>'}
<p class="tr-fine">Wikivoyage CC BY-SA 4.0 · OpenStreetMap ODbL</p></div>`),
        });
    });

    r.get('/routes/:id', async (req, res) => {
        const route = await store.routeById(String(req.params.id || ''));
        if (!route) return page(req, res, { index: false, title: 'Not found', body: raw(views.notFound()) }, 404);
        const trips = signedIn(req) ? await store.tripsForSubject(req.viewer.subject) : [];
        return page(req, res, {
            index: true, cache: PUBLIC_CACHE, viewOpen: views.viewRef(route.id), title: route.title,
            description: route.summary || `A self-guided route in ${route.city_name}, generated from Wikivoyage.`,
            head: `<link rel="stylesheet" href="https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css">\n<script src="https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js" defer></script>`,
            jsonLd: [{
                '@context': 'https://schema.org', '@type': 'TouristTrip', name: route.title, description: route.summary || undefined,
                url: `${base()}/routes/${route.id}`, touristType: 'Self-guided',
                itinerary: {
                    '@type': 'ItemList', numberOfItems: route.stops.length,
                    itemListElement: route.stops.map((s, i) => ({
                        '@type': 'ListItem', position: i + 1,
                        item: { '@type': 'TouristAttraction', name: s.title, description: s.note || undefined, geo: { '@type': 'GeoCoordinates', latitude: s.lat, longitude: s.lon }, sameAs: s.source_url },
                    })),
                },
            }],
            body: raw(views.routePage({ route, trips, keep: config.offlineRoutes })),
        });
    });

    // ── Live and stays ──────────────────────────────────────
    r.get('/live', async (req, res) => {
        const [live, recent] = await Promise.all([store.liveNow({ limit: 50 }), store.recentTours({ limit: 25 })]);
        return page(req, res, {
            index: true, cache: 'public, max-age=30', title: 'Live tours now',
            description: 'IRL tours live on OpenVibe.Live now, and recent IRL recordings, with the city when the public title or tags name one.',
            jsonLd: [seo.jsonLd.webPage({ name: 'Live tours now', url: `${base()}/live`, description: 'IRL tours live on OpenVibe.Live.', siteUrl: base() })],
            body: raw(views.livePage({ live, recent })),
        });
    });

    r.get('/stays', async (req, res) => {
        const [stays, jobs] = await Promise.all([store.stays({ limit: 60 }), store.latestJobRuns()]);
        const trips = signedIn(req) ? await store.tripsForSubject(req.viewer.subject) : [];
        // When Rent was last asked, for an empty shelf (12-16, UI note #1279: "fetched —").
        const run = (jobs || []).find((j) => j.job === 'stays' && ['ok', 'partial'].includes(j.status) && j.finished_at);
        const checkedAt = run ? new Date(run.finished_at).toISOString() : null;
        return page(req, res, {
            index: true, cache: PUBLIC_CACHE, title: 'Stays',
            description: 'Active rentals from OpenVibe.Rent for the cities Tours covers. No payment and no booking fee on Tours.',
            jsonLd: [seo.jsonLd.webPage({ name: 'Stays', url: `${base()}/stays`, description: 'Rentals from OpenVibe.Rent.', siteUrl: base() })],
            body: raw(views.staysPage({ stays, trips, checkedAt })),
        });
    });

    // ── Flights ──────────────────────────────────────────────
    r.get('/flights', (req, res) => {
        const values = {
            from: typeof req.query.from === 'string' ? req.query.from.slice(0, 80) : '',
            to: typeof req.query.to === 'string' ? req.query.to.slice(0, 80) : '',
            depart: typeof req.query.depart === 'string' ? req.query.depart.slice(0, 10) : '',
            return: typeof req.query.return === 'string' ? req.query.return.slice(0, 10) : '',
        };
        let result = null; let error = null;
        if (Object.values(values).some(Boolean)) {
            const out = flights.plan(values);
            if (!out.ok) error = out.message; else result = out;
        }
        return page(req, res, {
            index: true, cache: PUBLIC_CACHE, title: 'Flights',
            description: 'No flight API key yet: this form opens the official airline-neutral search with the city pair and dates filled in. No affiliate.',
            jsonLd: [seo.jsonLd.webPage({ name: 'Flights', url: `${base()}/flights`, description: 'An official airline-neutral flight search with the city pair filled in.', siteUrl: base() })],
            body: raw(views.flightsPage({ values, result, error, providers: flights.providers })),
        });
    });

    // ── Trips ────────────────────────────────────────────────
    r.get('/trips', async (req, res) => {
        if (!signedIn(req)) return page(req, res, { index: false, cache: null, title: 'Trips', body: raw(views.signIn({ title: 'Your trips', text: 'A trip belongs to a signed-in person. Sign in to see yours or plan one.', next: '/trips' })) }, 401);
        const [trips, defaultAudience] = await Promise.all([
            store.tripsForSubject(req.viewer.subject),
            ctx.sharing ? ctx.sharing.defaultOf(req.viewer.subject).catch(() => 'private') : 'private',
        ]);
        return page(req, res, { index: false, cache: null, title: 'Your trips', body: raw(views.tripsPage({ trips, defaultAudience })) });
    });

    r.post('/trips/defaults', guard, async (req, res) => {
        if (!ctx.sharing) return res.redirect(303, '/trips');
        const audience = ['private', 'people', 'link', 'public'].includes(req.body.audience) ? req.body.audience : 'private';
        await ctx.sharing.setDefault(req.viewer.subject, audience, { applyAll: String(req.body.apply_all || '') === '1' })
            .catch((err) => ctx.log.warn('[Tours] the trip default was not saved:', err.message));
        return res.redirect(303, '/trips');
    });

    r.get('/trips/new', async (req, res) => {
        if (!signedIn(req)) return page(req, res, { index: false, cache: null, title: 'Plan a trip', body: raw(views.signIn({ title: 'Plan a trip', text: 'A trip belongs to a signed-in person.', next: '/trips/new' })) }, 401);
        const cities = await store.listCities({ limit: 100 });
        return page(req, res, { index: false, cache: null, title: 'Plan a trip', body: raw(views.tripNew({ cities, values: { city: typeof req.query.city === 'string' ? req.query.city : '' } })) });
    });

    r.post('/trips', guard, async (req, res) => {
        const out = await store.createTrip({
            subject: req.viewer.subject, title: req.body.title, citySlug: req.body.city,
            startsOn: req.body.starts_on, endsOn: req.body.ends_on, notes: req.body.notes,
        });
        if (!out.ok) {
            const cities = await store.listCities({ limit: 100 });
            return page(req, res, { index: false, cache: null, title: 'Plan a trip', body: raw(views.tripNew({ cities, values: formValues(req.body, ['title', 'city', 'starts_on', 'ends_on', 'notes']), error: out.message })) }, 400);
        }
        return res.redirect(303, `/trips/${out.trip.slug}`);
    });

    r.get('/trips/:slug', (req, res) => showTrip(req, res, String(req.params.slug || '')));

    // The trip page; after a refused form (400) it is shown again with the reason and what was typed, and never says
    // the trip is not there. A trip the person cannot open is still the not-found page.
    async function showTrip(req, res, slug, { status = 200, error = null, edit = null, stayId = '' } = {}) {
        const subject = signedIn(req) ? req.viewer.subject : null;
        const out = await store.tripBySlug(slug, { subject, viewer: req.viewer });
        if (!out) {
            // A trip shared with specific people answers the gate: "Ask for access" when signed in, "Sign in"
            // otherwise, and never its title, places or notes.
            const audience = ctx.sharing ? await ctx.sharing.audienceOf(slug).catch(() => null) : null;
            if (audience === 'people') {
                return page(req, res, {
                    index: false, cache: null, title: 'A trip shared with specific people', head: SHARE_HEAD,
                    body: raw(views.tripGate({ slug, signedInAs: signedIn(req) ? (req.viewer.username || '') : '',
                        signInUrl: `/auth/login?next=${encodeURIComponent(req.originalUrl)}` })),
                }, 404);
            }
            return page(req, res, { index: false, cache: null, title: 'Not found', body: raw(views.notFound()) }, 404);
        }
        const cities = out.canEdit ? await store.listCities({ limit: 100 }) : [];
        // The choices are the 100 largest cities: the trip's own city, or the one just typed, is added when it is a city
        // Tours knows outside them, so the form never quietly shows another city picked.
        const wanted = out.canEdit ? (edit ? edit.city : out.trip.city_slug) : '';
        if (wanted && !cities.some((c) => c.slug === wanted)) {
            const extra = await store.cityBySlug(wanted).catch(() => null);
            if (extra) cities.push(extra);
        }
        const reader = signedIn(req);
        // The diary (server/diary.js): the reader's own entries and others' shared ones Media still allows.
        const diary = ctx.diary.enabled ? await ctx.diary.visible(out.trip.id, subject) : null;
        return page(req, res, {
            // Only a signed-out reader's copy of a link/public trip may sit in a shared cache. A signed-in reader's
            // copy carries the Share sheet's kind/id (and, for its owner, the people it is shared with), so it is
            // private, no-store — send() also makes any signed-in page private. A diary entry can be taken off at
            // any moment, so a copy that shows one (or that Media could not check) is never cached either.
            index: false,
            cache: status === 200 && !reader && (out.audience === 'link' || out.audience === 'public') && !(diary && (diary.rows.length || !diary.checked)) ? 'public, max-age=60' : null,
            head: SHARE_HEAD,
            title: out.trip.title, jsonLd: [tripJsonLd(out.trip, out.route)],
            body: raw(views.tripPage({ ...out, cities, canShare: reader, error, edit: out.canEdit ? edit : null, stayId: out.canEdit ? stayId : '',
                editStale: out.canEdit && !edit && req.query.edit === 'stale',
                diary: diary && { entries: diary.rows.map((e) => ctx.diary.wire(e, subject)), incomplete: !diary.checked,
                    said: reader && Object.hasOwn(views.DIARY_SAID, String(req.query.diary || '')) ? String(req.query.diary) : null } })),
        }, status);
    }
    const notHere = (req, res, out) => page(req, res, { index: false, cache: null, title: 'Not found', body: raw(views.notFound()) }, out.status || 404);

    r.post('/trips/:slug/edit', guard, async (req, res) => {
        const out = await store.updateTrip({
            subject: req.viewer.subject, viewer: req.viewer, slug: String(req.params.slug || ''),
            input: { title: req.body.title, city_slug: req.body.city, starts_on: req.body.starts_on, ends_on: req.body.ends_on, notes: req.body.notes, revision: req.body.revision },
        });
        // Somebody saved a newer version after this form was opened: nothing changed; the page shows the newest one.
        if (!out.ok && out.status === 409) return res.redirect(303, `/trips/${encodeURIComponent(String(req.params.slug || ''))}?edit=stale`);
        // A refused form keeps the revision it started from, so sending it again cannot undo a newer save either.
        if (!out.ok && out.status === 400) {
            return showTrip(req, res, String(req.params.slug || ''), { status: 400, error: out.message,
                edit: formValues(req.body, ['title', 'city', 'starts_on', 'ends_on', 'notes', 'revision']) });
        }
        if (!out.ok) return notHere(req, res, out);
        return res.redirect(303, `/trips/${out.trip.slug}`);
    });

    r.post('/trips/:slug/places', guard, async (req, res) => {
        const slug = /^trip-[a-z0-9]{16,32}$/.test(String(req.body.trip || '')) ? String(req.body.trip) : String(req.params.slug || '');
        const out = await store.addTripPlace({ subject: req.viewer.subject, viewer: req.viewer, slug, placeId: req.body.place_id, note: req.body.note });
        if (!out.ok) return page(req, res, { index: false, cache: null, title: 'Not found', body: raw(views.notFound()) }, out.status || 404);
        return res.redirect(303, `/trips/${slug}`);
    });

    r.post('/trips/:slug/places/:placeId/remove', guard, async (req, res) => {
        await store.removeTripPlace({ subject: req.viewer.subject, viewer: req.viewer, slug: String(req.params.slug || ''), placeId: String(req.params.placeId || '') });
        return res.redirect(303, `/trips/${String(req.params.slug || '')}`);
    });

    r.post('/trips/:slug/route', guard, async (req, res) => {
        const slug = /^trip-[a-z0-9]{16,32}$/.test(String(req.body.trip || '')) ? String(req.body.trip) : String(req.params.slug || '');
        const out = await store.setTripRoute({ subject: req.viewer.subject, viewer: req.viewer, slug, routeId: req.body.route_id || null });
        if (!out.ok && out.status === 400) return showTrip(req, res, slug, { status: 400, error: out.message });
        if (!out.ok) return notHere(req, res, out);
        return res.redirect(303, `/trips/${slug}`);
    });

    r.post('/trips/:slug/stays', guard, async (req, res) => {
        const slug = /^trip-[a-z0-9]{16,32}$/.test(String(req.body.trip || '')) ? String(req.body.trip) : String(req.params.slug || '');
        const out = await store.addTripStay({ subject: req.viewer.subject, viewer: req.viewer, slug, stayId: req.body.stay_id });
        if (!out.ok && out.status === 400) return showTrip(req, res, slug, { status: 400, error: out.message, stayId: String(req.body.stay_id || '') });
        if (!out.ok) return notHere(req, res, out);
        return res.redirect(303, `/trips/${slug}`);
    });

    r.post('/trips/:slug/stays/:stayId/remove', guard, async (req, res) => {
        await store.removeTripStay({ subject: req.viewer.subject, viewer: req.viewer, slug: String(req.params.slug || ''), stayId: String(req.params.stayId || '') });
        return res.redirect(303, `/trips/${String(req.params.slug || '')}`);
    });

    // ── Trip diary forms (off unless the diary is on): each answers with the trip page and a short word on what happened.
    // An entry that is not there (taken off by the first of two clicks, or never the reader's to see) answers 'gone'
    // on the trip page, the same for every such case, and the trip page itself is still a 404 to whoever cannot open it.
    const diaryWord = (out) => ({ 'tours.media_withdrawn': 'withdrawn', 'tours.media_unavailable': 'unavailable', 'tours.diary_exists': 'exists',
        'tours.diary_changed': 'changed', 'tours.diary_not_found': 'gone' })[out.code] || (/^media_url/.test(out.message || '') ? 'link' : out.status === 400 ? 'invalid' : null);
    async function diaryForm(req, res, act, okWord) {
        const slug = String(req.params.slug || '');
        if (!ctx.diary.enabled) return page(req, res, { index: false, cache: null, title: 'Not found', body: raw(views.notFound()) }, 404);
        const out = await act({ viewer: req.viewer, slug, id: String(req.params.id || '') });
        const word = out.ok ? okWord(out) : diaryWord(out);
        if (!word) return page(req, res, { index: false, cache: null, title: 'Not found', body: raw(views.notFound()) }, out.status || 404);
        return res.redirect(303, `/trips/${encodeURIComponent(slug)}?diary=${word}#diary`);
    }
    r.post('/trips/:slug/diary', guard, (req, res) => diaryForm(req, res, (o) => ctx.diary.add({ ...o,
        placeId: req.body.place_id, mediaLink: String(req.body.media_url || '').trim(), caption: String(req.body.caption || '').trim() || null,
        shared: req.body.shared === '1' }), (out) => (out.entry.shared ? 'added_shared' : 'added')));
    r.post('/trips/:slug/diary/:id/share', guard, (req, res) => diaryForm(req, res, (o) => ctx.diary.share({ ...o, shared: req.body.shared === '1' }),
        (out) => (out.entry.shared ? 'shared' : 'unshared')));
    r.post('/trips/:slug/diary/:id/remove', guard, (req, res) => diaryForm(req, res, (o) => ctx.diary.remove(o), () => 'removed'));

    r.post('/trips/:slug/delete', guard, async (req, res) => {
        await store.deleteTrip({ subject: req.viewer.subject, viewer: req.viewer, slug: String(req.params.slug || '') });
        return res.redirect(303, '/trips');
    });

    // ── Developers ───────────────────────────────────────────
    r.get('/developers', async (req, res) => {
        const jobs = await store.latestJobRuns();
        return page(req, res, {
            index: true, cache: PUBLIC_CACHE, title: 'Developers',
            description: 'The OpenVibe.Tours API, its OpenAPI document, and the open-data sources and licences behind every city, place and route.',
            jsonLd: [seo.jsonLd.webPage({ name: 'The OpenVibe.Tours API', url: `${base()}/developers`, description: 'The JSON API and the open-data sources.', siteUrl: base() })],
            body: raw(views.developersPage({ jobs })),
        });
    });

    // ── Discovery ────────────────────────────────────────────
    r.use(createDiscoveryRoutes(ctx));
    return r;
}

module.exports = { createPageRoutes };
