// mivport client: map + side panel for browsing and editing the mivport API.
import { Api } from './api.js';
import { icon, kindIcon, kindGlyph, glyphPathData, GROUP_LABELS } from './icons.js';
import { THEMES, getTheme, setTheme, onThemeChange } from './theme.js';
import {
  GROUP_ZOOMS, groupMinZoom, setPlaces, setSelected, onMoveEnd, viewBounds, mapZoom, setTipText, onMapClick,
  revealOnMap as revealAt, showMyPosition, showPick, onPinMoved, clearPick as removePin,
  seamarksShown, setSeamarks, frameOn, setFocused, map,
} from './map.js';
import { initForms, placeForm, placeDetails } from './form.js';
import { createSearchIndex, fold, distanceHint, matchKinds, pluralLabel } from './search.js';
import { initSheet, sheetInset, onSheetSnap, phone } from './sheet.js';
import { phonePick } from './phone.js';
import { installButton } from './pwa.js';
import { preparePhoto } from './photo.js';
import { initMeasure, measuring, toggleMeasure, stopMeasure, undoMeasure, measureSettings } from './measure.js';

const api = new Api();
const $ = sel => document.querySelector(sel);

// ---------- tiny DOM helper (always textContent, never innerHTML) ----------

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'class') node.className = v;
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

// A button with an icon in front of its label.
function btn(iconName, label, attrs = {}) {
  return el('button', { type: 'button', ...attrs }, icon(iconName), label);
}

// An icon-only button; the label becomes its tooltip and accessible name.
function iconBtn(iconName, label, attrs = {}) {
  const { class: cls = '', ...rest } = attrs;
  return el('button', { type: 'button', title: label, 'aria-label': label, ...rest, class: `icon-btn small ${cls}`.trim() }, icon(iconName));
}

// Replace a button's icon (its first <svg>), keeping the rest.
function setIcon(node, name) {
  const old = node.querySelector(':scope > svg');
  old ? old.replaceWith(icon(name)) : node.prepend(icon(name));
}

let toastTimer, toastSticky = false;
// type: 'info' | 'success' | 'error'; ms = 0 keeps it until hideToast().
function toast(msg, type = 'info', ms) {
  const t = $('#toast');
  t.replaceChildren(icon({ error: 'alert-triangle', success: 'check' }[type] ?? 'info'), el('span', {}, msg));
  t.className = type === 'info' ? '' : type;
  t.hidden = false;
  clearTimeout(toastTimer);
  const dur = ms ?? (type === 'error' ? 7000 : 3500);
  toastSticky = dur === 0;
  if (dur) toastTimer = setTimeout(hideToast, dur);
}
function hideToast() { $('#toast').hidden = true; toastSticky = false; }
$('#toast').addEventListener('click', hideToast);

async function guard(fn) {
  try { return await fn(); } catch (err) {
    // Out of reach: pwa.js shows "Offline: can't reach the API" instead.
    if (err.status === 0) { console.warn(err.message); return; }
    toast(err.message, 'error'); console.error(err);
  }
}

// Form submit handler: no page reload, submit button disabled while it runs.
function onSubmit(fn) {
  return ev => {
    ev.preventDefault();
    const b = ev.submitter;
    if (b) b.disabled = true;
    guard(fn).finally(() => { if (b) b.disabled = false; });
  };
}

function empty(iconName, title, text) {
  return el('div', { class: 'empty' }, icon(iconName), el('p', { class: 'empty-title' }, title), text && el('p', {}, text));
}

async function copyText(text, what) {
  try { await navigator.clipboard.writeText(text); toast(`${what} copied`, 'success'); }
  catch { toast(`Could not copy. ${what}: ${text}`, 'error'); }
}

function storeGet(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } }
function storeSet(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* private mode */ } }

// ---------- state ----------

const state = {
  kinds: [],          // [{name, group, label}]
  kindBy: {},         // name -> kind
  attrs: [],          // attribute registry from /v1/attrs
  enabled: new Set(), // kinds shown on the map
  me: null,           // logged-in user
  picking: null,      // callback for the next map click
  current: null,      // id of the place in the panel
  features: [],       // places currently loaded (for search)
  focus: null,        // kind focus from search: {id, kinds: Set, label, kind?, group}; see focusOf()
  removable: new Set(['review', 'photo']), // what /v1/removal-requests takes (from the API's openapi.yaml)
};

const TRUSTED = ['trusted', 'moderator', 'admin'];
const MODS = ['moderator', 'admin'];
const hasRole = (...roles) => roles.includes(state.me?.role);

function groupOf(kind) { return state.kindBy[kind]?.group ?? 'other'; }
function kindLabel(k) { return state.kindBy[k]?.label ?? k; }

// The kind's glyph, white on its group color.
function kindIco(kind, cls = '') {
  const group = groupOf(kind);
  return el('span', { class: `kind-ico g-${group} ${cls}` },
    kindIcon(kind, { group }));
}
// A group's glyph (the fallback icons.js has for the group).
function groupIco(group, cls = '') {
  return el('span', { class: `kind-ico g-${group} ${cls}` }, kindIcon(null, { group }));
}

// ---------- map ----------
// MapLibre lives in map.js; this section feeds it places and handles clicks.

setTipText(p => `${p.name ?? kindLabel(p.kind)} · ${kindLabel(p.kind)}`);

onMapClick((ll, place) => {
  if (state.picking) { const cb = state.picking; setPicking(null); cb(ll); return; }
  if (place) openPlace(place.id);
});

function setPicking(cb, hint) {
  state.picking = cb;
  $('#map').classList.toggle('picking', !!cb);
  $('#add-btn').classList.toggle('active', !!cb);
  // Phone: a crosshair to move the map under, with Cancel / Set position.
  if (phonePick(cb ? hint : null, ll => { if (state.picking === cb) { setPicking(null); cb(ll); } }, () => setPicking(null))) {
    if (toastSticky) hideToast();
    return;
  }
  if (cb) toast(`${hint} — Esc to cancel`, 'info', 0);
  else if (toastSticky) hideToast();
}

let loadTimer, loadSeq = 0;
onMoveEnd(() => {
  clearTimeout(loadTimer);
  loadTimer = setTimeout(loadPlaces, 250);
});

// The map is drawn from the search index (search.js): every place, once,
// kept fresh by the change feed, so panning costs the API nothing. The
// index can hold the whole planet (600 000 places), too many for the map to
// take at once, so the source holds the places of the shown kinds in a
// window around the view (the view and as much again on each side), and is
// set again only when the view leaves it, or the kinds or the index change;
// a pan inside it only recounts. Until the index is ready (or if the API
// has no exports) places come from /v1/places for the view. Shown kinds:
// the Kinds filter, each group from its zoom (GROUP_ZOOMS); a kind focus
// shows its kinds at every zoom.
let drawnKey = null;  // what the source holds when drawn from the index: "<kinds>@<index version>"
let drawnWin = null;  // and the window it covers ({west, south, east, north})
const within = (b, w) => b.west >= w.west && b.east <= w.east && b.south >= w.south && b.north <= w.north;
function windowAround(b) {
  const dx = b.east - b.west, dy = b.north - b.south;
  return { west: b.west - dx, east: b.east + dx, south: Math.max(-90, b.south - dy), north: Math.min(90, b.north + dy) };
}
async function loadPlaces() {
  const seq = ++loadSeq;
  searchIndex.ensure();
  searchIndex.syncIfStale(); // at once after our own edits, else once a minute; changes redraw (onChange)
  const f = state.focus;
  let kinds = f ? [...f.kinds] : [...state.enabled];
  const n0 = kinds.length;
  if (!f) kinds = kinds.filter(k => groupMinZoom(groupOf(k)) <= mapZoom());
  const zoomedOut = kinds.length < n0;
  if (!kinds.length) { drawnKey = drawnWin = null; showPlaces([]); setStatus(n0 ? 'Zoom in to see places' : 'No kinds selected'); return; }
  const showCount = (n, truncated = false) => f ? showFocusCount(n, truncated)
    : setStatus(`${n.toLocaleString()}${truncated ? '+' : ''} place${n === 1 ? '' : 's'} in view` +
      (zoomedOut ? ' · zoom in for more' : ''));

  if (searchIndex.status().state === 'ready') {
    const key = `${kinds.sort().join(',')}@${searchIndex.version()}`;
    const view = viewBounds();
    if (drawnKey !== key || !drawnWin || !within(view, drawnWin)) {
      drawnKey = key;
      drawnWin = windowAround(view);
      const entries = searchIndex.ofKindsIn(new Set(kinds), drawnWin);
      showPlaces(entries.map(e => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [e.lon, e.lat] },
        properties: { id: e.id, name: e.name, kind: e.kind, source: e.source, status: 'active' } })));
    }
    showCount(inView(state.features));
    return;
  }

  const b = viewBounds();
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const bbox = [clamp(b.west, -180, 180), clamp(b.south, -90, 90),
                clamp(b.east, -180, 180), clamp(b.north, -90, 90)].map(v => v.toFixed(5));
  setLoading(true);
  try {
    const fc = await api.get(`/v1/places?bbox=${bbox.join(',')}&kind=${kinds.join(',')}&limit=3000`);
    if (seq !== loadSeq) return; // a newer load is under way (or the index took over)
    drawnKey = drawnWin = null;
    showPlaces(fc.features);
    showCount(fc.features.length, fc.truncated);
  } catch (err) {
    if (seq === loadSeq) setStatus(err.message);
  }
}

// How many of these features are in the map view.
function inView(features) {
  const b = viewBounds();
  let n = 0;
  for (const f of features) {
    const [x, y] = f.geometry.coordinates;
    if (y >= b.south && y <= b.north && x >= b.west && x <= b.east) n++;
  }
  return n;
}

