// The map: MapLibre GL JS (the global `maplibregl`, 5.24.0 from unpkg, see
// index.html). Everything that talks to MapLibre is in this module; app.js
// passes plain {lat, lng} objects and GeoJSON features.
//
// Layers, bottom to top:
//   - the theme's basemap (theme.js `map`): an OpenFreeMap vector style
//     (Liberty or Positron) restyled by layer role, without its own POIs,
//     optionally over a raster (Satellite), with a chart's coastline and
//     shallow-water band;
//   - OpenSeaMap seamarks (raster), dimmed per theme, or redrawn in red ink
//     in the browser for Night (the `redsea://` protocol below); can be
//     switched off in Settings (setSeamarks);
//   - places: one GeoJSON source (promoteId "id", replaced with setData),
//     and the kind glyphs at every zoom (mivnav's look: a bare Lucide glyph
//     in its group color over a halo); the selected place is a copy in a
//     source of its own (a ring and a larger glyph), so selecting does not
//     lay out every place again;
//   - your position (accuracy circle and dot);
//   - a distance measurement (measure.js): a line and its points.
// A theme change builds the whole style again and swaps it in (setStyle,
// diff: false); places, your position, a measurement and the selection
// carry over, and the glyph images are drawn again on demand. Base styles
// are fetched once.
// The "new place" pin is a DOM marker so it can be dragged.

import { glyphPath2D, glyphPathData } from './icons.js';
import { themeInfo, resolvedTheme, onThemeChange } from './theme.js';
import { phone } from './sheet.js';

const OFM = 'https://tiles.openfreemap.org/styles/';
/** mivnav's chart font, TeX Gyre Termes merged with Noto Sans Medium, as
 * MapLibre glyph PBFs in fonts/ (the directory names must match exactly).
 * Upright for land and places; italic for water names and the smallest
 * places (villages, hamlets), like a chart. */
const FONT = ['Termes Chart'], FONT_ITALIC = ['Termes Chart Italic'];
/** Noto Sans (OpenFreeMap's glyph PBFs, also in fonts/: real glyphs below
 * U+3000, stubs above, where MapLibre draws CJK with a local font anyway),
 * for a style that mixes sans labels with Termes water names (one style
 * has one glyph URL). */
const SANS = ['Noto Sans Regular'], SANS_BOLD = ['Noto Sans Bold'];
const italicLabel = (l, role) => role === 'waterLabel' || role === 'placeMinor';
const GLYPHS_URL = new URL('fonts/{fontstack}/{range}.pbf', location.href).href
  .replace('%7Bfontstack%7D', '{fontstack}').replace('%7Brange%7D', '{range}');
const SEAMARKS = 'https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png';
const SEAMARK_ATTRIBUTION = '<a href="https://www.openseamap.org" target="_blank">OpenSeaMap</a>';
/** The zoom from which each group's places show, bottom tier first (an
 * unknown group goes with 'other'). Every place of a group shows once its
 * zoom is reached: icons never hide each other, so a harbour is never
 * hidden by a neighbour; the zooms keep the map from cluttering instead.
 * A kind focus shows its kinds at every zoom. */
export const GROUP_ZOOMS = [
  ['harbour', 0], ['anchoring', 8], ['service', 10], ['facility', 12], ['shore', 13], ['other', 13],
];
const TIER = Object.fromEntries(GROUP_ZOOMS.map(([g], i) => [g, i]));
const tierOf = group => TIER[group] ?? TIER.other;
/** The zoom from which places of this group show. */
export function groupMinZoom(group) { return GROUP_ZOOMS[tierOf(group)][1]; }

const PLACES = 'places', SELECTED = 'places-sel';
const L_SEL = 'places-selected', L_ICON_TOP = 'places-icon-selected';
// One icon layer per tier, drawn harbours on top; the selected icon above all.
const tierLayer = i => `places-icon-${GROUP_ZOOMS[i][0]}`;
const TIER_LAYERS = GROUP_ZOOMS.map((_, i) => tierLayer(i));
export const PLACE_LAYERS = [L_ICON_TOP, ...TIER_LAYERS];
const ME = 'me';
const MEASURE = 'measure', L_MEASURE_PTS = 'measure-points';

const EMPTY = { type: 'FeatureCollection', features: [] };
let places = EMPTY;      // what the places source shows (kept for a style swap)
let me = EMPTY;
let measure = EMPTY;    // the measured route (setMeasure)
let measuring = null;   // {click, drag} while measuring (setMeasuring)
let meRadius = 0;      // accuracy circle radius (an expression over zoom)
let selectedId = null;
let selected = EMPTY;  // what the selection source shows: the selected place, if it is among `places`
let labelsFrom;         // the basemap's first label layer: places go under it, outside a focus
let focused = false;    // a kind focus: one kind, larger zoomed out (setFocused)
const baseStyles = new Map(); // OpenFreeMap style name -> Promise of its JSON

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

// ---------- theme colors ----------

