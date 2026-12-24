'use strict';

/**
 * The route page's map. MapLibre + OpenStreetMap raster tiles load only when a route page is opened; without
 * JavaScript, the SVG map and every stop are already in the page. Nothing here fetches a user URL.
 */
(function () {
    function initMap() {
        var wrap = document.getElementById('tr-map');
        var mount = document.getElementById('tr-maplibre');
        if (!wrap || !mount || !window.maplibregl) return;
        var stops = [];
        try { stops = JSON.parse(wrap.getAttribute('data-stops') || '[]'); } catch (e) { stops = []; }
        if (!Array.isArray(stops) || stops.length < 2) return;
        var lats = stops.map(function (s) { return Number(s.lat); }).filter(Number.isFinite);
        var lons = stops.map(function (s) { return Number(s.lon); }).filter(Number.isFinite);
        if (!lats.length || !lons.length) return;
        var center = [(Math.min.apply(null, lons) + Math.max.apply(null, lons)) / 2, (Math.min.apply(null, lats) + Math.max.apply(null, lats)) / 2];
        mount.hidden = false;
        var map;
        try {
            map = new window.maplibregl.Map({
                container: mount,
                style: {
                    version: 8,
                    sources: { osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 19, attribution: '© OpenStreetMap contributors' } },
                    layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
                },
                center: center,
                zoom: 13,
                attributionControl: true,
            });
        } catch (e) { mount.hidden = true; return; }
        map.addControl(new window.maplibregl.NavigationControl({ showCompass: false }), 'top-right');
        var bounds = new window.maplibregl.LngLatBounds();
        stops.forEach(function (s) {
            var lat = Number(s.lat); var lon = Number(s.lon);
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
            var el = document.createElement('div');
            el.className = 'tr-map-pin';
            el.textContent = String(s.n || '');
            new window.maplibregl.Marker({ element: el }).setLngLat([lon, lat]).setPopup(new window.maplibregl.Popup({ offset: 18 }).setText(String(s.title || ''))).addTo(map);
            bounds.extend([lon, lat]);
        });
        try { map.fitBounds(bounds, { padding: 42, maxZoom: 15, duration: 0 }); } catch (e) { /* the centre is set */ }
        map.on('load', function () {
            // The walk itself: a dashed line through the stops in order, under the numbered pins (2026-11-01).
            var coords = stops.map(function (s) { return [Number(s.lon), Number(s.lat)]; }).filter(function (c) { return Number.isFinite(c[0]) && Number.isFinite(c[1]); });
            if (coords.length > 1) {
                try {
                    var accent = (getComputedStyle(document.documentElement).getPropertyValue('--room-accent') || '').trim() || '#F98942';
                    map.addSource('tr-walk', { type: 'geojson', data: { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coords } } });
                    map.addLayer({ id: 'tr-walk', type: 'line', source: 'tr-walk', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': accent, 'line-width': 4, 'line-opacity': 0.85, 'line-dasharray': [1.2, 1.6] } });
                } catch (e) { /* the pins alone still show the route */ }
            }
            var fallback = document.getElementById('tr-map-fallback');
            if (fallback) fallback.classList.add('tr-map-fallback-out');
        });
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initMap);
    else initMap();
}());

/**
 * Offline reading (plan 215). The server says <meta name="tours-offline" content="on"> only while TOURS_OFFLINE is on:
 * then the worker is registered after the load and keeps this page too (the first one, read before it ran). Otherwise a worker left from before is
 * unregistered and its saved pages are dropped, so turning the switch off takes it away everywhere.
 */
(function () {
    var SW = '/tours-offline-sw.js';
    if (!('serviceWorker' in navigator) || window.isSecureContext === false) return;
    var meta = document.querySelector('meta[name="tours-offline"]');
    var on = !!meta && meta.getAttribute('content') === 'on';
    var wasControlled = !!navigator.serviceWorker.controller;   // a page the worker already saw needs no second fetch
    function ours(reg) {
        var w = reg && (reg.active || reg.waiting || reg.installing);
        try { return !!w && new URL(w.scriptURL).pathname === SW; } catch (e) { return false; }
    }
    function start() {
        if (on) {
            navigator.serviceWorker.register(SW, { scope: '/' }).then(function () { return navigator.serviceWorker.ready; }).then(function (reg) {
                if (!wasControlled && ours(reg) && reg.active) reg.active.postMessage({ type: 'keep', url: location.pathname + location.search });
            }).catch(function () { /* no worker: the pages still work online */ });
            return;
        }
        // The copies go whether or not a registration is still listed: an unregistered worker keeps controlling the
        // tab it was in, and what it saved after the last clean-up has no registration left to find it by.
        // The worker is told first, so a copy it is still saving (in this tab or another) is not put back afterwards.
        function forget(w) {
            try { if (w && new URL(w.scriptURL).pathname === SW && typeof w.postMessage === 'function') w.postMessage({ type: 'forget' }); } catch (e) { /* gone */ }
        }
        forget(navigator.serviceWorker.controller);
        if (window.caches) ['tours-offline-pages-v1', 'tours-offline-files-v1'].forEach(function (n) { caches.delete(n).catch(function () { /* none */ }); });
        navigator.serviceWorker.getRegistrations().then(function (regs) {
            regs.forEach(function (reg) {
                if (!ours(reg)) return;
                forget(reg.active);
                reg.unregister();
            });
        }).catch(function () { /* nothing to undo */ });
    }
    if (document.readyState === 'complete') start();
    else window.addEventListener('load', start, { once: true });
}());