function setStatus(s) { $('#status').replaceChildren(s); setLoading(false); }
function setLoading(on) {
  const s = $('#status');
  s.classList.toggle('loading', on);
  s.querySelector(':scope > svg')?.remove();
  if (on) s.prepend(icon('spinner'));
}

function showPlaces(features) {
  state.features = features;
  setPlaces(features, groupOf);
  applySelection();
}

function applySelection() { setSelected(state.current); }

// Room the panel (side card or bottom sheet) and the bar take over the map, in px.
function coveredPadding() {
  const bar = $('#bar').getBoundingClientRect();
  const pad = { top: bar.bottom + 40, right: 40, bottom: 40, left: 40 };
  const panel = $('#panel');
  const inset = sheetInset(); // phone: the bottom sheet (or the side card held sideways)
  if (inset) { pad.bottom += inset.bottom; pad.left += inset.left; }
  else if (!panel.hidden) {
    const r = panel.getBoundingClientRect();
    if (r.left > innerWidth / 2) pad.right += innerWidth - r.left;
    else pad.bottom += Math.max(innerHeight - r.top, innerHeight * 0.64); // the sheet grows once content is in
  }
  return pad;
}

// Bring a place ({lat, lng}) into the part of the map that isn't covered; with a zoom, center it there.
function revealOnMap(ll, zoom) { revealAt(ll, zoom, coveredPadding()); }

// ---------- pick pin ----------

function clearPick() {
  removePin();
  if (state.picking) setPicking(null);
}

// ---------- panel ----------

function showPanel(...content) {
  const body = $('#panel-body');
  body.replaceChildren(...content.flat().filter(c => c != null && c !== false));
  $('#panel').hidden = false;
  $('#panel').scrollTop = 0;
  delete $('#panel').dataset.owner;
}
// Mark the open panel as a bar button's (settings, user, kinds, theme), so a
// second press of that button closes it.
function ownPanel(owner) { $('#panel').dataset.owner = owner; }
/** Close the panel if `owner`'s is open; true if it did. */
function closeOwnPanel(owner) {
  if ($('#panel').hidden || $('#panel').dataset.owner !== owner) return false;
  closePanel();
  return true;
}
function closePanel() {
  $('#panel').hidden = true;
  state.current = null;
  syncHash();
  applySelection();
  clearPick();
}
$('#panel-close').replaceChildren(icon('x'));
$('#panel-close').addEventListener('click', closePanel);
initSheet({ panel: $('#panel'), body: $('#panel-body'), onClose: closePanel });
// The user moved the sheet: keep the open place in sight above it.
let placeLL = null;
onSheetSnap(() => { if (state.current && placeLL) revealOnMap(placeLL); });

// ---------- place view ----------

function placeSkeleton() {
  return el('div', { 'aria-busy': 'true', 'aria-label': 'Loading place' },
    el('div', { class: 'skeleton title' }),
    el('div', { class: 'badges' }, el('span', { class: 'skeleton pill' }), el('span', { class: 'skeleton pill' })),
    el('div', { class: 'skeleton line short' }),
    el('div', { class: 'skeleton block' }),
    el('div', { class: 'skeleton line' }), el('div', { class: 'skeleton line' }), el('div', { class: 'skeleton line short' }));
}

// zoom: also zoom to the place; keepScroll: a refresh of the open place (after adding a review etc.).
async function openPlace(id, { zoom, keepScroll = false } = {}) {
  clearPick();
  state.current = id;
  applySelection();
  syncHash();
  const scroll = keepScroll ? $('#panel').scrollTop : 0;
  if (!keepScroll) showPanel(placeSkeleton());
  const shown = await guard(async () => {
    const r = await api.req('GET', `/v1/places/${encodeURIComponent(id)}`, undefined, { okStatuses: [410] });
    const f = r.data.feature;
    const p = f.properties;
    // Content lives on the core place when there is one; fall back to the id we were given.
    const cid = p.id;
    // Contributors may delete only places they made: the creator is whoever made rev 1.
    const needCreator = state.me && !hasRole(...TRUSTED) && p.source === 'core' && p.status !== 'deleted';
    const [reviews, photos, history] = await Promise.all([
      api.get(`/v1/places/${encodeURIComponent(cid)}/reviews`).catch(() => ({ reviews: [] })),
      api.get(`/v1/places/${encodeURIComponent(cid)}/photos`).catch(() => ({ photos: [] })),
      needCreator ? api.get(`/v1/places/${encodeURIComponent(cid)}/history`).catch(() => null) : null,
    ]);
    const creator = history?.revisions.find(r => r.rev === 1)?.changeset?.user;
    if (state.current !== id) return;
    state.current = cid;
    applySelection();
    if (cid !== id) syncHash();
    renderPlace(f, reviews.reviews, photos.photos, creator);
    $('#panel').scrollTop = scroll;
    placeLL = { lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0] };
    if (!keepScroll) revealOnMap(placeLL, zoom);
    return true;
  });
  if (!shown && state.current === id && $('#panel-body [aria-busy]'))
    showPanel(empty('alert-triangle', "Offline: can't reach the API", 'The place shows here once the API answers again.'));
}

function renderPlace(f, reviews, photos, creator) {
  const p = f.properties;
  const [lon, lat] = f.geometry.coordinates;
  const deleted = p.status === 'deleted';
  const loggedIn = !!state.me;
  const coords = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;

  const header = [
    el('div', { class: 'place-head' },
      kindIco(p.kind, 'lg'),
      el('h2', {}, p.name ?? el('span', { class: 'muted' }, '(no name)'))),
    el('div', { class: 'badges' },
      el('span', { class: 'badge' }, kindLabel(p.kind)),
      el('span', { class: `badge ${p.source}` }, p.source === 'core' ? 'mivport place' : 'OSM only'),
      deleted && el('span', { class: 'badge deleted' }, 'deleted'),
      p.rev && el('span', { class: 'badge accent' }, `rev ${p.rev}`)),
    el('div', { class: 'coords muted' },
      el('span', {}, coords),
      el('button', { type: 'button', class: 'icon-btn small', title: 'Copy coordinates', 'aria-label': 'Copy coordinates',
        onclick: () => copyText(coords, 'Coordinates') }, icon('copy'))),
    p.sources && el('p', { class: 'muted small-print' },
      `Name from ${p.sources.name ?? '–'}, position from ${p.sources.geometry ?? '–'}`),
  ];

  // Main actions as compact labelled buttons; history and delete/report as small icons at the end.
  const actions = el('div', { class: 'actions place-actions' });
  if (loggedIn && !deleted) actions.append(btn('pencil', 'Edit', { onclick: () => placeForm({ f }) }));
  if (loggedIn && deleted) actions.append(btn('restore', 'Restore', { onclick: () => restorePlace(p) }));
  actions.append(btn('crosshair', 'Zoom to', { onclick: () => revealOnMap({ lat, lng: lon }, Math.max(mapZoom(), 14)) }));
  if (p.source === 'core') actions.append(iconBtn('history', 'History', { class: 'end', onclick: () => showHistory(p.id) }));
  if (loggedIn && p.source === 'core' && !deleted) {
    if (hasRole(...TRUSTED) || creator === state.me.username)
      actions.append(iconBtn('trash', 'Delete this place', { class: 'danger end', onclick: () => deletePlace(p) }));
    else if (state.removable.has('place'))
      actions.append(iconBtn('flag', 'Report: ask a moderator to delete this place', { class: 'end',
        onclick: () => requestRemoval('place', p.id) }));
  }
  // An OSM-only place can't be deleted directly; a moderator hides it by
  // accepting a removal request, so moderators get Remove and others Report.
  if (loggedIn && p.source === 'osm' && state.removable.has('place') && hasRole(...MODS))
    actions.append(iconBtn('trash', 'Remove this OpenStreetMap place from the map', { class: 'danger end',
      onclick: () => removeOsmPlace(p) }));
  else if (loggedIn && p.source === 'osm' && state.removable.has('place'))
    actions.append(iconBtn('flag', 'Report: ask a moderator to hide this OpenStreetMap place', { class: 'end',
      onclick: () => requestRemoval('place', p.id) }));
  if (!loggedIn) actions.append(el('span', { class: 'muted' }, 'Log in to edit or add info.'));

  // With a banner photo, the name and the rest sit on it.
  const banner = bannerOf(p, photos);
  const top = banner ? [
    el('figure', { class: 'place-hero' },
      el('a', { href: api.url(banner.urls.view), target: '_blank', rel: 'noopener', tabindex: -1,
        onclick: e => viewPhotos(e, photos, photos.indexOf(banner)) },
        el('img', { src: api.url(banner.urls.view), alt: banner.caption ?? '' })),
      el('div', { class: 'hero-text' }, ...header)),
    el('p', { class: 'hero-credit' }, banner.caption ? `${banner.caption} · ` : '',
      el('a', { href: banner.license_url, target: '_blank', rel: 'noopener license' }, banner.attribution)),
  ] : header;
  showPanel(
    ...top,
    actions,
    placeDetails(p),
    reviewsSection(p, reviews),
    photosSection(p, photos),
    osmSection(p),
  );
}

function osmSection(p) {
  if (!p.osm) return null;
  const o = p.osm;
  const tags = o.tags ?? {};
  return el('details', {},
    el('summary', {}, icon('map-pin'), `OpenStreetMap ${o.type} ${o.id}`, o.link_status === 'missing' ? ' (no longer in OSM data)' : ''),
    el('p', {}, el('a', { href: `https://www.openstreetmap.org/${o.type}/${o.id}`, target: '_blank', rel: 'noopener' },
      'Open on openstreetmap.org ', icon('external-link', { size: 13 }))),
    el('dl', { class: 'kv' }, Object.keys(tags).sort().flatMap(k => [el('dt', {}, k), el('dd', {}, tags[k])])));
}