// Marker colors come from style.css (the same tokens as the panel's kind
// chips), read for any theme through a hidden probe element.
const probe = document.createElement('i');
probe.hidden = true;
document.body.append(probe);
const cssCache = new Map();
function cssColors(theme) {
  let c = cssCache.get(theme);
  if (c) return c;
  probe.dataset.theme = theme;
  const cs = getComputedStyle(probe);
  const v = n => cs.getPropertyValue(n).trim();
  c = {
    // A group's color, read when first needed: the groups come from the
    // API's /v1/kinds; one without a --g-<group> token gets --g-other.
    group: g => (c.groups[g] ??= readVar(theme, `--g-${g}`) || readVar(theme, '--g-other') || '#5b6470'),
    groups: {},
    deleted: v('--poi-deleted') || '#8c959f',
    accent: v('--accent') || '#0284c7',
    halo: v('--poi-halo') || '#ffffffe6', // mivnav's overlay.halo
    me: v('--me') || '#1d6fe0',
    meRing: v('--me-ring') || '#ffffff',
  };
  cssCache.set(theme, c);
  return c;
}
function readVar(theme, name) {
  probe.dataset.theme = theme;
  return getComputedStyle(probe).getPropertyValue(name).trim();
}

// ---------- basemap ----------

/** An OpenFreeMap style, fetched once. */
function baseStyle(name) {
  if (!baseStyles.has(name)) {
    const p = fetch(OFM + name).then(r => {
      if (!r.ok) throw new Error(`basemap style ${name}: HTTP ${r.status}`);
      return r.json();
    });
    p.catch(() => baseStyles.delete(name)); // try again next time
    baseStyles.set(name, p);
  }
  return baseStyles.get(name);
}

// The role of an OpenMapTiles layer (Liberty's and Positron's ids), which
// picks its color from a theme's `pal` (a color, or an expression such as a
// match on the road class). 'drop' always goes; 'keep' stays as
// it is.
function roleOf(l) {
  const sl = l['source-layer'], id = l.id;
  if (l.type === 'background') return 'land';
  if (l.type === 'raster') return 'drop';          // Natural Earth relief
  if (l.type === 'fill-extrusion') return 'drop';  // 3D buildings (the map is flat)
  if (sl === 'water') return 'water';
  if (sl === 'waterway') return l.type === 'symbol' ? 'waterLabel' : 'waterLine';
  if (sl === 'water_name') return 'waterLabel';
  if (sl === 'park') return l.type === 'fill' ? 'park' : 'drop';
  if (sl === 'landcover') {
    if (/wood/.test(id)) return 'wood';
    if (/grass/.test(id)) return 'grass';
    if (/sand/.test(id)) return 'sand';
    if (/ice|glacier/.test(id)) return 'ice';
    return 'drop'; // wetland: a sprite pattern
  }
  if (sl === 'landuse') return /residential/.test(id) ? 'urban'
    : /cemetery|pitch|track/.test(id) ? 'park' : 'landuse';
  if (sl === 'building') return 'building';
  if (sl === 'boundary') return 'boundary';
  if (sl === 'place') return /country|state/.test(id) ? 'regionLabel'
    : /village|other/.test(id) ? 'placeMinor' : 'placeLabel';
  if (sl === 'aeroway') return l.type === 'fill' ? 'aeroway' : /casing/.test(id) ? 'minorCase' : 'minor';
  // The base style's own POIs (shops, marinas, fuel, transit, airports):
  // always out, our places are the only POI icons on the map.
  if (sl === 'poi' || sl === 'aerodrome_label') return 'drop';
  if (sl === 'transportation_name') return /shield/.test(id) ? 'shield' : 'roadLabel';
  if (sl === 'transportation') {
    if (l.type === 'fill') return /pier/.test(id) ? 'land' : 'drop';  // piers; pedestrian areas (a pattern)
    if (l.type === 'symbol') return 'keep';                          // one-way arrows
    if (/pier/.test(id)) return 'land';
    if (/dashline/.test(id)) return 'land';
    if (/rail/.test(id)) return 'rail';
    if (/path|pedestrian/.test(id)) return /casing/.test(id) ? 'minorCase' : 'path';
    const c = /casing/.test(id) ? 'Case' : '';
    if (/motorway/.test(id)) return 'motorway' + c;
    if (/trunk|major/.test(id)) return 'trunk' + c;
    if (/secondary|tertiary|link/.test(id)) return 'secondary' + c;
    return 'minor' + c;
  }
  return 'keep';
}

// Paint properties that make a layer take its palette color. A role whose
// color is null (or missing) drops the layer.
function rolePaint(l, role, t) {
  const pal = t.map.pal, lab = t.map.label ?? {};
  const c = pal[role];
  switch (l.type) {
    case 'background': return { 'background-color': c };
    case 'fill': return role === 'building'
      ? { 'fill-color': c, 'fill-outline-color': pal.buildingLine ?? c, 'fill-opacity': 1 }
      : { 'fill-color': c, 'fill-outline-color': c, 'fill-opacity': 1 };
    case 'line': return { 'line-color': c, ...(role === 'boundary' ? { 'line-opacity': 1 } : {}) };
    case 'symbol': return {
      'text-color': c,
      'text-halo-color': role === 'waterLabel' ? pal.waterHalo ?? pal.halo : pal.halo,
      'text-halo-width': lab.halo ?? 1.2, 'text-halo-blur': 0.4,
    };
    default: return {};
  }
}

const has = (pal, role) => pal[role] != null;

