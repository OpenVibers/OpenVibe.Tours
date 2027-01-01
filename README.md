# OpenVibe.Tours

> Go anywhere: fly, stay, walk, watch.

**Live site:** https://openvibe.tours · **API docs:** https://openvibe.services · **For AI:** https://openvibe.tours/llms.txt
**Run it:** `npm ci && npm run dev` (Node 22 or newer) · **Tests:** `npm test`

**Status:** v1 written, seeded and tested (see [STATUS.json](STATUS.json)).
**Domain:** `openvibe.tours` · **Port:** 5170 · **Service id:** `tours` · **Env prefix:** `TOURS`
**License:** AGPL-3.0-only (the same as every OpenVibe service).

OpenVibe.Tours is the travel room. V1 has six things, all from open data or the network's public APIs:

- **Places.** The top 100 cities from Wikidata and Wikivoyage, then `tourism=*` places from OpenStreetMap through
  Overpass, with the city's Wikivoyage See listings as a cited fallback when Overpass is queueing. A page per city (`/city/<slug>`) and per place (`/place/<id>`) with the source and the fetch time, plus
  a **place of the day** chosen deterministically from the same data.
- **Live tours.** IRL streams from OpenVibe.Live's public stream list, and recent IRL VODs and clips, with a city
  when the public title or tags name one. Tours reads the public list; it never follows, chats or writes.
- **Stays.** Active rentals from OpenVibe.Rent's public listings for the city. Tours never takes a payment.
- **Self-guided routes.** Ordered stops on a map (MapLibre + OpenStreetMap tiles, with a complete SVG and list
  without JavaScript), generated from Wikivoyage's See lists, marked as generated, every stop cited. Stop audio is
  optional: a stop plays narration only from a recording shared under an open licence (CC0, public domain, CC BY,
  CC BY-SA) with its credit, source page and a full text version; the player loads nothing until pressed, then plays
  from the site that shares the file. No synthetic voice is assumed. With `TOURS_OFFLINE_ROUTES=on` (off by default) a
  route page offers **Keep this route for offline**: only when pressed, a small worker (`/routes/keep-sw.js`, scope
  `/routes/`) keeps the public page and the stops' licensed audio files on the device, says how many files it kept
  (a host that will not share a file with Tours keeps it online only, and its text version stays), and answers with
  that copy when there is no signal. **Remove from this device** drops it. The generated routes carry none today, so each
  stop says "No audio for this stop". Step-free access is on the route, not assumed: each stop shows the
  OpenStreetMap wheelchair tag of its own place (a nearby place's or a namesake's across town does not count), with the link and the fetched
  date, or "not known". No source checks the paths between stops, toilets or rest stops yet, so the page says so and
  never calls a route step-free (`server/places/route-access.js`).
- **Flights.** No flight API key in v1. The form opens the official airline-neutral search with the city pair and
  dates filled in. **No affiliate.** The Duffel/Kiwi seam is off, and a key alone does not turn it on.
- **Trips.** A signed-in person's trip: a city, dates, saved places, one route, stays, and a read-only share link.
  Group voting is v2.

## Owns

| Table | Holds | Migration |
|---|---|---|
| `tours_cities` | `cty_` + stable id, slug, name, country/ISO code, coordinates, population, Wikidata Q id, Wikivoyage title, summary, image + Commons licence, source URL, fetched time | `migrations/0001_initial.sql` |
| `tours_city_sources` | the Wikivoyage pages (city + district) a city's summary, See listings and routes come from | `0001_initial.sql` |
| `tours_places` | `plc_` + stable id, city, OSM type/id, name, `tourism=*` kind, coordinates, address, hours, wheelchair, fee, Wikidata/Wikipedia, image, source URL, fetched time | `0001_initial.sql` |
| `tours_routes` | `rte_` + stable id, city, slug, title, summary, distance, duration, stop count, generated flag, Wikivoyage source, fetched time | `0001_initial.sql` |
| `tours_route_stops` | ordered stop, optional place, cited note, coordinates, Wikivoyage URL, audio status/url | `0001_initial.sql` |
| `tours_live` | `liv_` + stable id, `stream\|vod\|clip`, Live/Media id, username, title, category, viewers, city when named, public URL, times, fetched time | `0001_initial.sql` |
| `tours_stays` | `sty_` + stable id, Rent `rnt_` id, city, title, kind, price/currency/period, neighbourhood, public URL, fetched time | `0001_initial.sql` |
| `tours_trips` | `trp_` + ULID, share slug, owner subject, title, city, dates, notes, `private\|shared`, revision | `0001_initial.sql` |
| `tours_trip_places`, `tours_trip_routes`, `tours_trip_stays` | what the person saved on the trip (cascade with it) | `0001_initial.sql` |
| `tours_job_runs` | each source job's start/finish, status, counts and error | `0001_initial.sql` |
| `account_data_events`, `telemetry_samples` | the SDK's account export/deletion receipts and request telemetry (pruned after 14 days) | `0001_initial.sql` |