// ---------- reviews ----------

function reviewsSection(p, reviews) {
  const avg = reviews.length ? (reviews.reduce((s, r) => s + r.stars, 0) / reviews.length).toFixed(1) : null;
  const mine = reviews.find(r => r.user === state.me?.username);
  const canAdd = state.me && p.status !== 'deleted';
  return el('section', {},
    el('h3', {}, `Reviews (${reviews.length})`, avg ? ` · ${avg} ★` : ''),
    reviews.length ? reviews.map(r => el('div', { class: 'item' },
      el('div', {}, el('span', { class: 'stars', 'aria-label': `${r.stars} of 5 stars` }, '★'.repeat(r.stars) + '☆'.repeat(5 - r.stars)), ' ', el('strong', {}, r.user)),
      r.body && el('div', {}, r.body),
      el('div', { class: 'meta' }, r.visited_on ? `visited ${r.visited_on} · ` : '', new Date(r.created_at).toLocaleDateString(),
        ' ', ownOrReport('review', r, `/v1/reviews/${r.id}`))))
      : empty('star', 'No reviews yet', canAdd ? 'Be the first to write one.' : !state.me ? 'Log in to write one.' : null),
    canAdd && reviewForm(p, mine));
}

// Today as YYYY-MM-DD in local time (toISOString would give the UTC date).
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// When a form's <details> opens, scroll it into view if it isn't already.
function revealOnOpen(e) {
  const d = e.currentTarget;
  if (d.open) requestAnimationFrame(() => d.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
}

function reviewForm(p, mine) {
  // Radios 5..1, shown reversed by CSS so hovering fills the stars to the left.
  const rating = el('div', { class: 'rating', role: 'radiogroup', 'aria-label': 'Stars' },
    [5, 4, 3, 2, 1].flatMap(n => [
      el('input', { type: 'radio', id: `star${n}`, name: 'stars', value: n, checked: mine?.stars === n }),
      el('label', { for: `star${n}`, title: `${n} star${n > 1 ? 's' : ''}` }, '★')]));
  const body = el('textarea', { name: 'body', maxlength: 5000 }, mine?.body ?? '');
  const visited = el('input', { type: 'date', name: 'visited_on', value: mine ? (mine.visited_on ?? '') : today() });
  return el('details', { ontoggle: revealOnOpen },
    el('summary', {}, icon('review'), mine ? 'Change your review' : 'Write a review'),
    el('form', { class: 'stack', onsubmit: onSubmit(async () => {
      const stars = rating.querySelector('input:checked');
      if (!stars) throw new Error('Choose 1 to 5 stars');
      await api.put(`/v1/places/${encodeURIComponent(p.id)}/review`, {
        stars: Number(stars.value), body: body.value || null, visited_on: visited.value || null,
      });
      toast('Review saved', 'success');
      openPlace(p.id, { keepScroll: true });
    }) },
      el('div', { class: 'field' }, el('span', {}, 'Stars'), rating),
      el('label', {}, el('span', {}, 'Review'), body),
      el('label', {}, el('span', {}, 'Visited on'), visited),
      el('button', { class: 'primary', type: 'submit' }, icon('upload'), 'Upload')));
}

// "remove" for your own (or with the role the API needs to remove any:
// moderators for reviews, admins for photos), "report" for others'.
function ownOrReport(type, item, deletePath) {
  if (!state.me) return null;
  const anyOf = type === 'photo' ? ['admin'] : ['moderator', 'admin'];
  if (item.user === state.me.username || hasRole(...anyOf)) {
    // The API deletes a photo for good, files included.
    const gone = type === 'photo' ? ' for good' : '';
    return iconBtn('trash', `Remove this ${type}${gone}`, { class: 'danger', onclick: () => guard(async () => {
      if (!confirm(`Remove this ${type}${gone}?`)) return;
      await api.del(deletePath);
      toast(`${type[0].toUpperCase() + type.slice(1)} removed`, 'success');
      openPlace(state.current, { keepScroll: true });
    }) });
  }
  return iconBtn('flag', `Report: ask a moderator to remove this ${type}`, { onclick: () => requestRemoval(type, item.id) });
}

function requestRemoval(type, id) {
  return guard(async () => {
    const reason = prompt(`Why should this ${type} be removed? A moderator will decide.`);
    if (!reason) return;
    try {
      await api.post('/v1/removal-requests', { target_type: type, target_id: id, reason });
    } catch (err) {
      if (err.status === 409) { toast('You already asked; a moderator will look at it'); return; }
      throw err;
    }
    toast('Thanks, a moderator will look at it', 'success');
  });
}

// What removal requests can be about, from the API's own spec. Reviews and
// photos until it says otherwise; places once the API takes them.
async function loadRemovable() {
  try {
    const res = await fetch(api.url('/openapi.yaml'), { cache: 'no-cache' });
    if (!res.ok) return;
    const spec = await res.text();
    const block = spec.slice(spec.indexOf('/v1/removal-requests:'));
    const m = block.match(/target_type:\s*\{[^}]*enum:\s*\[([^\]]*)\]/);
    if (m) state.removable = new Set(m[1].split(',').map(t => t.trim().replace(/['"]/g, '')));
  } catch { /* keep the default */ }
}

// ---------- photos ----------

// The attribute holding the banner photo's id: the one of type photo in /v1/attrs.
const bannerKey = () => state.attrs.find(a => a.type === 'photo')?.key;

// The place's banner: the chosen photo, else the first uploaded.
function bannerOf(p, photos) {
  const chosen = photos.find(ph => ph.id === p.attrs?.[bannerKey()]);
  return chosen ?? photos.reduce((a, b) => (b.created_at < a.created_at ? b : a), photos[0]);
}

async function setBanner(p, ph) {
  await guard(async () => {
    const res = await api.edit({ op: 'modify', place_id: p.id, base_rev: p.rev, set: { attrs: { [bannerKey()]: ph.id } } });
    reportEdit(res, 'Banner photo');
    openPlace(p.id, { keepScroll: true });
  });
}

function photosSection(p, photos) {
  const canAdd = state.me && p.status !== 'deleted';
  const banner = bannerOf(p, photos);
  // Only the place's editors can pick, and only if the API has somewhere to keep it.
  const canPick = canAdd && p.source === 'core' && photos.length > 1 && bannerKey();
  return el('section', {},
    el('h3', {}, `Photos (${photos.length})`),
    photos.length ? el('div', { class: 'photos' }, photos.map((ph, i) => el('figure', { class: ph === banner ? 'is-banner' : null },
      el('a', { href: api.url(ph.urls.view), target: '_blank', rel: 'noopener', onclick: e => viewPhotos(e, photos, i) },
        el('img', { src: api.url(ph.urls.thumb), alt: ph.caption ?? 'Photo', loading: 'lazy' })),
      ph === banner && photos.length > 1 ? el('span', { class: 'banner-tag' }, icon('image', { size: 12 }), 'Banner')
        : canPick && el('button', { type: 'button', class: 'banner-pick', title: 'Show this photo at the top of the place',
          onclick: () => setBanner(p, ph) }, icon('image', { size: 12 }), 'Make banner'),
      // Credit and licence show in the viewer, one tap away.
      el('figcaption', {}, el('span', { class: 'ph-caption', title: ph.caption ?? null }, ph.caption ?? ''),
        ownOrReport('photo', ph, `/v1/photos/${ph.id}`)))))
      : empty('camera', 'No photos yet', canAdd ? 'Add one below.' : null),
    canAdd && photoForm(p));
}

// Full-screen viewer for a place's photos, opened at photos[start]. Swipe or
// scroll sideways, or use the arrow keys, to move between them. A modified
// click (new tab) still follows the link.
function viewPhotos(e, photos, start) {
  if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  const track = el('div', { class: 'pv-track' }, photos.map(ph => el('figure', {},
    el('img', { src: api.url(ph.urls.view), alt: ph.caption ?? 'Photo', loading: 'lazy' }),
    el('figcaption', {}, ph.caption && el('span', {}, ph.caption),
      el('a', { class: 'pv-credit', href: ph.license_url, target: '_blank', rel: 'noopener license' }, ph.attribution)))));
  const count = el('span', { class: 'pv-count', 'aria-live': 'polite' });
  const prev = el('button', { type: 'button', class: 'pv-nav pv-prev', 'aria-label': 'Previous photo', onclick: () => go(-1) }, icon('chevron-left'));
  const next = el('button', { type: 'button', class: 'pv-nav pv-next', 'aria-label': 'Next photo', onclick: () => go(1) }, icon('chevron-right'));
  const dlg = el('dialog', { class: 'photo-viewer', 'aria-label': 'Photos' },
    track, count,
    el('button', { type: 'button', class: 'pv-close', 'aria-label': 'Close (Esc)', onclick: () => dlg.close() }, icon('x')),
    photos.length > 1 && [prev, next]);
  const at = () => Math.round(track.scrollLeft / track.clientWidth);
  const show = (i, behavior = 'smooth') => track.scrollTo({ left: i * track.clientWidth, behavior });
  const go = d => show(Math.max(0, Math.min(photos.length - 1, at() + d)));
  const update = () => {
    const i = at();
    count.textContent = `${i + 1} / ${photos.length}`;
    prev.disabled = i === 0;
    next.disabled = i === photos.length - 1;
  };
  track.addEventListener('scroll', update, { passive: true });
  dlg.addEventListener('keydown', ev => {
    if (ev.key === 'ArrowLeft') { ev.preventDefault(); go(-1); }
    else if (ev.key === 'ArrowRight') { ev.preventDefault(); go(1); }
    else if (ev.key === 'Escape') ev.preventDefault(), dlg.close(); // and keep the panel open
    ev.stopPropagation();
  });
  dlg.addEventListener('click', ev => { if (ev.target === dlg || ev.target.tagName === 'FIGURE') dlg.close(); });
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  show(start, 'instant');
  update();
}

// Upload: the browser makes the two JPEGs the API takes (photo.js) as soon
// as a file is picked, so the form can say what will be sent.
function photoForm(p) {
  const file = el('input', { type: 'file', name: 'file', accept: 'image/*', required: true });
  const caption = el('input', { name: 'caption', maxlength: 500 });
  const info = el('p', { class: 'muted small-print', 'aria-live': 'polite' });
  const usePos = el('input', { type: 'checkbox', name: 'use-position', checked: true });
  const posRow = el('label', { class: 'toggle-row', hidden: true }, usePos,
    el('span', {}, 'Include where it was taken', el('small', {})));
  const label = el('span', {}, 'Upload');
  let ready = null; // the prepared photo, or a promise of it, for the file picked now

  file.addEventListener('change', () => {
    posRow.hidden = true;
    info.textContent = '';
    if (!file.files[0]) { ready = null; return; }
    info.textContent = 'Preparing…';
    const job = ready = preparePhoto(file.files[0]);
    job.then(ph => {
      if (ready !== job) return;
      const kb = b => `${Math.round(b.size / 1024)} KB`;
      info.textContent = [`${ph.width}×${ph.height} px, ${kb(ph.view)} (thumbnail ${kb(ph.thumb)})`,
        ph.takenAt && `taken ${new Date(ph.takenAt).toLocaleString()}`].filter(Boolean).join(' · ');
      if (ph.lat != null) {
        posRow.querySelector('small').textContent = `${ph.lat.toFixed(5)}, ${ph.lon.toFixed(5)}, from the photo`;
        posRow.hidden = false;
      }
    }, err => { if (ready === job) info.textContent = err.message; });
  });

  return el('details', { ontoggle: revealOnOpen },
    el('summary', {}, icon('camera'), 'Add a photo'),
    el('form', { class: 'stack', onsubmit: onSubmit(async () => {
      const ph = await ready;
      const fd = new FormData();
      fd.append('view', ph.view, 'view.jpg');
      fd.append('thumb', ph.thumb, 'thumb.jpg');
      if (caption.value.trim()) fd.append('caption', caption.value.trim());
      if (ph.takenAt) fd.append('taken_at', ph.takenAt);
      if (ph.lat != null && usePos.checked) { fd.append('lat', ph.lat); fd.append('lon', ph.lon); }
      label.textContent = 'Uploading…';
      let r;
      try {
        r = await api.req('POST', `/v1/places/${encodeURIComponent(p.id)}/photos`, fd, { form: true, okStatuses: [409] });
      } finally { label.textContent = 'Upload'; }
      // 409: this exact photo is already here (say, a retry whose answer got lost).
      toast(r.status === 409 ? 'This photo is already on this place' : 'Photo uploaded', 'success');
      openPlace(p.id, { keepScroll: true });
    }) },
      el('label', {}, el('span', {}, 'Photo'), file),
      info,
      posRow,
      el('label', {}, el('span', {}, 'Caption'), caption),
      el('p', { class: 'muted small-print' }, 'The photo must be your own, not made by AI. It is published under ',
        el('a', { href: 'https://creativecommons.org/licenses/by-sa/4.0/', target: '_blank', rel: 'noopener license' }, 'CC BY-SA 4.0'),
        ` with your username${state.me ? ` (${state.me.username})` : ''} as credit.`),
      el('button', { class: 'primary', type: 'submit' }, icon('upload'), label)));
}

// ---------- create / edit places ----------
// The form and the details view live in form.js.

initForms({
  el, btn, state, api, toast, onSubmit, showPanel, closePanel, openPlace, loadPlaces,
  setPicking, kindLabel, kindIco, reportEdit, coveredPadding,
});

// summary: what was changed, for the toast.
function reportEdit(res, summary) {
  const lines = [`Edit ${res.status}${res.rev ? ` (rev ${res.rev})` : ''}${summary && res.status !== 'rejected' ? `: ${summary}` : ''}`];
  if (res.error) lines.push(res.error);
  for (const c of res.conflicts ?? [])
    lines.push(`Conflict on ${c.field}: ${c.won ? 'your newer value was kept' : 'a newer value from someone else was kept'}`);
  toast(lines.join('\n'), res.status === 'rejected' ? 'error' : 'success');
}

async function deletePlace(p) {
  if (!confirm(`Delete ${p.name ?? 'this place'}? It can be restored later.`)) return;
  await guard(async () => {
    const res = await api.edit({ op: 'delete', place_id: p.id, base_rev: p.rev });
    reportEdit(res);
    loadPlaces();
    openPlace(p.id, { keepScroll: true });
  });
}

// Moderators: open a removal request and accept it at once. That gives the
// OSM place a linked place of ours and deletes it, which can be restored.
async function removeOsmPlace(p) {
  const reason = prompt(`Remove ${p.name ?? 'this place'} from the map? It can be restored later.\nReason (optional, kept in the moderation log):`);
  if (reason === null) return;
  await guard(async () => {
    let req;
    try {
      req = await api.post('/v1/removal-requests', { target_type: 'place', target_id: p.id, ...(reason.trim() && { reason }) });
    } catch (err) {
      if (err.status !== 409) throw err;
      toast('You already reported this place; accept it under Moderation, Removal requests');
      return;
    }
    await api.post(`/v1/removal-requests/${req.id}/decision`, { accept: true });
    toast('Place removed', 'success');
    loadPlaces();
    openPlace(req.target_id ?? p.id, { keepScroll: true });
  });
}

async function restorePlace(p) {
  await guard(async () => {
    const res = await api.edit({ op: 'restore', place_id: p.id, base_rev: p.rev });
    reportEdit(res);
    loadPlaces();
    openPlace(p.id, { keepScroll: true });
  });
}

function startAddPlace() {
  if (!state.me) { toast('Log in to add a place', 'error'); return; }
  stopMeasure();
  if (state.picking) { setPicking(null); return; }
  closePanel();
  setPicking(ll => { showPick(ll); placeForm({ latlng: ll }); }, 'Click the map to place the new point');
}
$('#add-btn').prepend(icon('map-pin-plus'));
$('#add-btn').addEventListener('click', startAddPlace);

// ---------- history ----------

async function showHistory(id) {
  await guard(async () => {
    const h = await api.get(`/v1/places/${encodeURIComponent(id)}/history`);
    const canRevert = hasRole(...TRUSTED);
    const latest = h.revisions[0]?.rev;
    showPanel(
      el('h2', {}, 'History'),
      el('div', { class: 'actions' }, btn('chevron-left', 'Back', { onclick: () => openPlace(id) })),
      h.revisions.map(r => el('div', { class: 'item' },
        el('div', {}, el('strong', {}, `rev ${r.rev}`), ' ', r.status === 'deleted' ? el('span', { class: 'badge deleted' }, 'deleted') : '',
          r.reverts_rev ? el('span', { class: 'badge' }, `reverts to rev ${r.reverts_rev}`) : ''),
        el('div', {}, 'changed: ', (r.changed ?? []).join(', ') || '–'),
        el('div', { class: 'meta' }, `${r.changeset.user} · made ${new Date(r.made_at).toLocaleString()}`,
          r.changeset.client ? ` · ${r.changeset.client}` : '', r.changeset.comment ? ` · “${r.changeset.comment}”` : ''),
        el('details', {}, el('summary', {}, 'state after this revision'),
          el('pre', {}, JSON.stringify({
            kind: r.kind, name: r.name, geom: r.geom, attrs: r.attrs, osm: r.osm, parent_id: r.parent_id }, null, 2))),
        canRevert && r.rev !== latest && btn('restore', `Revert to rev ${r.rev}`, { class: 'small', onclick: () => guard(async () => {
          if (!confirm(`Make the place look like rev ${r.rev} again?`)) return;
          const res = await api.post(`/v1/places/${id}/revert`, { to_rev: r.rev });
          reportEdit(res);
          loadPlaces();
          showHistory(id);
        }) }))));
  });
}

// ---------- kinds filter ----------

function saveKinds() {
  storeSet('mivport.kinds', [...state.enabled]);
  $('#filter-btn').classList.toggle('active', state.enabled.size < state.kinds.length);
  // Changing the filter means wanting to see it: a kind focus ends.
  if (state.focus) exitFocus();
  else loadPlaces();
}

function showKinds() {
  const groups = {};
  for (const k of state.kinds) (groups[k.group] ??= []).push(k);
  const setAll = on => { state.enabled = new Set(on ? state.kinds.map(k => k.name) : []); saveKinds(); showKinds(); };
  const f = state.focus;
  showPanel(
    el('h2', {}, 'Kinds on the map'),
    f && el('div', { class: 'focus-note' }, focusIco(f),
      el('span', {}, 'The map shows only ', el('strong', {}, f.label), ' for now. These are your usual kinds.'),
      btn('x', 'Show these again', { class: 'small', onclick: () => { exitFocus(); showKinds(); } })),
    el('p', { class: 'muted' }, 'Zoomed out only some groups show: ' +
      GROUP_ZOOMS.filter(([g, z]) => z > 0 && groups[g]).map(([g, z]) => `${GROUP_LABELS[g] ?? g} from zoom ${z}`).join(', ') + '. ' +
      'Full color with a heavier halo: a mivport place. Lighter: OSM only. Grey and dashed: deleted.'),
    el('div', { class: 'actions' },
      btn('eye', 'All', { class: 'small', onclick: () => setAll(true) }),
      btn('eye-off', 'None', { class: 'small', onclick: () => setAll(false) })),
    Object.entries(groups).map(([g, ks]) => el('div', { class: 'kind-group' },
      el('strong', {}, el('span', { class: `swatch g-${g}` }), GROUP_LABELS[g] ?? g),
      el('div', { class: 'checks' }, ks.map(k => el('label', {},
        el('input', { type: 'checkbox', checked: state.enabled.has(k.name), onchange: e => {
          e.target.checked ? state.enabled.add(k.name) : state.enabled.delete(k.name);
          saveKinds();
        } }), kindIco(k.name), k.label))))));
  ownPanel('kinds');
}
$('#filter-btn').prepend(icon('filter'));
$('#filter-btn').addEventListener('click', () => { if (!closeOwnPanel('kinds')) showKinds(); });

// ---------- kind focus ----------
// Choosing "Supermarkets" in search: the map shows only that kind (or a
// group's kinds), at every zoom, framed on the nearest ones, until the
// chip's × or Esc. It is a temporary view, not a filter edit: the saved
// Kinds filter (state.enabled) is left alone and applies again on exit.
// Kept in the address (#kind=supermarket, #kind=group:shore) for a reload.

const FOCUS_NEAREST = 6;   // framed on this many of the nearest
const FOCUS_ENOUGH = 6;    // ... unless the view already shows this many

// 'supermarket' or 'group:shore' -> the focus, or null if the API has no such kind.
function focusOf(id) {
  if (id.startsWith('group:')) {
    const g = id.slice(6);
    const ks = state.kinds.filter(k => k.group === g).map(k => k.name);
    return ks.length ? { id, kinds: new Set(ks), label: GROUP_LABELS[g] ?? g, group: g } : null;
  }
  const k = state.kindBy[id];
  return k ? { id, kinds: new Set([id]), label: pluralLabel(k.label), kind: id, group: k.group } : null;
}
function focusIco(f, cls) { return f.kind ? kindIco(f.kind, cls) : groupIco(f.group, cls); }

const chip = el('div', { class: 'focus-chip', id: 'focus-chip', hidden: true, role: 'status' });
$('#bar .search').after(chip);

function renderChip() {
  const f = state.focus;
  chip.hidden = !f;
  document.documentElement.classList.toggle('kind-focus', !!f);
  setFocused(!!f);
  if (!f) { chip.replaceChildren(); return; }
  chip.replaceChildren(
    el('button', { type: 'button', class: 'focus-show', title: `Show the nearest ${f.label.toLowerCase()}`, onclick: () => frameFocus() },
      focusIco(f), el('span', { class: 'focus-label' }, f.label), el('span', { class: 'focus-count' })),
    el('button', { type: 'button', class: 'focus-x', title: 'Show all your kinds again (Esc)',
      'aria-label': `Stop showing only ${f.label}`, onclick: () => exitFocus() }, icon('x')));
}

function showFocusCount(n, truncated = false) {
  const f = state.focus;
  const count = `${n.toLocaleString()}${truncated ? '+' : ''} in view`;
  setStatus(`${f.label} · ${count}`);
  const c = chip.querySelector('.focus-count');
  if (c) c.textContent = ` · ${count}`; // shown on a phone, where the status is hidden in focus
}

function enterFocus(id, { frame = true } = {}) {
  const f = focusOf(id);
  if (!f) return false;
  state.focus = f;
  renderChip();
  syncHash();
  if (frame) frameFocus();
  loadPlaces();
  return true;
}

function exitFocus() {
  if (!state.focus) return;
  state.focus = null;
  renderChip();
  syncHash();
  loadPlaces();
}

// Move the map to the nearest few of the focused kind(s), unless enough of
// them are in view already.
async function frameFocus() {
  const f = state.focus;
  const c = mapCenter();
  let pts;
  const entries = searchIndex.ofKinds(f.kinds);
  if (entries) {
    const b = viewBounds();
    let n = 0;
    for (const e of entries) if (e.lat >= b.south && e.lat <= b.north && e.lon >= b.west && e.lon <= b.east && ++n >= FOCUS_ENOUGH) return;
    const cos = Math.cos(c.lat * Math.PI / 180);
    const d = e => ((e.lon - c.lng) * cos) ** 2 + (e.lat - c.lat) ** 2;
    pts = entries.map(e => [d(e), e]).sort((a, b) => a[0] - b[0]).slice(0, FOCUS_NEAREST).map(([, e]) => ({ lat: e.lat, lng: e.lon }));
  } else {
    if (inView(state.features.filter(x => f.kinds.has(x.properties.kind))) >= FOCUS_ENOUGH) return;
    const fc = await guard(() => api.get(`/v1/places/near?lat=${c.lat.toFixed(5)}&lon=${c.lng.toFixed(5)}` +
      `&radius_m=500000&limit=${FOCUS_NEAREST}&kind=${[...f.kinds].join(',')}`));
    if (!fc || state.focus !== f) return;
    pts = fc.features.map(x => ({ lat: x.geometry.coordinates[1], lng: x.geometry.coordinates[0] }));
  }
  if (!pts.length) { toast(`No ${f.label.toLowerCase()} in the database yet`); return; }
  frameOn(pts, coveredPadding(), { maxZoom: 14, minZoom: 5 });
}

// The address: #place=<id> for the open place, kind=<focus> for a kind focus.
function syncHash() {
  const parts = [];
  if (state.current) parts.push(`place=${encodeURIComponent(state.current)}`);
  if (state.focus) parts.push(`kind=${encodeURIComponent(state.focus.id)}`);
  const h = parts.length ? '#' + parts.join('&') : '';
  if (h !== location.hash) history.replaceState(null, '', h || location.pathname + location.search);
}

// ---------- search (whole database via search.js; on-screen places until its index is ready) ----------

const search = $('#search');
const results = el('ul', { class: 'search-results', id: 'search-results', role: 'listbox', hidden: true,
  onmousedown: e => e.preventDefault() }); // keep focus in the input
search.parentNode.append(results);
search.setAttribute('role', 'combobox');
search.setAttribute('aria-autocomplete', 'list');
search.setAttribute('aria-controls', 'search-results');
search.setAttribute('aria-expanded', 'false');
let hits = [], active = -1;

const searchIndex = createSearchIndex(api, { kinds: () => state.kinds });
window.__search = searchIndex; // for the browser tests
api.onwrite = () => searchIndex.markDirty(); // our own edits: re-sync on the next focus
searchIndex.onChange(() => {
  if (document.activeElement === search && search.value.trim()) renderResults();
  // The map switches to the index once it is ready, and redraws when it changes.
  if (searchIndex.status().state === 'ready' && !drawnKey?.endsWith(`@${searchIndex.version()}`)) {
    clearTimeout(loadTimer);
    loadTimer = setTimeout(loadPlaces, 50);
  }
});

function mapCenter() {
  const b = viewBounds();
  return { lat: (b.south + b.north) / 2, lng: (b.west + b.east) / 2 };
}

// Fallback until the index is ready: the places loaded on the map.
function findOnScreen(q) {
  q = fold(q.trim());
  if (!q) return [];
  const scored = [];
  for (const f of state.features) {
    const p = f.properties;
    const name = fold(p.name);
    const score = name.startsWith(q) ? 0 : name.split(/[\s\-/]+/).some(w => w.startsWith(q)) ? 1
      : name.includes(q) ? 2 : fold(kindLabel(p.kind)).includes(q) ? 3 : -1;
    if (score >= 0) scored.push([score, p.name ?? '', p]);
  }
  scored.sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1]));
  return scored.slice(0, 20).map(([score, , p]) => ({ id: p.id, name: p.name, kind: p.kind, dist: null, viaKind: score === 3 }));
}

function searchNote() {
  const s = searchIndex.status();
  if (s.state === 'loading' && s.progress) {
    const p = s.progress;
    return `${p.text}${p.pct != null ? ` ${p.pct}%` : p.count ? ` ${p.count.toLocaleString()}` : ''} · showing places on the map for now`;
  }
  if (s.state === 'failed') return `Only places on the map: ${s.note}`;
  if (s.state === 'ready' && s.stale) return 'The place index predates the latest OSM import';
  return null;
}

let searchTimer = null;
function scheduleResults() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(renderResults, 40);
}