// The basemap's sources and layers for a theme, from its fetched
// OpenFreeMap style (null when the fetch failed: then just a background).
function basemap(t, base) {
  const m = t.map;
  const style = base ? structuredClone(base)
    : { sources: {}, layers: [{ id: 'background', type: 'background', paint: {} }] };
  // Termes from fonts/, or keep the style's own Noto Sans from OpenFreeMap.
  if (m.fonts.glyphs === 'local' || !style.glyphs) style.glyphs = GLYPHS_URL;
  const pal = m.pal;
  style.layers = style.layers.filter(l => {
    const role = roleOf(l);
    if (role === 'drop') return false;
    if (role === 'keep') return true;
    if (role === 'shield') {
      // OpenFreeMap's shield filter compares ref_length, which some roads
      // lack (a "found null" warning); check it is there first.
      if (pal.shield === true && Array.isArray(l.filter) && JSON.stringify(l.filter).includes('ref_length'))
        l.filter = ['all', ['has', 'ref_length'], l.filter];
      return pal.shield === true;
    }
    if (!has(pal, role)) return false;
    l.metadata = { ...l.metadata, role };
    if (l.layout?.['text-field']) {
      // One name: English where the data has it (seas otherwise carry a
      // "North Sea / Nordsee / …" list), else Latin script, else the local
      // name; instead of the styles' "latin \n nonlatin" pairs.
      if (JSON.stringify(l.layout['text-field']).includes('name'))
        l.layout['text-field'] = ['coalesce', ['get', 'name:en'], ['get', 'name:latin'], ['get', 'name']];
      if (m.fonts.chart) l.layout['text-font'] = italicLabel(l, role) ? FONT_ITALIC : FONT;
      else if (m.fonts.chartWater) // a chart's italic water names, sans for the rest
        l.layout['text-font'] = role === 'waterLabel' ? FONT_ITALIC
          : JSON.stringify(l.layout['text-font'] ?? '').includes('Bold') ? SANS_BOLD : SANS;
      if (m.label?.upper && role !== 'roadLabel') {
        l.layout['text-transform'] = 'uppercase';
        l.layout['text-letter-spacing'] = 0.12;
      }
    }
    // Positron's black town and village dots: the labels carry enough.
    if (sameRole(role, 'placeLabel', 'placeMinor') && l.layout?.['icon-image']) delete l.layout['icon-image'];
    delete l.paint?.['fill-pattern'];
    l.paint = { ...l.paint, ...rolePaint(l, role, t) };
    return true;
  });

  // A chart's coast: a shallow-water band just inside the water (offset to
  // the right of the ring = inward; narrow enough to stay off tile edges)
  // and a thin coastline.
  if (m.coast && base) {
    const at = style.layers.findIndex(l => l['source-layer'] === 'water') + 1;
    const w = k => ['interpolate', ['linear'], ['zoom'], 4, 1.5 * k, 8, 3 * k, 12, 5 * k, 16, 6 * k];
    style.layers.splice(at, 0,
      { id: 'coast-band', type: 'line', source: 'openmaptiles', 'source-layer': 'water',
        paint: { 'line-color': m.coast.band, 'line-width': w(1), 'line-offset': w(0.5), 'line-blur': 1.5 } },
      // Optionally a faint tint on the land side too (offset outward).
      ...(m.coast.land ? [{ id: 'coast-land', type: 'line', source: 'openmaptiles', 'source-layer': 'water',
        paint: { 'line-color': m.coast.land, 'line-width': w(0.7), 'line-offset': w(-0.35), 'line-blur': 1.5 } }] : []),
      { id: 'coastline', type: 'line', source: 'openmaptiles', 'source-layer': 'water',
        paint: { 'line-color': m.coast.line, 'line-opacity': 0.75,
          'line-width': ['interpolate', ['linear'], ['zoom'], 5, 0.4, 12, 0.8, 16, 1.1] } });
  }
  if (m.underlay) {
    style.sources.underlay = { type: 'raster', ...strip(m.underlay) };
    style.layers.splice(1, 0, { id: 'underlay', type: 'raster', source: 'underlay', paint: { 'raster-fade-duration': 150 } });
  }
  return style;
}
const sameRole = (r, ...rs) => rs.includes(r);
const strip = ({ kind, ...src }) => src;

// ---------- seamarks ----------

// Night: OpenSeaMap's tiles redrawn in red ink, in the browser. Dark ink
// becomes the brightest red, white and colored marks a dimmer one, alpha
// as it was, so nothing but red reaches the eye.
maplibregl.addProtocol('redsea', async (params, abort) => {
  const res = await fetch(params.url.replace(/^redsea:/, 'https:'), { signal: abort.signal });
  if (!res.ok) throw new Error(`seamarks: HTTP ${res.status}`);
  const img = await createImageBitmap(await res.blob());
  const canvas = new OffscreenCanvas(img.width, img.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const px = ctx.getImageData(0, 0, img.width, img.height);
  const d = px.data;
  for (let i = 0; i < d.length; i += 4) {
    const lum = (0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2]) / 255;
    const v = 1 - 0.65 * lum;
    d[i] = 200 * v; d[i + 1] = 46 * v; d[i + 2] = 30 * v;
  }
  ctx.putImageData(px, 0, 0);
  return { data: await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer() };
});