## Does not own

- **Live, Rent, Media and AI** — Tours reads public Live/Rent pages. Licensed place images are copied to Media with
  the `media.object.upload` service scope; sourced place summaries use AI with `ai.run.create ai.run.read` when
  `OV_AI_INTERNAL_URL` is configured. Both keep the original source and attribution on the place page.
- **Identity and roles** — OpenVibe.Network. Tours is OAuth client `tours` (PKCE S256) and verifies session tokens
  against the Network JWKS; a person's canonical subject is `usr_…`.
- **OpenStreetMap, Wikivoyage, Wikidata, Commons** — external open data, cached in Tours' own tables with the source
  URL and the time fetched; never scraped past their terms.
- **Events, host and database** — OpenVibe.Events, OpenVibe.Host.

## Sources, licences and fetch times

| Source | Used for | Licence / terms | Kept |
|---|---|---|---|
| OpenStreetMap via Overpass | places (`tourism=*`) | ODbL 1.0; contact User-Agent, per-host pacing, one bounded `around:` query, no bulk download | OSM object URL, fetched time |
| Wikivoyage | city summary, See listings, route stops | CC BY-SA 4.0; the page URL on every city and stop | page URL, fetched time |
| Wikidata | coordinates, population, country, English Wikivoyage sitelink | CC0 | Q id, fetched time |
| Wikimedia Commons and Openverse | place and city images with licence/credit | CC BY, CC BY-SA, CC0 or public domain; no NC/ND | source URL, credit, licence, Media thumbnail |
| OpenVibe.Live | live IRL streams, VODs, clips | public API; read-only | item URL, fetched time |
| OpenVibe.Rent | stays | public listings; read-only | listing URL, fetched time |

OpenVibe.AI may summarize the cited place description for “Why go”; the page labels this as an AI summary and links
the source. If the AI call is unavailable, the sourced description remains. Route audio is optional, sourced work
(see Self-guided routes), not a speech provider Tours is waiting on.

## Jobs

Each source has its own job in `server/jobs/`, and each writes a receipt in `tours_job_runs` (status, counts, error).
They are off under `TOURS_DRILL`; production starts them after listen and refreshes on their own interval.

| Job | Fills | Default interval | Env |
|---|---|---|---|
| `cities` | 100 cities, their Wikidata/Commons image and Wikivoyage page + See lists | 24 h | `TOURS_CITIES_INTERVAL_MS`, `TOURS_CITY_LIMIT`, `TOURS_WIKIVOYAGE_DISTRICTS` |
| `places` | Wikivoyage See places for every city, then Overpass `tourism=*` for the 10 cities whose OSM data is oldest | 7 d | `TOURS_PLACES_INTERVAL_MS`, `TOURS_OSM_RADIUS_M`, `TOURS_OSM_MAX_PER_CITY`, `TOURS_OSM_CITIES_PER_RUN` |
| `routes` | up to two cited self-guided routes per city from the See lists | 7 d | `TOURS_ROUTES_INTERVAL_MS` |
| `live` | IRL streams now, recent IRL VODs/clips | 2 min | `TOURS_LIVE_INTERVAL_MS` |
| `stays` | Rent listings for the city | 6 h | `TOURS_STAYS_INTERVAL_MS` |

`npm run seed` runs them outside the server; the first run's counts are in the report and in `tours_job_runs`.
The first local seed (2026-10-31) stored **100 cities**, **2,714 places** (2,406 Wikivoyage + 308 OpenStreetMap across
10 cities), **180 routes / 1,239 cited stops** (96 cities), **23 IRL VODs + 1 clip**, and **0 stays** (Rent had no
active listing; the shelf says so). Live had no stream at that moment.
A failed source leaves the previous rows alone and is reported honestly; a city with fewer than four cited stops
with coordinates gets no invented route.

## Offline reading

