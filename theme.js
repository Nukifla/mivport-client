// Themes. Each one is a different map, not just different colors: its own
// basemap (an OpenFreeMap vector style restyled here, maybe over imagery), label
// font, seamark treatment, POI palette and app chrome.
//
//   Coastal      clean land, a chart's sea (OpenFreeMap Liberty, restyled)
//   Coastal Dark the same, dark
//   Chart        a paper nautical chart (OpenFreeMap Positron, restyled)
//   Satellite HD Esri World Imagery with labels and roads on top
//   Coastal Square, Chart Square: the same maps, square-cornered chrome
//
// With nothing chosen yet, it is Coastal Square.
//
// The choice is kept in localStorage under `mivport.theme`. The resolved theme is
// applied as `data-theme="<id>"` on <html>; a tiny inline script in
// index.html does the same before first paint, so there is no flash.
// style.css has the chrome and POI colors per theme ([data-theme=…] blocks);
// this module has the ids, labels, which ones are dark, and each map below.
// map.js turns a theme's `map` into a MapLibre style.

/** Mix two #rrggbb colors: t = 0 gives a, 1 gives b. */
export function mix(a, b, t) {
  const n = c => [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16));
  const [x, y] = [n(a), n(b)];
  return '#' + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('');
}

// Basemap sources.
// Esri World Imagery: sub-meter aerial and satellite imagery.
const ESRI_TILES = {
  kind: 'raster', tileSize: 256, maxzoom: 19,
  tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
  attribution: 'Imagery: <a href="https://www.esri.com" target="_blank">Esri</a>, Vantor, Earthstar Geographics, and the GIS User Community',
};

/** Label fonts. `local`: mivnav's chart font from fonts/; `ofm`: the Noto
 * Sans that OpenFreeMap's own styles use, from its glyph server. */
const TERMES = { glyphs: 'local', chart: true };
const NOTO = { glyphs: 'ofm' };
/** Noto Sans for land, Termes italic for water names, all from fonts/. */
const COASTAL = { glyphs: 'local', chartWater: true };

/**
 * Theme metadata.
 *
 * `map.base`: the OpenFreeMap style name whose layers map.js recolors by role with `pal` (a role set to null is dropped;
 * see roleOf in map.js for the roles). `fonts`, `label` (halo width,
 * uppercase/letter spacing), `coast` (a chart's coastline, shallow-water
 * band and optional land-side tint), `underlay` (raster under the vector layers).
 *
 * `seamarks`: the OpenSeaMap overlay's opacity, brightness-max, saturation,
 * contrast; `red` = recolored to red ink in the browser.
 *
 * `swatch`: colors for the theme card's mini map (land, water, park,
 * road, major road, label).
 */
