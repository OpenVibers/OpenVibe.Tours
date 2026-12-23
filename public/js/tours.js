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
 * Keep this route for offline (plan 228). Only while the server says <meta name="tours-keep-routes" content="on">
 * (TOURS_OFFLINE_ROUTES): the route page's button registers /routes/keep-sw.js when pressed, never before, and asks it
 * to keep this route or drop it. With the switch off, a worker left from before is unregistered and its caches dropped.
 */
(function () {
    var SW = '/routes/keep-sw.js';
    var SCOPE = '/routes/';
    if (!('serviceWorker' in navigator) || window.isSecureContext === false || !window.MessageChannel) return;
    var meta = document.querySelector('meta[name="tours-keep-routes"]');
    function ours(reg) {
        var w = reg && (reg.active || reg.waiting || reg.installing);
        try { return !!w && new URL(w.scriptURL).pathname === SW; } catch (e) { return false; }
    }
    if (!meta || meta.getAttribute('content') !== 'on') {
        navigator.serviceWorker.getRegistrations().then(function (regs) {
            regs.forEach(function (reg) {
                if (!ours(reg)) return;
                reg.unregister();
                if (window.caches) caches.keys().then(function (names) { names.forEach(function (n) { if (n.indexOf('tours-route-') === 0) caches.delete(n); }); });
            });
        }).catch(function () { /* nothing to undo */ });
        return;
    }
    var box = document.getElementById('tr-keep');
    if (!box) return;
    var id = box.getAttribute('data-route');
    var btn = box.querySelector('[data-keep-act]');
    var line = box.querySelector('[data-keep-status]');
    var intro = line.textContent;
    var kept = false;
    function active(reg) {
        return new Promise(function (resolve, reject) {
            if (reg.active) { resolve(reg.active); return; }
            var w = reg.installing || reg.waiting;
            if (!w) { reject(new Error('no worker')); return; }
            w.addEventListener('statechange', function () {
                if (w.state === 'activated') resolve(w);
                else if (w.state === 'redundant') reject(new Error('redundant'));
            });
        });
    }
    function ask(worker, msg) {
        return new Promise(function (resolve) {
            var ch = new MessageChannel();
            ch.port1.onmessage = function (e) { resolve(e.data || {}); };
            worker.postMessage(msg, [ch.port2]);
        });
    }
    function when(ms) {
        try { return new Date(Number(ms)).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); } catch (e) { return 'earlier'; }
    }
    function show(r) {
        btn.disabled = false;
        kept = !!r.kept;
        btn.textContent = kept ? 'Remove from this device' : 'Keep this route for offline';
        if (!kept) { line.textContent = intro; return; }
        var a = r.audio || { saved: 0, total: 0 };
        var text = 'Kept on this device on ' + when(r.keptAt) + ': the page';
        if (!a.total) text += '. No stop has audio, so there is none to save.';
        else {
            text += ' and ' + a.saved + ' of ' + a.total + ' audio ' + (a.total === 1 ? 'file' : 'files') + '.';
            if (a.saved < a.total) text += ' ' + (a.total - a.saved) + ' could not be saved: read the text version on that stop.';
        }
        line.textContent = text;
    }
    function failed(wasKept) {
        btn.disabled = false;
        line.textContent = wasKept ? 'Could not remove it. Try again.' : 'Could not save. Try again when you have signal.';
    }
    box.hidden = false;
    navigator.serviceWorker.getRegistration(SCOPE).then(function (reg) {
        if (!ours(reg)) return null;
        return active(reg).then(function (w) { return ask(w, { type: 'status', route: id }); }).then(function (r) { if (r.ok) show(r); });
    }).catch(function () { /* not kept */ });
    btn.addEventListener('click', function () {
        var wasKept = kept;
        btn.disabled = true;
        line.textContent = wasKept ? 'Removing…' : 'Saving…';
        navigator.serviceWorker.register(SW, { scope: SCOPE }).then(function (reg) {
            return active(reg).then(function (w) { return ask(w, { type: wasKept ? 'forget' : 'keep', route: id }); }).then(function (r) {
                if (!r.ok) { failed(wasKept); return; }
                show(r);
                if (wasKept && r.left === 0) reg.unregister();   // nothing kept: no worker left on the device
            });
        }).catch(function () { failed(wasKept); });
    });
}());