With `TOURS_OFFLINE=on`, `public/js/tours.js` registers `/tours-offline-sw.js` (scope `/`). The worker keeps the
public copy of each city, place and route page a reader opens (and its content-hashed files) on their device, up to
60 pages, saved after the page has answered. The network always goes first; only when it fails or the site answers
5xx does the saved copy answer, with a line that says so and a Try again link. A 404 or 410 drops the saved copy, so a
withdrawn route is not shown offline. A page drawn for a signed-in person is private and is never kept; trips, sign-in and the API are
never touched. Off by default: with the switch off the route is gone, and `tours.js` unregisters the worker and drops
its caches; a worker still in an open tab sees a page without the switch, keeps nothing, drops the copies and
unregisters itself. The newest answer wins: a copy still being read when the site says the page is gone is not saved,
and switching off (a page without the switch, or `tours.js` telling the worker to forget) ends every save still under way.
With `TOURS_OFFLINE_ROUTES` on as well, the two workers keep their own caches and each switch's clean-up drops only its
own worker and caches (whether or not a registration is still listed). Once a person keeps a route on a device, the
narrower route worker (scope `/routes/`) answers for route detail pages there, so the reading worker no longer
saves those pages on that device. City, place and list pages stay with the reading worker.

## API

Everything is JSON under `/api/v1`; errors are `application/problem+json` with a stable code. A person is the
`tours_at` session cookie or `Authorization: Bearer <Network user token>`, verified offline with the Network JWKS.
A write made with the session cookie must come from `https://openvibe.tours` (`403 tours.cross_site`). No route
needs a service token.