export const THEMES = [
  // Streets meets Chart: a clean street map with a chart's sea.
  { id: 'coastal', label: 'Coastal', dark: false, note: 'Clean streets, a chart\'s sea',
    map: { base: 'liberty', fonts: COASTAL, label: { halo: 1.6 },
      coast: { line: '#4f6b84', band: '#a9cdec', land: '#ebe1c6' },
      pal: {
        land: '#f7f4ec', urban: '#efebe2', park: '#dce9cf', wood: '#e6eedb', grass: '#eaf1e0', sand: '#f3ead0',
        ice: '#f6f9fb', landuse: '#f1ede5', water: '#dcebf7', waterLine: '#b9d6ee', aeroway: '#ebecef',
        building: '#ebe5d9', buildingLine: '#dad2c2', rail: '#c9cdd2', path: '#ffffff',
        minor: '#ffffff', minorCase: '#e0e0e0', secondary: '#ffffff', secondaryCase: '#d4d6d9',
        trunk: '#fff4d1', trunkCase: '#e3cf94', motorway: '#fbdf9c', motorwayCase: '#dcb35a',
        boundary: '#a8a3b0', waterLabel: '#2d5b85', roadLabel: '#63676c', placeLabel: '#2b2f33',
        placeMinor: '#4a4f55', regionLabel: '#74787e', halo: '#ffffff', waterHalo: '#dcebf7d9', shield: false,
      } },
    seamarks: { opacity: 1, brightness: 1, saturation: 0 },
    swatch: { land: '#f7f4ec', water: '#dcebf7', band: '#a9cdec', park: '#dce9cf', road: '#ffffff', major: '#fbdf9c', label: '#2b2f33' } },

  // Coastal at night: dark land, a deep chart-blue sea, a lit coastline.
  { id: 'coastal-dark', label: 'Coastal Dark', dark: true, note: 'The same, dark',
    map: { base: 'liberty', fonts: COASTAL, label: { halo: 1.4 },
      coast: { line: '#7fa6c8', band: '#1a3550', land: '#25282b' },
      pal: {
        land: '#1c1f23', urban: '#22262b', park: '#1e2b24', wood: '#1f2924', grass: '#202a25', sand: '#2a2924',
        ice: '#2a2f36', landuse: '#202428', water: '#0e1f31', waterLine: '#1e3a57', aeroway: '#272b31',
        building: '#282c32', buildingLine: '#33383f', rail: '#3d434b', path: '#363c44',
        minor: '#363c44', minorCase: '#26292e', secondary: '#454c56', secondaryCase: '#2b2f35',
        trunk: '#565d69', trunkCase: '#2e3238', motorway: '#86714a', motorwayCase: '#4b4130',
        boundary: '#6b7280', waterLabel: '#8fb6da', roadLabel: '#9aa0a6', placeLabel: '#dde1e6',
        placeMinor: '#aab0b7', regionLabel: '#8c9198', halo: '#1c1f23', waterHalo: '#0e1f31d9', shield: false,
      } },
    seamarks: { opacity: 0.85, brightness: 0.85, saturation: -0.1 },
    swatch: { land: '#1c1f23', water: '#0e1f31', band: '#1a3550', park: '#1e2b24', road: '#363c44', major: '#86714a', label: '#dde1e6' } },

  // Colors after mivnav's Paper themes (paper2.json, modern-paper-2.json).
  { id: 'chart', label: 'Chart', dark: false, note: 'A paper nautical chart',
    map: { base: 'positron', fonts: TERMES, label: { halo: 1.4 },
      coast: { line: '#2b2b2b', band: '#a5cae8' },
      pal: {
        land: '#f2e7c8', urban: '#ecdcb4', park: '#e4dfb4', wood: '#e4dfb4', grass: null, sand: '#efe2b8', ice: '#f4f0e4',
        landuse: '#ecdcb4', water: '#e4f0fa', waterLine: '#9cc4e4', aeroway: '#e6d9b4',
        building: '#e0cc9c', buildingLine: '#be965f', rail: '#8c8c87', path: null,
        minor: '#e2d5b6', minorCase: null, secondary: '#d6c5a0', secondaryCase: null,
        trunk: '#c3a878', trunkCase: null, motorway: '#b39260', motorwayCase: null,
        boundary: '#9a8f74', waterLabel: '#2c4f6e', roadLabel: '#6a5a44', placeLabel: '#141414',
        placeMinor: '#2a2a2a', regionLabel: '#5a5040', halo: '#f8f0dcd9', waterHalo: '#e4f0fad9',
      } },
    seamarks: { opacity: 0.95, brightness: 1, saturation: 0 },
    swatch: { land: '#f2e7c8', water: '#e4f0fa', band: '#a5cae8', park: '#e4dfb4', road: '#d0bd96', major: '#b39260', label: '#141414' } },

  { id: 'satellite-hd', label: 'Satellite HD', dark: true, note: 'Sharp aerial imagery with labels',
    map: { base: 'liberty', fonts: NOTO, underlay: ESRI_TILES, label: { halo: 1.5 },
      pal: {
        land: '#1b2a1e', urban: null, park: null, wood: null, grass: null, sand: null, ice: null, landuse: null,
        water: null, waterLine: null, aeroway: null, building: null, buildingLine: null, rail: null, path: null,
        minor: '#ffffff40', minorCase: null, secondary: '#ffffff66', secondaryCase: null,
        trunk: '#ffe08a99', trunkCase: null, motorway: '#ffc94dbf', motorwayCase: null,
        boundary: '#ffffffaa', waterLabel: '#bfe3ff', roadLabel: '#f1f1f1', placeLabel: '#ffffff',
        placeMinor: '#f4f4f4', regionLabel: '#e8e8e8', halo: '#000000c0', waterHalo: '#00000099', shield: false,
      } },
    seamarks: { opacity: 1, brightness: 1, saturation: 0.1 },
    swatch: { land: '#46523a', water: '#0d2a3a', park: '#2e4424', road: '#d8d2c0', major: '#ffc94d', label: '#ffffff', photo: true } },
];