// The rows of the dropdown: kinds the query names ("Supermarkets"), then
// places, then a way out of a kind focus. hits[i] is {type: 'kind' | 'place' | 'exit', …}.
const KIND_NEAREST = 3; // places of a named kind shown under its row

function kindRows(q, center) {
  const rows = matchKinds(q, state.kinds, g => GROUP_LABELS[g]);
  if (!rows.length) return [];
  const all = searchIndex.kindCounts(), here = searchIndex.kindCountsIn(viewBounds());
  return rows.map(r => {
    const sum = m => m && r.kinds.reduce((n, k) => n + (m.get(k) ?? 0), 0);
    const id = r.type === 'group' ? `group:${r.id}` : r.id;
    return { type: 'kind', id, kinds: r.kinds, group: r.type === 'group' ? r.id : null,
      label: r.type === 'group' ? r.label : pluralLabel(r.label), total: sum(all), here: sum(here) };
  });
}

// The nearest few places of a kind row's kinds (from the index, else the map).
function nearestOf(row, center) {
  const set = new Set(row.kinds);
  const entries = searchIndex.ofKinds(set);
  const list = entries ?? state.features.filter(f => set.has(f.properties.kind)).map(f => ({ ...f.properties,
    lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] }));
  const cos = Math.cos(center.lat * Math.PI / 180);
  return list.map(e => {
    const dx = (e.lon - center.lng) * cos, dy = e.lat - center.lat;
    return [dx * dx + dy * dy, e];
  }).sort((a, b) => a[0] - b[0]).slice(0, KIND_NEAREST).map(([d2, e]) => ({
    id: e.id, name: e.name, kind: e.kind, dist: Math.sqrt(d2) * 111_195,
    bearing: ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((Math.atan2((e.lon - center.lng) * cos, e.lat - center.lat) * 180 / Math.PI) + 360) % 360 / 45) % 8],
  }));
}