function seamarkSource(t) {
  const url = t.seamarks.red ? SEAMARKS.replace(/^https:/, 'redsea:') : SEAMARKS;
  return { type: 'raster', tiles: [url], tileSize: 256, maxzoom: 18, attribution: SEAMARK_ATTRIBUTION };
}
function seamarkPaint(t) {
  const s = t.seamarks;
  return { 'raster-opacity': s.opacity, 'raster-brightness-max': s.brightness ?? 1,
    'raster-saturation': s.saturation ?? 0, 'raster-contrast': s.contrast ?? 0, 'raster-fade-duration': 200 };
}

// Seamarks can be switched off (Settings); kept in localStorage.
let seamarksOn = (() => { try { return localStorage.getItem('mivport.seamarks') !== 'off'; } catch { return true; } })();
const seamarkLayer = t => ({ id: 'seamarks', type: 'raster', source: 'seamarks', paint: seamarkPaint(t) });

/** Whether the OpenSeaMap seamarks are shown. */
export function seamarksShown() { return seamarksOn; }

/** Show or hide the OpenSeaMap seamarks (and their attribution); remembered. */
export function setSeamarks(on) {
  seamarksOn = !!on;
  try { localStorage.setItem('mivport.seamarks', on ? 'on' : 'off'); } catch { /* private mode */ }
  if (!map.getLayer(L_SEL)) return; // the next style picks it up
  if (!on) {
    if (map.getLayer('seamarks')) map.removeLayer('seamarks');
    if (map.getSource('seamarks')) map.removeSource('seamarks');
  } else if (!map.getSource('seamarks')) {
    const t = themeInfo(window.__theme ?? resolvedTheme());
    map.addSource('seamarks', seamarkSource(t));
    map.addLayer(seamarkLayer(t), L_SEL);
  }
}

// The full style: the basemap, then our overlays.
function buildStyle(theme, base) {
  const t = themeInfo(theme);
  const style = { version: 8, ...basemap(t, base) };
  delete style.name;
  Object.assign(style.sources, {
    ...(seamarksOn ? { seamarks: seamarkSource(t) } : {}),
    // Points need no detail past zoom 14: closer in, its tiles are scaled
    // (fewer tiles to cut when zooming in).
    [PLACES]: { type: 'geojson', data: places, promoteId: 'id', maxzoom: 14 },
    [SELECTED]: { type: 'geojson', data: selected },
    [ME]: { type: 'geojson', data: me },
    [MEASURE]: { type: 'geojson', data: measure },
  });
  // Seamarks and places go under the basemap's labels (after its last
  // non-symbol layer), so place names stay readable; your position on top.
  // In a kind focus the places go above the labels instead (placesOnTop).
  const at = style.layers.findLastIndex(l => l.type !== 'symbol') + 1;
  labelsFrom = style.layers[at]?.id;
  style.layers.splice(at, 0, ...(seamarksOn ? [seamarkLayer(t)] : []));
  if (focused) style.layers.push(...placeLayers(theme));
  else style.layers.splice(at + (seamarksOn ? 1 : 0), 0, ...placeLayers(theme));
  style.layers.push(...meLayers(theme), ...measureLayers(theme));
  return style;
}

// ---------- place markers ----------

// Glyph images are made on demand (styleimagemissing) per
// theme × group × kind × state, 24 CSS px at 2x like mivnav's: the bare
// glyph in its group color over a halo, at every zoom (never dots).
//   core (ours): full color, a heavier halo and stroke;
//   osm (OSM only): lighter, the glyph partly see-through over its halo;
//   deleted: grey and dashed.
const RATIO = 2, BOX = 24, PAD = 2;
const iconId = (theme) => ['concat', `poi/${theme}/`, ['get', 'group'], '/', ['get', 'kind'], '/', ['get', 'st']];

function glyphImage(theme, group, kind, st) {
  const c = cssColors(theme);
  const color = st === 'deleted' ? c.deleted : c.group(group);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = BOX * RATIO;
  const ctx = canvas.getContext('2d');
  ctx.scale(RATIO, RATIO);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  // mivnav's poiIconImage: halo stroke 3.6px, then the glyph at 1.9px.
  const k = (BOX - 2 * PAD) / 24;
  ctx.translate(PAD, PAD);
  ctx.scale(k, k);
  const path = glyphPath2D(kind, group);
  const core = st === 'core';
  ctx.strokeStyle = c.halo;
  ctx.lineWidth = (core ? 4.4 : 3.6) / k;
  ctx.stroke(path);
  ctx.strokeStyle = color;
  ctx.lineWidth = (core ? 2.2 : 1.9) / k;
  if (st === 'osm') ctx.globalAlpha = 0.6;
  if (st === 'deleted') ctx.setLineDash([2.5 / k, 2 / k]);
  ctx.stroke(path);
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

// Icons grow with the zoom, harbours and anchorages a bit more; the
// selected one (sel) is larger still.
function iconSize(sel = false) {
  const at = base => ['*', sel ? 1.3 : 1, ['+', base, ['*', 0.05, ['get', 'rank']]]];
  // A kind focus shows one kind, so it can be drawn as large as harbours are close up.
  if (focused) return ['interpolate', ['linear'], ['zoom'], 5, at(0.8), 10, at(0.85), 13, at(0.95), 16, at(1.05)];
  return ['interpolate', ['linear'], ['zoom'], 5, at(0.5), 7, at(0.55), 10, at(0.75), 13, at(0.9), 16, at(1.05)];
}

function selectionPaint(theme) {
  const c = cssColors(theme);
  return { 'circle-color': c.accent, 'circle-stroke-color': c.accent };
}

// Icons never hide each other. Outside a focus they sit under the basemap's
// labels and both are drawn; in a focus they sit above them, and labels in
// their way give way (they are placed after the icons).
function collision() {
  return { 'icon-allow-overlap': true, 'icon-ignore-placement': !focused };
}

// Within a layer a higher key draws on top: ours over OSM's.
const sortKey = () => ['get', 'rank'];

function placeLayers(theme) {
  const icon = (id, source, filter, minzoom, sel) => ({
    id, type: 'symbol', source, ...(filter ? { filter } : {}), ...(minzoom ? { minzoom } : {}),
    layout: { 'icon-image': iconId(theme), 'icon-size': iconSize(sel), ...collision(), 'symbol-sort-key': sortKey() },
  });
  return [
    // A ring behind the selected icon.
    { id: L_SEL, type: 'circle', source: SELECTED,
      paint: { ...selectionPaint(theme), 'circle-opacity': 0.14, 'circle-stroke-width': 2, 'circle-stroke-opacity': 0.9,
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, 12, 10, 14, 13, 17, 16, 19],
        'circle-pitch-alignment': 'map' } },
    // Bottom tier first, so harbours draw on top.
    ...GROUP_ZOOMS.map((_, i) => i).reverse().map(i =>
      icon(tierLayer(i), PLACES, ['==', ['get', 'tier'], i], focused ? 0 : GROUP_ZOOMS[i][1])),
    icon(L_ICON_TOP, SELECTED, null, 0, true),
  ];
}