| Route | What it does |
|---|---|
| `GET /api/v1/cities?limit=&offset=&q=` | the top cities, population first, with place/route counts |
| `GET /api/v1/cities/:slug` | one city with its places, routes, live tours and stays |
| `GET /api/v1/places/:id` | one place and the routes it is on |
| `GET /api/v1/routes/:id` | one route with its ordered, cited stops |
| `GET /api/v1/live` | IRL tours now, recent IRL VODs and clips |
| `GET /api/v1/openapi.json` | the OpenAPI 3.1 document |
| `GET /api/v1/trips` | the signed-in person's trips |
| `POST /api/v1/trips` | create `{ title, city_slug, starts_on, ends_on, notes?, visibility? }` |
| `GET /api/v1/trips/:slug` | own trip, or one shared with you |
| `PATCH /api/v1/trips/:slug` | edit title, city, dates, notes or visibility; send `revision` to get `409` instead of overwriting a newer edit |
| `DELETE /api/v1/trips/:slug` | delete the trip (204) |
| `POST /api/v1/trips/:slug/places` | save a place `{ place_id, note? }` |
| `DELETE /api/v1/trips/:slug/places/:placeId` | remove it |
| `POST /api/v1/trips/:slug/route` | set/clear the route `{ route_id }` (must be in the trip's city) |
| `POST /api/v1/trips/:slug/stays` | add a stay `{ stay_id }` |
| `DELETE /api/v1/trips/:slug/stays/:stayId` | remove it |
| `POST /api/v1/trips/:slug/media` | with the diary on: put your Media photo or clip on a stop `{ place_id, media_url, caption?, shared? }` |
| `PATCH /api/v1/trips/:slug/media/:id` | share or unshare your entry `{ shared }` |
| `DELETE /api/v1/trips/:slug/media/:id` | take it off the trip (its author or the trip's owner) |

Validation refusals are `400 tours.invalid` or `400 tours.trip.invalid`; other codes: `tours.sign_in_required`,
`tours.person_required`, `tours.cross_site`, `tours.city_not_found`, `tours.place_not_found`,
`tours.route_not_found`, `tours.trip_not_found`, `tours.trip_owner`, `tours.rate_limited`.

## Pages

Server-rendered through the OpenVibe Frame (`openvibe-shared/shell`) and the room kit, readable without JavaScript.
Public pages are `public, max-age=60` with `Vary: Cookie`; a page drawn for a signed-in person or a private trip is
`private, no-store`; a shared trip is public and read-only. Ids and classes start with `tr-`.

| Page | What it is |
|---|---|
| `/` | the room: hero, live tours now, place of the day, top cities, routes, stays, scenes, FAQ, developers |
| `/cities` | the catalogue with a search box |
| `/city/:slug` | summary, image licence, places, routes, live, stays and a trip/ flight start |
| `/place/:id` | a place, its facts, OSM link, source, routes it is on, and save-to-trip |
| `/routes`, `/routes/:id` | the route list; one route with its map, stops, citations and audio note |
| `/live`, `/stays` | IRL tours now/VODs/clips; Rent stays with add-to-trip |
| `/flights` | the form that links the official airline-neutral search; the provider note |
| `/trips`, `/trips/new`, `/trips/:slug` | a person's trips; create; view/edit/share/delete |
| `/developers` | the API table, OpenAPI link, sources and job receipts |
| `/robots.txt`, `/sitemap.xml`, `/llms.txt`, `/llms-full.txt` | discovery; trips and the API are excluded |

The route map is MapLibre + OSM raster tiles from a CDN, loaded only on a route page; the same page always has the
numbered SVG map and every stop in text. `public/css/tours.css` is a working layout, not the final design: the
orchestrator designs every page.

## Sign-in, trips and privacy

A trip belongs to one Network `usr_…` subject. Only the owner can change it; a shared trip is readable by anyone
with the link and editable only by the owner; a private trip is a 404 to anyone else. The share slug is random, not
sequential. Account export returns the person's trips; account deletion erases the trips and everything saved on
them (`server/identity/account-data.js`). No table holds a token, and `/auth/me` never returns one.

The trip diary puts a traveler's own Media photo (`/o/<id>`) or clip (`/c/<id>`) on a stop. It is off unless
`TOURS_DIARY` is set **and** `OV_MEDIA_INTERNAL_URL` names Media's loopback object lookup
(`POST /internal/objects/lookup`, Tours' service token with `media.object.lookup`; `server/diary-media.js`), which
Media does not serve yet. Tours keeps only the Media id. An item goes on a trip, or is shown to others there, only
while Media itself answers that it is that type, owned by the entry's author, and open to anyone with the link. Media is
asked only after Tours has decided the person may act on that trip and stop. An entry is private to its author until
they share it; sharing takes a trip they can edit, while making it private or taking it off stays theirs even after they lose the trip; a share decided before a newer unshare or removal never lands. A shared entry is visible only to people
who can already open the trip, so sharing an entry never makes a private trip public. When Media says an item is
withdrawn, its entry stops being shared and stays private to its author; when Media does not answer, others' entries are
left out of that answer (`diary_incomplete`) and nothing is changed. A read is checked again after Media answers, so an entry made private or taken off meanwhile is not shown, and Media's no about an older state never undoes a newer share; a second Share sent beside the first answers that it is shared. Two people's entries of the same item are separate.
Taking an entry off the trip, or the stop it is on, removes it for everyone at once. Account export and deletion
cover the person's entries (`trip-diary.json`).

With the diary on, the trip page shows each entry under its place and works without JavaScript: an editor of the trip
adds one with the "Add a photo or clip" form (private unless they tick Share), its author switches it with Share /
Make private, and its author or the trip's owner takes it off (`POST /trips/:slug/diary`, `…/diary/:id/share`,
`…/diary/:id/remove`; the rules are one module, `server/diary.js`, shared with the API). A form about an entry that is
not there (the second of two Take off clicks) lands on the trip page with "That photo or clip is not on this trip." A page that shows an entry is
never publicly cached.

Request analytics (`forService` from openvibe-sdk) is off until `ANALYTICS_INGEST_URL` and a 32-byte
`ANALYTICS_VISITOR_KEY` are set, and always off under `TOURS_DRILL`. It sends route templates, never a raw address,
and names no account.

## Run and test

```sh
npm install --include=dev
npm test                    # PGlite, fixtures, no network; 10 files
npm run test:pg             # the same through PostgreSQL + PgBouncer
npm run seed                # the real sources into data/pglite (development)
TOURS_CITY_LIMIT=10 npm run seed
npm start                   # PORT 5170, loopback; DATABASE_URL or embedded PGlite in development
```

The tests cover the migration and its constraints; every source parser and job against fixture sources (including
the Commons licence, OSM User-Agent, stable ids and idempotent reruns); the flights URL and no-affiliate rule; the
accent's AA contrast in both themes; every API route and its refusals; the full trip CRUD and sharing rules; pages
and their TouristTrip/TouristAttraction JSON-LD; sign-in with PKCE and session rules; and discovery.

## Deploy

`deploy/systemd/openvibe-tours.service` and `deploy/nginx/openvibe.tours.conf` are Meme's files with the names and
port changed (5170, `/etc/openvibe/tours.env`, `/opt/openvibe.tours`); the forms zone covers `/trips`. The
`.gitignore` is Meme's exact file. Not deployed by this change: the orchestrator creates the repo, the Contracts
manifest, the Network client and the host.

## Accent

Room id `tours` in `openvibe-shared/rooms`: dark `#F98942` on `#0B0D12` is **8.04:1** and light `#AA3900` on white is
**6.37:1** — AA in both themes (tested in `test/accent.test.js`).

## License

AGPL-3.0-only. See [LICENSE](LICENSE).

<!-- versions:start -->
- openvibe-contracts: v0.525.0
- openvibe-sdk: v0.272.0
- openvibe-shared: v4.598.0
- openvibe-publishing: v1.18.0
<!-- versions:end -->