function renderResults() {
  clearTimeout(searchTimer);
  searchTimer = null;
  const q = search.value;
  if (!q.trim()) { hits = []; active = -1; closeResults(); return; }
  searchIndex.ensure();
  const center = mapCenter();
  const kinds = kindRows(q, center);
  const indexed = searchIndex.find(q, center);
  let places = indexed ?? findOnScreen(q);
  // A kind word: its row, its nearest few, then places of other kinds named
  // like it. Not every place of the kind ("ICA Supermarket …" 200 km off):
  // the row stands for those.
  if (kinds.length) {
    const near = nearestOf(kinds[0], center);
    const covered = new Set(kinds.flatMap(r => r.kinds));
    places = [...near.map(h => ({ ...h, nearest: true })),
      ...places.filter(h => !h.viaKind && !covered.has(h.kind)).slice(0, 8)];
  }
  hits = [...kinds, ...places.map(h => ({ type: 'place', ...h }))];
  if (state.focus) hits.push({ type: 'exit' });
  active = hits.length ? 0 : -1;
  const note = searchNote();
  const f = state.focus;
  results.replaceChildren(...hits.map((h, i) => {
    const attrs = { id: `sr-${i}`, role: 'option', 'aria-selected': String(i === active) };
    if (h.type === 'kind') {
      const counts = h.total == null ? 'Show them all on the map'
        : `${h.total.toLocaleString()} in the database · ${h.here.toLocaleString()} in view`;
      return el('li', { ...attrs, class: 'kind-row' },
        el('button', { type: 'button', tabindex: -1, onclick: () => choose(i), 'data-kind': h.id },
          h.group ? groupIco(h.group, 'md') : kindIco(h.kinds[0], 'md'),
          el('span', { class: 'two' }, el('span', { class: 'name' }, h.label), el('span', { class: 'sub' }, counts)),
          el('span', { class: 'go' }, f?.id === h.id ? 'Shown' : 'Show', icon('map-pin'))));
    }
    if (h.type === 'exit') {
      return el('li', { ...attrs, class: 'exit-row' },
        el('button', { type: 'button', tabindex: -1, onclick: () => choose(i) },
          icon('x'), el('span', { class: 'name' }, `Stop showing only ${f.label}`)));
    }
    const hidden = !f && state.enabled.size && !state.enabled.has(h.kind);
    return el('li', attrs,
      el('button', { type: 'button', tabindex: -1, onclick: () => choose(i), 'data-id': h.id },
        kindIco(h.kind),
        // A nameless place under its kind row: called by its kind, in grey.
        h.name ? el('span', { class: 'name' }, h.name)
          : el('span', { class: 'name muted' }, h.nearest ? kindLabel(h.kind) : '(no name)'),
        el('span', { class: 'meta' }, [h.name || !h.nearest ? kindLabel(h.kind) : null,
          h.dist != null ? distanceHint(h.dist, h.bearing) : null].filter(Boolean).join(' · '),
          hidden && el('span', { class: 'filtered', title: 'This kind is hidden by the Kinds filter' }, ' · hidden by filter'))));
  }));
  if (!kinds.length && !places.length)
    results.prepend(el('li', { class: 'none' }, indexed
      ? `No places match “${q.trim()}”`
      : `No match among the ${state.features.length} places on the map`));
  if (note) results.append(el('li', { class: 'note', role: 'presentation' }, note));
  results.hidden = false;
  search.setAttribute('aria-expanded', 'true');
  markActive();
}