/** Show these places (GeoJSON features from /v1/places). groupOf(kind)
 * gives a kind's group. One setData; the layers stay. */
export function setPlaces(features, groupOf) {
  places = {
    type: 'FeatureCollection',
    features: features.map(f => {
      const p = f.properties;
      const group = groupOf(p.kind);
      const st = p.status === 'deleted' ? 'deleted' : p.source === 'core' ? 'core' : 'osm';
      // Drawn on top: harbours, then anchorages, then the rest (the tier
      // layers' order); ours over OSM's (the sort key). Picking follows it.
      const tier = tierOf(group);
      const rank = (GROUP_ZOOMS.length - tier) + (st === 'core' ? 0.5 : 0);
      return { type: 'Feature', geometry: f.geometry,
        properties: { id: p.id, name: p.name ?? null, kind: p.kind, group, st, tier, rank } };
    }),
  };
  map.getSource(PLACES)?.setData(places);
  showSelected();
}

// The selected place into its own source (empty when it isn't shown).
function showSelected() {
  const f = selectedId == null ? null : places.features.find(f => f.properties.id === selectedId);
  const next = f ? { type: 'FeatureCollection', features: [f] } : EMPTY;
  if (next === EMPTY && selected === EMPTY) return;
  selected = next;
  map.getSource(SELECTED)?.setData(selected);
}

/** A kind focus is on (the places are of one kind): icons larger zoomed out. */
export function setFocused(on) {
  if (on === focused) return;
  focused = on;
  if (!map.getLayer(L_ICON_TOP)) return; // the next style picks it up
  TIER_LAYERS.forEach((l, i) => map.setLayerZoomRange(l, on ? 0 : GROUP_ZOOMS[i][1], 24));
  for (const l of PLACE_LAYERS) {
    map.setLayoutProperty(l, 'icon-size', iconSize(l === L_ICON_TOP));
    for (const [k, v] of Object.entries(collision())) map.setLayoutProperty(l, k, v);
  }
  // Above the labels in a focus (under your position), else back under them.
  const before = on ? 'me-accuracy' : labelsFrom && map.getLayer(labelsFrom) ? labelsFrom : 'me-accuracy';
  for (const l of [L_SEL, ...[...TIER_LAYERS].reverse(), L_ICON_TOP]) map.moveLayer(l, before);
}

/** Highlight the place with this id (null: none): a ring and a larger icon. */
export function setSelected(id) {
  if (id === selectedId) return;
  selectedId = id;
  showSelected();
}

// ---------- the map ----------

const savedView = (() => { try { return JSON.parse(localStorage.getItem('mivport.mapView')); } catch { return null; } })();
const start = Number.isFinite(savedView?.lat) && Number.isFinite(savedView?.lng) && Number.isFinite(savedView?.z)
  ? savedView : { lat: 56.0, lng: 11.0, z: 6 };

export const map = new maplibregl.Map({
  container: 'map',
  style: buildStyle(resolvedTheme(), null),
  center: [start.lng, start.lat], zoom: start.z,
  // A flat chart: no rotation or tilt, but pinch zoom stays.
  dragRotate: false, pitchWithRotate: false, touchPitch: false, maxPitch: 0,
  attributionControl: false,
  fadeDuration: 150,
});
map.touchZoomRotate.disableRotation();
map.keyboard.disableRotation();
map.addControl(new maplibregl.NavigationControl({ showCompass: false, visualizePitch: false }), 'top-right');
// On a phone the attribution is a small (i) at the bottom left, folded until tapped.
map.addControl(new maplibregl.AttributionControl({
  compact: phone.matches ? true : undefined,
  customAttribution: 'POI data: © OpenStreetMap contributors (ODbL); © mivport contributors (ODbL)',
}), phone.matches ? 'bottom-left' : 'bottom-right');
if (phone.matches) {
  const attrib = map.getContainer().querySelector('.maplibregl-ctrl-attrib');
  attrib?.classList.remove('maplibregl-compact-show');
  attrib?.removeAttribute('open');
}
window.__map = map; // for the browser tests
window.__placeLayers = PLACE_LAYERS;