// Square-cornered variants: the same map, only the chrome changes (style.css).
for (const [id, label] of [['coastal', 'Coastal Square'], ['chart', 'Chart Square']]) {
  const base = THEMES.find(t => t.id === id);
  THEMES.splice(THEMES.indexOf(base) + 1, 0, { ...base, id: `${id}-square`, label, note: `${base.label} with square corners` });
}

/** The THEMES entry for an id (default: the theme shown now). */
export function themeInfo(id = resolvedTheme()) { return THEMES.find(t => t.id === id); }

const KEY = 'mivport.theme';
const IDS = THEMES.map(t => t.id);
/** Earlier theme ids, mapped to the nearest current one. Keep in step with
 * the inline script in index.html. */
export const LEGACY = {
  light: 'coastal', day: 'coastal', osm: 'coastal', streets: 'coastal',
  dark: 'coastal-dark', dusk: 'coastal-dark', graphite: 'coastal-dark', 'streets-dark': 'coastal-dark',
  night: 'coastal-dark', blueprint: 'coastal-dark',
  paper: 'chart', sunset: 'chart', vintage: 'chart', heritage: 'chart', satellite: 'satellite-hd',
};
const DEFAULT = 'coastal-square';

const listeners = new Set();

function normalize(t) { t = LEGACY[t] ?? t; return IDS.includes(t) ? t : null; }

/** The stored id, or null if none (then DEFAULT). */
function read() {
  try {
    const raw = localStorage.getItem(KEY);
    const t = normalize(raw);
    // Store the migrated id, so old ids go away.
    if (raw && raw !== t) { if (t) localStorage.setItem(KEY, t); else localStorage.removeItem(KEY); }
    return t;
  } catch { return null; }
}

let current = read();

/** The theme shown now (a THEMES id). */
export function resolvedTheme() {
  return current ?? DEFAULT;
}
export const getTheme = resolvedTheme;

/** 'light' or 'dark', for code that only cares about that. */
export function effectiveTheme() {
  return themeInfo().dark ? 'dark' : 'light';
}

function apply() {
  const root = document.documentElement;
  root.dataset.theme = resolvedTheme();
  // Browser UI color = the theme's surface.
  const chrome = getComputedStyle(root).getPropertyValue('--chrome').trim();
  if (chrome) for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.content = chrome;
}

function emit() {
  const detail = { theme: resolvedTheme(), resolved: resolvedTheme(), effective: effectiveTheme() };
  for (const cb of listeners) {
    try { cb(detail); } catch (err) { console.error(err); }
  }
}

/** Set and store the theme (an id from THEMES; old ids still work). */
export function setTheme(t) {
  const id = normalize(t);
  if (!id) throw new Error(`unknown theme: ${t}`);
  if (id === current) return;
  current = id;
  try {
    localStorage.setItem(KEY, id);
  } catch { /* storage blocked: still apply for this page */ }
  apply();
  emit();
}

/**
 * Call cb({theme, resolved, effective}) whenever the theme changes: on
 * setTheme, and on an OS scheme change while nothing is chosen.
 * Returns an unsubscribe function.
 */
export function onThemeChange(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

// Another tab changed the theme.
addEventListener('storage', e => {
  if (e.key !== KEY && e.key !== null) return;
  const t = read();
  if (t === current) return;
  current = t;
  apply();
  emit();
});

apply();