function markActive() {
  results.querySelectorAll('[role=option]').forEach(li => li.setAttribute('aria-selected', String(li.id === `sr-${active}`)));
  if (active >= 0) {
    search.setAttribute('aria-activedescendant', `sr-${active}`);
    document.getElementById(`sr-${active}`)?.scrollIntoView({ block: 'nearest' });
  } else search.removeAttribute('aria-activedescendant');
}

function closeResults() {
  results.hidden = true;
  search.setAttribute('aria-expanded', 'false');
  search.removeAttribute('aria-activedescendant');
}

function choose(i) {
  const h = hits[i];
  if (!h) return;
  closeResults();
  search.blur();
  if (h.type === 'kind') {
    search.value = ''; // the chip stands for it now
    if (state.focus?.id === h.id) frameFocus(); else enterFocus(h.id);
    return;
  }
  if (h.type === 'exit') { exitFocus(); return; }
  // A place of another kind ends a kind focus (else it wouldn't show).
  if (state.focus && !state.focus.kinds.has(h.kind)) exitFocus();
  // Opens it even when its kind is filtered out; zoom 13 loads services too.
  openPlace(h.id, { zoom: Math.max(mapZoom(), 13) });
}

search.addEventListener('input', scheduleResults);
search.addEventListener('focus', () => {
  searchIndex.ensure();
  searchIndex.syncIfStale(); // a minute old, or after our own edits
  if (search.value.trim()) renderResults();
});
search.addEventListener('blur', closeResults);
search.addEventListener('keydown', e => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (results.hidden) { renderResults(); return; }
    if (!hits.length) return;
    active = (active + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % hits.length;
    markActive();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (searchTimer) renderResults(); // typed faster than the debounce
    choose(Math.max(active, 0));
  } else if (e.key === 'Escape') {
    e.preventDefault();
    if (!results.hidden) closeResults();
    else if (search.value) { search.value = ''; search.blur(); }
    else if (state.focus) exitFocus();
    else search.blur();
  }
});

// ---------- locate me ----------

const locateBtn = $('#locate-btn');
locateBtn.append(icon('locate'));
locateBtn.addEventListener('click', () => {
  if (!navigator.geolocation) { toast('This browser cannot tell your position', 'error'); return; }
  if (locateBtn.classList.contains('busy')) return;
  locateBtn.classList.add('busy');
  setIcon(locateBtn, 'spinner');
  const done = () => { locateBtn.classList.remove('busy'); setIcon(locateBtn, 'locate'); };
  navigator.geolocation.getCurrentPosition(pos => {
    done();
    locateBtn.classList.add('active');
    const acc = pos.coords.accuracy;
    const { coarse } = showMyPosition({ lat: pos.coords.latitude, lng: pos.coords.longitude }, acc);
    if (coarse) toast(`Location is approximate (±${acc >= 10000 ? Math.round(acc / 1000) : (acc / 1000).toFixed(1)} km)`);
  }, err => {
    done();
    toast(err.code === err.PERMISSION_DENIED ? 'Location access was denied' : `Could not get your position: ${err.message}`, 'error');
  }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
});

// ---------- measure ----------
// measure.js: while measuring, map clicks add points (map.js sends them there).

initMeasure({ onStart: () => { if (state.picking) setPicking(null); } });

// ---------- keyboard ----------

document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
  if (e.key === 'Escape' && state.picking) { setPicking(null); return; }
  if (e.key === 'Escape' && closeThemePop()) return;
  const t = e.target;
  if (t.closest?.('input, textarea, select, [contenteditable]')) return;
  if (e.key === 'Escape' && measuring()) { stopMeasure(); return; }
  if (e.key === 'Backspace' && measuring()) { e.preventDefault(); undoMeasure(); return; }
  if (e.key === 'Escape' && !$('#panel').hidden) closePanel();
  else if (e.key === 'Escape' && state.focus) exitFocus();
  else if (e.key === '/') { e.preventDefault(); search.focus(); search.select(); }
  else if (e.key === 'n' || e.key === 'a') startAddPlace();
  else if (e.key === 'm') toggleMeasure();
});

// ---------- login ----------

$('#user-btn').prepend(icon('log-in'));
$('#user-btn').addEventListener('click', () => {
  if (closeOwnPanel('user')) return;
  if (state.me) {
    const keys = el('section', {}, el('p', { class: 'muted' }, 'Loading API keys…'));
    showPanel(
      el('h2', {}, state.me.username),
      el('p', {}, 'Role: ', el('strong', {}, state.me.role)),
      el('div', { class: 'actions' },
        hasRole(...TRUSTED) && btn('shield', 'Moderation', { onclick: () => { location.href = 'mod.html'; } }),
        btn('log-out', 'Log out', { onclick: () => guard(async () => {
        await api.del('/v1/auth/token').catch(() => {});
        api.setToken(null);
        setUser(null);
        closePanel();
        toast('Logged out', 'success');
      }) })),
      keys,
      !hasRole('admin') && el('div', { class: 'actions' },
        btn('trash', 'Delete account…', { class: 'danger', onclick: showDeleteAccount })));
    ownPanel('user');
    renderApiKeys(keys);
    return;
  }
  showLogin();
});