map.on('styleimagemissing', e => {
  const m = /^poi\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(e.id);
  if (m && !map.hasImage(e.id)) map.addImage(e.id, glyphImage(...m.slice(1)), { pixelRatio: RATIO });
});

// After every style swap: the data that changed meanwhile.
map.on('style.load', () => {
  map.getSource(PLACES)?.setData(places);
  map.getSource(SELECTED)?.setData(selected);
  map.getSource(ME)?.setData(me);
  map.getSource(MEASURE)?.setData(measure);
});

// Show a theme: fetch its base style (cached), build, swap the whole style.
// Until a vector style is in (or if it can't be fetched), the map shows a
// plain background with the seamarks and places.
let themeSeq = 0;
async function showTheme(theme) {
  const seq = ++themeSeq;
  const t = themeInfo(theme);
  let base = null;
  try { base = await baseStyle(t.map.base); }
  catch (err) { console.warn('basemap not loaded:', err.message); }
  if (seq !== themeSeq) return; // another theme was picked meanwhile
  map.setStyle(buildStyle(theme, base), { diff: false });
  window.__theme = theme; // for the browser tests
}
showTheme(resolvedTheme());
onThemeChange(({ resolved }) => showTheme(resolved));

map.on('moveend', () => {
  const c = map.getCenter();
  try { localStorage.setItem('mivport.mapView', JSON.stringify({ lat: +c.lat.toFixed(5), lng: +c.lng.toFixed(5), z: +map.getZoom().toFixed(2) })); }
  catch { /* private mode */ }
});

/** Call cb() after every move (pan, zoom, animation end). */
export function onMoveEnd(cb) { map.on('moveend', cb); }

/** {west, south, east, north} of what is on screen. */
export function viewBounds() {
  const b = map.getBounds();
  return { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() };
}
export function mapZoom() { return map.getZoom(); }

/** The {lat, lng} at a point of the page (client px; the map fills the page). */
export function lngLatAt(x, y) {
  const r = map.getContainer().getBoundingClientRect();
  const ll = map.unproject([x - r.left, y - r.top]);
  return { lat: ll.lat, lng: ll.lng };
}

// ---------- pointer: hover tip, clicks ----------

const tip = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 14, className: 'poi-tip', maxWidth: '280px' });
let hoverId = null;
let labelOf = p => p.name ?? p.kind;

// Of the places under the pointer, the one drawn on top: highest rank (the
// layer order and symbol-sort-key), then the nearest.
function topPlace(features, { x, y }) {
  const dist = f => { const p = map.project(f.geometry.coordinates); return (p.x - x) ** 2 + (p.y - y) ** 2; };
  return features.sort((a, b) => b.properties.rank - a.properties.rank || dist(a) - dist(b))[0];
}

// Looked up at most once a frame, and not while the map is dragged or
// moving (a query per mousemove would cost frames while panning).
let hoverAt = null;
map.on('mousemove', e => {
  if (e.originalEvent.buttons || map.isMoving()) return;
  if (!hoverAt) requestAnimationFrame(hover);
  hoverAt = e.point;
});
map.on('mouseout', () => { hoverAt = null; unhover(); });
map.on('dragstart', () => { hoverAt = null; unhover(); });
function hover() {
  const pt = hoverAt;
  hoverAt = null;
  if (!pt) return;
  const hits = map.queryRenderedFeatures(pt, { layers: PLACE_LAYERS.filter(l => map.getLayer(l)) });
  const f = hits.length ? topPlace(hits, pt) : null;
  if (!f) return unhover();
  map.getCanvas().style.cursor = 'pointer';
  if (f.properties.id === hoverId) return;
  hoverId = f.properties.id;
  tip.setLngLat(f.geometry.coordinates).setText(labelOf(f.properties)).addTo(map);
}
function unhover() {
  if (hoverId == null && !map.getCanvas().style.cursor) return;
  map.getCanvas().style.cursor = '';
  hoverId = null;
  tip.remove();
}

/** Hover text for a place's properties ({id, name, kind, group, st}). */
export function setTipText(fn) { labelOf = fn; }

/** cb({lat, lng}, place) on a click on the map; place is the clicked
 * marker's {id, …} (then lat/lng are its position) or null. */
export function onMapClick(cb) {
  map.on('click', e => {
    if (measuring) return; // the click adds a measure point instead
    const { x, y } = e.point;
    const r = e.originalEvent.pointerType === 'touch' ? 14 : 6; // fingers are blunt
    const hits = map.queryRenderedFeatures([[x - r, y - r], [x + r, y + r]], { layers: PLACE_LAYERS.filter(l => map.getLayer(l)) });
    const f = topPlace(hits, e.point);
    if (f) {
      const [lng, lat] = f.geometry.coordinates;
      cb({ lat, lng }, f.properties);
    } else cb({ lat: e.lngLat.lat, lng: e.lngLat.lng }, null);
  });
}

// ---------- camera ----------

