// Service worker for the mivport client (registered by pwa.js).
//
// What it handles, and how (anything else, it leaves to the network):
//   app shell (index.html, the JS modules, style.css, manifest, icons):
//     pre-cached on install; network first, the cache when offline, so a
//     change shows on the next reload;
//   MapLibre from unpkg (versioned URLs): pre-cached, cache first;
//   glyph PBFs in fonts/: cache first, at most FONT_MAX entries;
//   basemap styles and TileJSON: network first, the cache when offline;
//   sprites and glyphs from OpenFreeMap: cache first;
//   map tiles (OpenFreeMap vector tiles, OpenSeaMap seamarks, EOx and Esri
//   imagery): cache first for up to TILE_AGE, then from the network (the
//   old copy when that fails), at most TILE_MAX entries, oldest out first.
//   Only tiles you looked at are kept; nothing is fetched ahead.
// Never: the API (its origin, also when it is ours, and any /v1/ or
// /exports/ path), requests with credentials, and anything but GET.

const VERSION = '2026-12-26.1';
const SHELL = `mivport-shell-${VERSION}`;
const LIBS = 'mivport-libs-1';
const FONTS = 'mivport-fonts-1';
const MAPS = 'mivport-maps-1';    // basemap styles, TileJSON, sprites, OFM glyphs
const TILES = 'mivport-tiles-1';
const CACHES = [SHELL, LIBS, FONTS, MAPS, TILES];

const FONT_MAX = 400;
const MAPS_MAX = 600;
const TILE_MAX = 4000;
const TILE_AGE = 14 * 24 * 3600 * 1000;
const STAMP = 'x-mivport-cached-at';

const SHELL_FILES = [
  './', 'index.html', 'style.css', 'manifest.webmanifest',
  'app.js', 'api.js', 'form.js', 'icons.js', 'map.js', 'theme.js', 'sheet.js', 'phone.js', 'pwa.js', 'search.js', 'photo.js', 'measure.js',
  'mod.html', 'mod.js',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/apple-touch-icon.png',
];
const LIB_FILES = [
  'https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.js',
  'https://unpkg.com/maplibre-gl@5.24.0/dist/maplibre-gl.css',
];
const TILE_HOSTS = ['tiles.openseamap.org', 'server.arcgisonline.com'];

let apiOrigin = 'http://localhost:8080';

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const shell = await caches.open(SHELL);
    // One by one: a file that is missing (or a CDN hiccup) doesn't stop the rest.
    await Promise.all(SHELL_FILES.map(f => shell.add(new Request(f, { cache: 'reload' })).catch(() => {})));
    const libs = await caches.open(LIBS);
    await Promise.all(LIB_FILES.map(async u => {
      if (await libs.match(u)) return;
      const res = await fetch(u, { mode: 'cors' }).catch(() => null);
      if (res?.ok) await libs.put(u, res);
    }));
  })());
  // No skipWaiting here: a new version waits until the page says "reload"
  // (pwa.js), except the very first one, which has nothing to wait for.
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if ((k.startsWith('mivport-') || k.startsWith('poi-')) && !CACHES.includes(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  const m = event.data ?? {};
  if (m.type === 'skip-waiting') self.skipWaiting();
  if (m.type === 'api' && typeof m.base === 'string') {
    try { apiOrigin = new URL(m.base).origin; } catch { /* keep the old one */ }
  }
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET' || req.headers.has('authorization')) return;
  const url = new URL(req.url);
  // The API may share our origin; then its paths tell it apart.
  if ((url.origin === apiOrigin && url.origin !== self.location.origin) || /^\/(.*\/)?(v1|exports|media)\//.test(url.pathname) || /^\/(device|verify|reset|openapi\.yaml|(privacy|terms|developers)\.html)$/.test(url.pathname)) return;
  const route = routeOf(req, url);
  if (route) event.respondWith(route());
});

function routeOf(req, url) {
  const scope = new URL(self.registration.scope);
  if (url.origin === scope.origin) {
    if (!url.pathname.startsWith(scope.pathname)) return null;
    const path = url.pathname.slice(scope.pathname.length);
    if (req.mode === 'navigate') return () => networkFirst(req, SHELL, new Request('./'));
    if (path.startsWith('fonts/') && path.endsWith('.pbf')) return () => cacheFirst(req, FONTS, FONT_MAX);
    if (/^(icons\/[\w.-]+|[\w.-]+\.(js|css|html|webmanifest|svg|png))$/.test(path) || path === '')
      return () => networkFirst(req, SHELL, new Request(url.pathname)); // query strings don't make another copy
    return null;
  }
  if (url.hostname === 'unpkg.com' && /^\/maplibre-gl@[\d.]+\//.test(url.pathname)) return () => cacheFirst(req, LIBS);
  if (url.hostname === 'tiles.openfreemap.org') {
    if (/\.pbf$/.test(url.pathname) && !url.pathname.startsWith('/fonts/')) return () => tile(req);
    if (url.pathname.startsWith('/fonts/') || url.pathname.startsWith('/sprites/')) return () => cacheFirst(req, MAPS, MAPS_MAX);
    return () => networkFirst(req, MAPS, req, MAPS_MAX); // styles, TileJSON
  }
  if (TILE_HOSTS.includes(url.hostname)) return () => tile(req);
  return null;
}

// ---------- strategies ----------

async function networkFirst(req, cacheName, key, max) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetch(req, { cache: 'no-cache' });
    if (res.ok && res.type !== 'opaque') { await cache.put(key, res.clone()); if (max) trim(cacheName, max); }
    return res;
  } catch (err) {
    const hit = await cache.match(key, { ignoreSearch: true }) ?? (req.mode === 'navigate' ? await cache.match('index.html') : null);
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(req, cacheName, max) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok && res.type !== 'opaque') { await cache.put(req, res.clone()); if (max) trim(cacheName, max); }
  return res;
}

// Tiles: from the cache while fresh; after that from the network, the old
// copy if that fails. Each is stamped with when it was stored.
async function tile(req) {
  const cache = await caches.open(TILES);
  const hit = await cache.match(req);
  const age = hit ? Date.now() - Number(hit.headers.get(STAMP) || 0) : Infinity;
  if (hit && age < TILE_AGE) {
    // Used again a day or more after it was stored: move it to the back of the line.
    if (age > 24 * 3600 * 1000) restamp(cache, req, hit.clone());
    return hit;
  }
  try {
    const res = await fetch(req);
    if (res.ok && res.type !== 'opaque') {
      await cache.put(req, await stamped(res.clone()));
      trim(TILES, TILE_MAX);
    }
    return res;
  } catch (err) {
    if (hit) return hit;
    throw err;
  }
}

async function stamped(res) {
  const headers = new Headers(res.headers);
  headers.set(STAMP, String(Date.now()));
  return new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers });
}

async function restamp(cache, req, res) {
  try { await cache.delete(req); await cache.put(req, await stamped(res)); } catch { /* best effort */ }
}

// Keep a cache at most `max` entries, dropping the oldest stored (keys()
// lists them in the order they were stored). Runs every 50 puts.
const puts = new Map();
async function trim(cacheName, max) {
  const n = (puts.get(cacheName) ?? 0) + 1;
  puts.set(cacheName, n);
  if (n % 50 !== 1) return;
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  for (const k of keys.slice(0, Math.max(0, keys.length - max))) await cache.delete(k);
}