function showLogin(name = '') {
  const username = el('input', { name: 'username', autocomplete: 'username', required: true, value: name });
  const password = el('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true });
  showPanel(
    el('h2', {}, 'Log in'),
    el('form', { class: 'stack', onsubmit: onSubmit(async () => {
      const t = await api.post('/v1/auth/token', { username: username.value, password: password.value, client: 'mivport-client' });
      api.setToken(t.token);
      await refreshMe();
      closePanel();
      toast(`Logged in as ${state.me.username}`, 'success');
    }) },
      el('label', {}, el('span', {}, 'Username'), username),
      el('label', {}, el('span', {}, 'Password'), password),
      el('div', { class: 'actions' },
        el('button', { class: 'primary', type: 'submit' }, icon('log-in'), 'Log in'),
        btn('user-plus', 'Create account', { onclick: () => showSignup(username.value) }))),
    el('p', {}, el('a', { href: api.url('/reset'), target: '_blank', rel: 'noopener' }, 'Forgot your password?')));
  ownPanel('user');
  (name ? password : username).focus();
}

// The account exists once the link in the mail is confirmed (the API's /verify page).
function showSignup(name = '') {
  const username = el('input', { name: 'username', autocomplete: 'username', required: true, minlength: 2, maxlength: 40, value: name });
  const email = el('input', { name: 'email', type: 'email', autocomplete: 'email', required: true, maxlength: 254 });
  const password = el('input', { name: 'password', type: 'password', autocomplete: 'new-password', required: true, minlength: 10, maxlength: 200 });
  showPanel(
    el('h2', {}, 'Create account'),
    el('form', { class: 'stack', onsubmit: onSubmit(async () => {
      await api.post('/v1/auth/register', { username: username.value, email: email.value, password: password.value });
      showPanel(
        el('h2', {}, 'Check your mail'),
        el('p', {}, 'We sent a link to ', el('strong', {}, email.value), '. Open it within 24 hours to confirm your account, then log in.'),
        el('div', { class: 'actions' }, btn('log-in', 'Log in', { onclick: () => showLogin(username.value) })));
      ownPanel('user');
    }) },
      el('label', {}, el('span', {}, 'Username (shown with your edits)'), username),
      el('label', {}, el('span', {}, 'Email (never shown to others)'), email),
      el('label', {}, el('span', {}, 'Password (at least 10 characters)'), password),
      el('p', { class: 'muted small-print' }, 'By signing up you accept the ', el('a', { href: 'terms.html', target: '_blank', rel: 'noopener' }, 'terms'),
        '. What you add is public and free for others to use. ', el('a', { href: 'privacy.html', target: '_blank', rel: 'noopener' }, 'How we handle your data'), '.'),
      el('div', { class: 'actions' },
        el('button', { class: 'primary', type: 'submit' }, icon('user-plus'), 'Sign up'),
        btn('log-in', 'Log in instead', { onclick: () => showLogin(username.value) }))));
  ownPanel('user');
  (name ? email : username).focus();
}

function showDeleteAccount() {
  const password = el('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true });
  const content = el('input', { type: 'checkbox', name: 'delete-content' });
  showPanel(
    el('h2', {}, 'Delete account'),
    el('p', {}, 'This deletes your email, password and API keys, and logs you out everywhere. It cannot be undone.'),
    el('p', {}, 'Your edits to places stay, under a random name instead of ', el('strong', {}, state.me.username),
      '. So do your reviews and photos, unless you delete them too. Copies others already downloaded keep your name.'),
    el('form', { class: 'stack', onsubmit: onSubmit(async () => {
      await api.post('/v1/me/delete', { password: password.value, delete_content: content.checked });
      api.setToken(null);
      setUser(null);
      closePanel();
      toast('Account deleted', 'success');
    }) },
      el('label', { class: 'toggle-row' }, content, el('span', {}, 'Also delete all my reviews and photos')),
      el('label', {}, el('span', {}, 'Password'), password),
      el('div', { class: 'actions' },
        el('button', { class: 'danger solid', type: 'submit' }, icon('trash'), 'Delete my account'))));
  ownPanel('user');
}

// ---------- API keys ----------
// Tokens for other apps (scripts, plotters): made here while logged in, so
// the app never needs the password. They never expire; revoke to stop one.

async function renderApiKeys(section, fresh) {
  let tokens;
  try { ({ tokens } = await api.get('/v1/auth/tokens')); }
  catch (err) { section.replaceChildren(el('p', { class: 'muted' }, `Could not load API keys: ${err.message}`)); return; }
  const name = el('input', { name: 'client', required: true, maxlength: 100, placeholder: 'e.g. my plotter script' });
  const date = t => t ? new Date(t).toLocaleDateString() : null;
  section.replaceChildren(
    el('h3', {}, 'API keys'),
    el('p', { class: 'muted' }, 'Let another app use your account without your password. Everything it adds is under your name. Keys do not expire: revoke one to stop it.'),
    fresh && el('div', { class: 'item' },
      el('div', {}, el('strong', {}, `New key for ${fresh.client}`), ': copy it now, it is not shown again.'),
      el('div', { class: 'row' },
        el('input', { readonly: true, value: fresh.token, onfocus: e => e.target.select() }),
        btn('copy', 'Copy', { onclick: () => copyText(fresh.token, 'API key') }))),
    ...tokens.map(t => el('div', { class: 'item' },
      el('div', {}, el('strong', {}, t.client), t.current ? ' (this browser)' : ''),
      el('div', { class: 'meta' },
        `created ${date(t.created_at)}`, ' · ',
        t.last_used ? `last used ${date(t.last_used)}` : 'never used', ' · ',
        t.expires_at ? `expires ${date(t.expires_at)}` : 'never expires',
        !t.current && btn('trash', 'Revoke', { class: 'danger', onclick: () => guard(async () => {
          if (!confirm(`Revoke the key for ${t.client}? Apps using it will be logged out.`)) return;
          await api.del(`/v1/auth/tokens/${t.id}`);
          toast('Key revoked', 'success');
          await renderApiKeys(section);
        }) })))),
    el('form', { class: 'stack', onsubmit: onSubmit(async () => {
      const made = await api.post('/v1/auth/tokens', { client: name.value.trim() });
      await renderApiKeys(section, made);
    }) },
      el('label', {}, el('span', {}, 'New key for app'), name),
      el('div', { class: 'actions' }, el('button', { class: 'primary', type: 'submit' }, icon('plus'), 'Create API key'))));
}

function setUser(me) {
  state.me = me;
  $('#user-btn .label').textContent = me ? `${me.username} (${me.role})` : 'Log in';
  setIcon($('#user-btn'), me ? 'user' : 'log-in');
  $('#user-btn').title = me ? 'Account' : 'Log in or create an account';
  // The moderation page (mod.html) is for trusted users and up.
  $('#mod-btn').hidden = !hasRole(...TRUSTED);
}
$('#mod-btn').prepend(icon('shield'));
$('#mod-btn').addEventListener('click', () => { location.href = 'mod.html'; });

async function refreshMe() {
  if (!api.token) { setUser(null); return; }
  try { setUser(await api.get('/v1/me')); } catch { setUser(null); }
}

// ---------- theme ----------

const themeLabel = id => THEMES.find(t => t.id === id)?.label ?? id;

function showTheme({ theme }) {
  const b = $('#theme-btn');
  b.title = `Map theme: ${themeLabel(theme)}`;
  b.setAttribute('aria-label', b.title);
  for (const c of document.querySelectorAll('.theme-grid > button'))
    c.setAttribute('aria-checked', String(c.dataset.value === theme));
}
setIcon($('#theme-btn'), 'layers');
onThemeChange(showTheme);
showTheme({ theme: getTheme() });

// The theme button opens a popover with all themes; it stays open so you
// can compare, and closes on a click outside or Esc.
function closeThemePop() {
  const pop = $('.theme-pop');
  if (!pop) return false;
  pop.remove();
  $('#theme-btn').setAttribute('aria-expanded', 'false');
  return true;
}
$('#theme-btn').setAttribute('aria-haspopup', 'true');
$('#theme-btn').addEventListener('click', () => {
  if (closeThemePop()) return;
  // Phone: the themes in the sheet.
  if (phone.matches) {
    if (!closeOwnPanel('theme')) { showPanel(el('h2', {}, 'Map theme'), seamarkToggle(), themePicker()); ownPanel('theme'); }
    return;
  }
  document.body.append(el('div', { class: 'theme-pop', role: 'dialog', 'aria-label': 'Map theme' },
    el('span', { class: 'title' }, 'Map theme'), themePicker(), seamarkToggle()));
  $('#theme-btn').setAttribute('aria-expanded', 'true');
  $('.theme-pop [aria-checked=true]')?.focus();
});
document.addEventListener('pointerdown', e => {
  if (!e.target.closest('.theme-pop, #theme-btn')) closeThemePop();
});

// A mini map of a theme, drawn in its own colors (theme.js `swatch`, the
// POI tokens from its data-theme): land, water with a chart's shallow band,
// a park, roads, a label in the map's font, and two place icons.
const SVG = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs, ...kids) {
  const n = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, v);
  n.append(...kids);
  return n;
}
const COAST = 'M74 0C66 12 82 22 70 34S60 50 64 58';
function themeMap(t) {
  const c = t.swatch, cid = `tm-${t.id}`;
  const water = `${COAST}H120V0Z`;
  const glyph = (kind, group, x, y) => {
    const d = glyphPathData(kindGlyph(kind, group));
    const g = svgEl('g', { transform: `translate(${x} ${y}) scale(.62)`, fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
      svgEl('path', { d, stroke: 'var(--poi-halo)', 'stroke-width': 6 }),
      svgEl('path', { d, stroke: `var(--g-${group})`, 'stroke-width': 3 }));
    return g;
  };
  const font = t.map.fonts?.chart ? '"TeX Gyre Termes", "Times New Roman", serif' : 'system-ui, sans-serif';
  const kids = [
    svgEl('defs', {}, svgEl('clipPath', { id: cid }, svgEl('path', { d: water }))),
    svgEl('rect', { width: 120, height: 58, fill: c.land }),
  ];
  if (c.photo) kids.push(  // a hint of fields and forest
    svgEl('path', { d: 'M0 0H40L30 22H0Z', fill: '#4d5a34' }), svgEl('path', { d: 'M40 0H74L68 20L30 22Z', fill: '#5d6640' }),
    svgEl('path', { d: 'M0 22H30L44 58H0Z', fill: '#2e4424' }));
  else kids.push(svgEl('ellipse', { cx: 22, cy: 44, rx: 16, ry: 9, fill: c.park }));
  kids.push(svgEl('path', { d: water, fill: c.water }));
  if (c.band) kids.push(svgEl('path', { d: COAST, fill: 'none', stroke: c.band, 'stroke-width': 9, 'clip-path': `url(#${cid})` }),
    svgEl('path', { d: COAST, fill: 'none', stroke: c.label, 'stroke-width': .7, opacity: .7 }));
  kids.push(
    svgEl('path', { d: 'M0 30C20 28 30 18 50 16S66 8 72 4', fill: 'none', stroke: c.road, 'stroke-width': 2.2 }),
    svgEl('path', { d: 'M18 58C22 44 38 34 66 36', fill: 'none', stroke: c.road, 'stroke-width': 2.2 }),
    svgEl('path', { d: 'M0 12C16 14 28 6 44 0', fill: 'none', stroke: c.major, 'stroke-width': 3.4 }),
    svgEl('text', { x: 8, y: 25, fill: c.label, 'font-size': 8.5, 'font-family': font,
      'font-style': t.map.fonts?.chart ? 'italic' : null, 'font-weight': 600,
      'letter-spacing': t.map.label?.upper ? 1 : null }, t.map.label?.upper ? 'HAVN' : 'Havn'),
    glyph('marina', 'harbour', 84, 10), glyph('anchorage', 'anchoring', 96, 32));
  return svgEl('svg', { viewBox: '0 0 120 58', preserveAspectRatio: 'xMidYMid slice', 'aria-hidden': 'true' }, ...kids);
}

function themePreview(id) {
  return el('span', { class: 'preview', 'data-theme': id }, themeMap(THEMES.find(t => t.id === id)));
}

// Seamarks on or off (map.js remembers it). Every toggle on screen follows.
function seamarkToggle() {
  return el('label', { class: 'toggle-row' },
    el('input', { type: 'checkbox', name: 'seamarks', checked: seamarksShown(), onchange: e => {
      setSeamarks(e.target.checked);
      for (const c of document.querySelectorAll('input[name=seamarks]')) c.checked = e.target.checked;
    } }),
    el('span', {}, 'Show OpenSeaMap seamarks', el('small', {}, 'Buoys, beacons, lights and other marks over the map')));
}

function themePicker() {
  const theme = getTheme();
  return el('div', { class: 'theme-grid', role: 'radiogroup', 'aria-label': 'Theme' },
    THEMES.map(t => el('button', {
      type: 'button', role: 'radio', class: 'theme-card', 'data-value': t.id, 'aria-checked': String(t.id === theme),
      'data-theme': t.id, onclick: () => setTheme(t.id),
    },
      themePreview(t.id),
      el('span', { class: 'name' }, t.label),
      el('span', { class: 'note' }, t.note))));
}

// ---------- feedback ----------

const FEEDBACK_TO = 'mivport@nukifla.com';
const FEEDBACK = [
  { type: 'bug', icon: 'bug', label: 'Report a bug', subject: 'Bug', prompt: 'What happened, and what did you expect?' },
  { type: 'feature', icon: 'lightbulb', label: 'Suggest a feature', subject: 'Feature request', prompt: 'What would you like mivport to do?' },
  { type: 'feedback', icon: 'mail', label: 'Send feedback', subject: 'Feedback', prompt: '' },
];

// A mailto: link with the context a bug report needs filled in below the
// user's text (page, map view, theme, API, account, browser).
function feedbackHref(f) {
  const c = map.getCenter();
  const info = [
    `Page: ${location.href}`,
    `Map: ${c.lat.toFixed(5)}, ${c.lng.toFixed(5)} z${map.getZoom().toFixed(1)}`,
    `Theme: ${getTheme()}${seamarksShown() ? ', seamarks on' : ''}`,
    `API: ${api.base}`,
    `User: ${state.me ? `${state.me.username} (${state.me.role})` : 'not logged in'}`,
    `Screen: ${innerWidth}x${innerHeight} @${devicePixelRatio}x`,
    `Browser: ${navigator.userAgent}`,
  ];
  const body = `${f.prompt ? f.prompt + '\n\n' : ''}\n\n\n-- \n${info.join('\n')}\n`;
  return `mailto:${FEEDBACK_TO}?subject=${encodeURIComponent(`[mivport] ${f.subject}: `)}&body=${encodeURIComponent(body)}`;
}

function feedbackSection() {
  return el('div', { class: 'field' },
    el('span', {}, 'Feedback'),
    el('div', { class: 'feedback-btns' }, ...FEEDBACK.map(f =>
      // Built on click, so the map view and page are the current ones.
      btn(f.icon, f.label, { 'data-feedback': f.type, title: `Opens your email app (to ${FEEDBACK_TO})`,
        onclick: () => { location.href = feedbackHref(f); } }))),
    el('p', { class: 'muted' }, 'Or write to ', el('a', { href: `mailto:${FEEDBACK_TO}` }, FEEDBACK_TO),
      '. All messages are welcome.'));
}

// ---------- settings ----------

$('#settings-btn').append(icon('settings'));
$('#settings-btn').addEventListener('click', () => {
  if (closeOwnPanel('settings')) return;
  const base = el('input', { type: 'url', value: api.base, required: true });
  showPanel(
    el('h2', {}, 'Settings'),
    el('div', { class: 'field' }, el('span', {}, 'Theme'), themePicker()),
    seamarkToggle(),
    measureSettings(),
    el('form', { class: 'stack', onsubmit: onSubmit(async () => {
      api.setBase(base.value);
      api.setToken(null);
      await init();
      toast('API changed', 'success');
    }) },
      el('label', {}, el('span', {}, 'API address'), base),
      el('button', { class: 'primary', type: 'submit' }, icon('check'), 'Save')),
    installButton(() => btn('plus', 'Install app', { title: 'Install mivport as an app on this device' })),
    feedbackSection(),
    el('p', { class: 'muted' }, 'OSM status: ', el('span', { id: 'osm-status' }, '…')),
    el('h3', {}, 'Keyboard'),
    el('dl', { class: 'kv' },
      el('dt', {}, el('kbd', {}, '/')), el('dd', {}, 'Search places'),
      el('dt', {}, el('kbd', {}, 'N')), el('dd', {}, 'Add a place'),
      el('dt', {}, el('kbd', {}, 'M')), el('dd', {}, 'Measure a distance (Backspace takes the last point away)'),
      el('dt', {}, el('kbd', {}, 'Esc')), el('dd', {}, 'Close the panel, cancel picking or measuring, then show all kinds again')),
    el('p', {}, el('a', { href: 'privacy.html', target: '_blank', rel: 'noopener' }, 'Privacy'), ' · ', el('a', { href: 'terms.html', target: '_blank', rel: 'noopener' }, 'Terms'), ' · ', el('a', { href: 'developers.html', target: '_blank', rel: 'noopener' }, 'Developers')));
  ownPanel('settings');
  api.get('/v1/osm/status').then(s => {
    const n = document.getElementById('osm-status');
    if (n) n.textContent = s.imported_at
      ? `${s.feature_count} OSM places from ${s.regions}, data as of ${new Date(s.data_timestamp).toLocaleString()}`
      : 'no OSM import yet';
  }).catch(() => {});
});

// ---------- start ----------

async function init() {
  await guard(async () => {
    // Both say max-age=3600: let the browser keep them.
    const [kinds, attrs] = await Promise.all([api.get('/v1/kinds', { cache: 'default' }), api.get('/v1/attrs', { cache: 'default' })]);
    state.kinds = kinds.kinds;
    state.kindBy = Object.fromEntries(kinds.kinds.map(k => [k.name, k]));
    state.attrs = attrs.attrs;
    const saved = storeGet('mivport.kinds');
    // Drop saved kinds the API no longer has.
    state.enabled = new Set(Array.isArray(saved) ? saved.filter(k => state.kindBy[k]) : kinds.kinds.map(k => k.name));
    $('#filter-btn').classList.toggle('active', state.enabled.size < state.kinds.length);
  });
  await Promise.all([refreshMe(), loadRemovable()]);
  if (state.focus && !focusOf(state.focus.id)) { state.focus = null; renderChip(); } // another API
  openFromHash({ frame: false }); // a reload keeps the view it had
  loadPlaces();
}

// Links like index.html#place=osm:n123 open that place; #kind=supermarket
// (also after &) shows only that kind. Both can be there; the place opens.
function openFromHash({ frame = true } = {}) {
  const h = new URLSearchParams(location.hash.slice(1));
  const kind = h.get('kind'), place = h.get('place');
  if (kind && kind !== state.focus?.id) enterFocus(kind, { frame: frame && !place });
  else if (!kind && state.focus && frame) exitFocus();
  if (place) openPlace(place, { zoom: 14 });
}
window.addEventListener('hashchange', () => openFromHash());
// Back online: load what failed (everything, if the start did).
addEventListener('online', () => { if (state.kinds.length) loadPlaces(); else init(); });

init();