// Programmatic moves glide (~0.7 s), except with reduced motion.
function moveTo(opts) {
  if (reducedMotion.matches) { map.easeTo({ ...opts, duration: 0 }); return; }
  const far = Math.abs((opts.zoom ?? map.getZoom()) - map.getZoom()) > 1.5;
  if (far) map.flyTo({ ...opts, duration: 900, curve: 1.3, essential: true });
  else map.easeTo({ ...opts, duration: 700, easing: t => 1 - Math.pow(1 - t, 3), essential: true });
}

/** Bring {lat, lng} into the uncovered part of the map. pad = {top, right,
 * bottom, left} px covered by the bar and panel. With a zoom, always center
 * it there at that zoom; without one, only move if it is hidden. */
export function revealOnMap(ll, zoom, pad) {
  const offset = [(pad.left - pad.right) / 2, (pad.top - pad.bottom) / 2];
  if (zoom == null) {
    const p = map.project([ll.lng, ll.lat]);
    const { clientWidth: w, clientHeight: h } = map.getContainer();
    if (p.x >= pad.left && p.x <= w - pad.right && p.y >= pad.top && p.y <= h - pad.bottom) return;
  }
  moveTo({ center: [ll.lng, ll.lat], zoom: zoom ?? map.getZoom(), offset });
}

/** Glide so these points ([{lat, lng}]) fit the uncovered part of the map
 * (pad as in revealOnMap), no closer than maxZoom and no further out than
 * minZoom (then centred on them). */
export function frameOn(points, pad, { maxZoom = 14, minZoom = 4 } = {}) {
  if (!points.length) return;
  const b = new maplibregl.LngLatBounds();
  for (const p of points) b.extend([p.lng, p.lat]);
  const { clientWidth: w, clientHeight: h } = map.getContainer();
  // Leave the map at least a third of each side, whatever covers it.
  const padding = {
    top: Math.min(pad.top, h * 0.6), bottom: Math.min(pad.bottom, h * 0.6),
    left: Math.min(pad.left, w * 0.6), right: Math.min(pad.right, w * 0.6),
  };
  const cam = map.cameraForBounds(b, { padding, maxZoom });
  if (!cam) return;
  const zoom = Math.max(minZoom, Math.min(maxZoom, cam.zoom));
  if (zoom !== cam.zoom || !cam.center) {
    const c = b.getCenter();
    moveTo({ center: [c.lng, c.lat], zoom, offset: [(padding.left - padding.right) / 2, (padding.top - padding.bottom) / 2] });
  } else moveTo({ center: cam.center, zoom });
}

// ---------- your position ----------

function meLayers(theme) {
  const c = cssColors(theme);
  return [
    { id: 'me-accuracy', type: 'circle', source: ME, filter: ['==', ['get', 'part'], 'accuracy'],
      paint: { 'circle-color': c.me, 'circle-opacity': 0.05, 'circle-stroke-color': c.me,
        'circle-stroke-width': 1, 'circle-stroke-opacity': 0.45, 'circle-radius': meRadius, 'circle-pitch-alignment': 'map' } },
    { id: 'me-dot', type: 'circle', source: ME, filter: ['==', ['get', 'part'], 'dot'],
      paint: { 'circle-color': c.me, 'circle-radius': 7, 'circle-stroke-color': c.meRing, 'circle-stroke-width': 2.5 } },
  ];
}

/** Accuracy (m) above which a fix counts as approximate: no accuracy
 * circle (an IP-based fix can be 100+ km), and no close zoom. */
const COARSE_M = 2000;

/** Show the user's position (a dot, with its accuracy circle when that is
 * precise, accuracy in m) and glide there. Returns {coarse}. */
export function showMyPosition(ll, accuracy) {
  const pt = { type: 'Point', coordinates: [ll.lng, ll.lat] };
  // Meters to px: at zoom z one px is 40075016.7 * cos(lat) / (512 * 2^z) m.
  const mPerPx0 = 40075016.7 * Math.cos(ll.lat * Math.PI / 180) / 512;
  const r0 = accuracy / mPerPx0;
  const { clientWidth: w, clientHeight: h } = map.getContainer();
  // Coarse: the circle would be more than a third of the view at zoom 12.
  const coarse = accuracy > COARSE_M || r0 * 2 ** 12 > Math.min(w, h) / 3;
  meRadius = ['interpolate', ['exponential', 2], ['zoom'], 0, r0, 22, r0 * 2 ** 22];
  me = { type: 'FeatureCollection', features: [
    ...(coarse ? [] : [{ type: 'Feature', geometry: pt, properties: { part: 'accuracy' } }]),
    { type: 'Feature', geometry: pt, properties: { part: 'dot' } }] };
  map.getSource(ME)?.setData(me);
  if (map.getLayer('me-accuracy')) map.setPaintProperty('me-accuracy', 'circle-radius', meRadius);
  // Precise: zoom in to at least 12. Coarse: zoom so the uncertainty fills
  // about a third of the view, never closer than 12.
  const fit = Math.log2(Math.min(w, h) / 3 / r0);
  const zoom = coarse ? Math.max(3, Math.min(fit, 12)) : Math.max(map.getZoom(), 12);
  moveTo({ center: pt.coordinates, zoom });
  return { coarse };
}

// ---------- pick pin ----------

// Lucide's map-pin outline, filled, with a plus; the tip is at (12, 22).
const PIN_PATH = glyphPathData([
  ['path', 'M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0'],
]);
const PIN_SIZE = 40;
function pinElement() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: PIN_SIZE, height: PIN_SIZE, 'aria-hidden': 'true' }))
    svg.setAttribute(k, v);
  const path = (d, attrs) => {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    for (const [k, v] of Object.entries(attrs)) p.setAttribute(k, v);
    svg.append(p);
  };
  // Colors from the theme (--pin, --pin-fg in style.css).
  path(PIN_PATH, { style: 'fill: var(--pin); stroke: var(--pin-fg)', 'stroke-width': 1.5, 'stroke-linejoin': 'round' });
  path('M12 6.5v7M8.5 10h7', { style: 'stroke: var(--pin-fg)', 'stroke-width': 2.2, 'stroke-linecap': 'round' });
  const el = document.createElement('div');
  el.className = 'poi-pick-pin';
  el.title = 'New place here';
  el.append(svg);
  return el;
}

let pin = null;
let pinMoved = null;

/** Put the draggable pin at {lat, lng} (or move it there). */
export function showPick(ll) {
  if (!pin) {
    // Anchor at the bottom, raised by the gap under the tip (2 of 24 units).
    pin = new maplibregl.Marker({ element: pinElement(), draggable: true, anchor: 'bottom', offset: [0, PIN_SIZE * 2 / 24] });
    pin.on('drag', () => { const p = pin.getLngLat(); pinMoved?.({ lat: p.lat, lng: p.lng }); });
    pin.on('dragend', () => { const p = pin.getLngLat(); pinMoved?.({ lat: p.lat, lng: p.lng }); });
  }
  pin.setLngLat([ll.lng, ll.lat]).addTo(map);
}
/** cb({lat, lng}) while the pin is dragged (null: nobody listens). */
export function onPinMoved(cb) { pinMoved = cb; }
export function clearPick() {
  pin?.remove();
  pin = null;
  pinMoved = null;
}

// ---------- measuring ----------

// The route measure.js draws: a line (along the great circles) over a
// halo, and a dot per point, the last one larger. On top of everything.
function measureLayers(theme) {
  const c = cssColors(theme);
  const line = ['==', ['geometry-type'], 'LineString'];
  return [
    { id: 'measure-casing', type: 'line', source: MEASURE, filter: line,
      layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': c.halo, 'line-width': 6 } },
    { id: 'measure-line', type: 'line', source: MEASURE, filter: line,
      layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': c.accent, 'line-width': 2.5 } },
    { id: L_MEASURE_PTS, type: 'circle', source: MEASURE, filter: ['==', ['geometry-type'], 'Point'],
      paint: { 'circle-color': c.accent, 'circle-radius': ['case', ['get', 'last'], 6, 4.5],
        'circle-stroke-color': c.halo, 'circle-stroke-width': 2 } },
  ];
}

/** Draw this route (a GeoJSON FeatureCollection: a LineString, and Points
 * with properties {i, last}). */
export function setMeasure(fc) {
  measure = fc;
  map.getSource(MEASURE)?.setData(measure);
}

/** While measuring, h = {click({lat, lng}, i), drag(i, {lat, lng})}: a
 * click on the map goes to h.click (i: the index of the point clicked, or
 * -1) instead of onMapClick, and points can be dragged. null ends it. */
export function setMeasuring(h) {
  measuring = h;
  // Quick clicks add points; they must not zoom.
  if (h) map.doubleClickZoom.disable(); else map.doubleClickZoom.enable();
  map.getContainer().classList.toggle('measuring', !!h);
}

// The point under {x, y} (the last one drawn wins), or -1. From the data,
// not the rendered frame, which can lag a change by a frame.
function measurePointAt({ x, y }, touch) {
  const r = touch ? 16 : 8;
  let hit = -1;
  for (const f of measure.features) {
    if (f.geometry.type !== 'Point') continue;
    const p = map.project(f.geometry.coordinates);
    if ((p.x - x) ** 2 + (p.y - y) ** 2 <= r * r) hit = Math.max(hit, f.properties.i);
  }
  return hit;
}

map.on('click', e => {
  if (!measuring) return;
  measuring.click({ lat: e.lngLat.lat, lng: e.lngLat.lng }, measurePointAt(e.point, e.originalEvent.pointerType === 'touch'));
});

// Drag a point: hold it (mouse or one finger), the map stays put.
function dragPoint(e) {
  if (!measuring || (e.points && e.points.length !== 1)) return;
  const i = measurePointAt(e.point, !!e.points);
  if (i < 0) return;
  e.preventDefault(); // no panning
  const box = map.getContainer();
  box.classList.add('measure-drag');
  const move = ev => measuring?.drag(i, { lat: ev.lngLat.lat, lng: ev.lngLat.lng });
  const up = () => {
    map.off('mousemove', move);
    map.off('touchmove', move);
    box.classList.remove('measure-drag');
    removeEventListener('pointerup', up);
    removeEventListener('pointercancel', up);
  };
  map.on('mousemove', move);
  map.on('touchmove', move);
  addEventListener('pointerup', up);
  addEventListener('pointercancel', up);
}
map.on('mousedown', dragPoint);
map.on('touchstart', dragPoint);
map.on('mouseenter', L_MEASURE_PTS, () => map.getContainer().classList.add('measure-hover'));
map.on('mouseleave', L_MEASURE_PTS, () => map.getContainer().classList.remove('measure-hover'));
