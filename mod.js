// Moderation page (mod.html): the screens the mivport README lists under
// Moderation, shown only to the roles that can use them. Everything is plain
// API calls with the logged-in user's token; the API checks every role again.
//
//   #requests          removal requests (moderators)
//   #duplicates        possible duplicates from the OSM import (trusted and up)
//   #conflicts         edit conflicts (moderators)
//   #edits             recent edits, with place and changeset reverts
//   #users             all users, loaded while scrolling (admins), and a lookup
//   #user/<n>          a user's role, block state, log and changesets
//   #changeset/<id>    one changeset's revisions

import { Api } from './api.js';
import { icon, kindIcon } from './icons.js';
import { effectiveTheme, onThemeChange } from './theme.js';

const api = new Api();
const $ = sel => document.querySelector(sel);

// ---------- DOM helpers (textContent only, never innerHTML) ----------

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
const btn = (iconName, label, attrs = {}) => el('button', { type: 'button', ...attrs }, icon(iconName), label);

let toastTimer;
function toast(msg, type = 'info') {
  const t = $('#toast');
  t.replaceChildren(icon({ error: 'alert-triangle', success: 'check' }[type] ?? 'info'), el('span', {}, msg));
  t.className = type === 'info' ? '' : type;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, type === 'error' ? 7000 : 3500);
}
$('#toast').addEventListener('click', () => { $('#toast').hidden = true; });

async function guard(fn) {
  try { return await fn(); } catch (err) { toast(err.message, 'error'); console.error(err); }
}

// A button that runs fn, disabled meanwhile.
function action(iconName, label, fn, attrs = {}) {
  const b = btn(iconName, label, { ...attrs, onclick: async () => {
    b.disabled = true;
    try { await guard(fn); } finally { b.disabled = false; }
  } });
  return b;
}

function empty(iconName, title, text) {
  return el('div', { class: 'empty' }, icon(iconName), el('p', { class: 'empty-title' }, title), text && el('p', {}, text));
}
const loading = () => el('p', { class: 'muted mod-loading' }, icon('spinner'), 'Loading…');

const when = d => d ? new Date(d).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '';
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---------- roles ----------

const RANK = { contributor: 0, trusted: 1, moderator: 2, admin: 3 };
let me = null;
const atLeast = role => RANK[me?.role] >= RANK[role];

// ---------- kinds and places ----------

let kindBy = {};
let attrType = {}; // attribute key -> type, from /v1/attrs
const groupOf = kind => kindBy[kind]?.group ?? 'other';
const kindLabel = kind => kindBy[kind]?.label ?? kind ?? '';

function kindIco(kind, cls = '') {
  const group = groupOf(kind);
  return el('span', { class: `kind-ico g-${group} ${cls}`.trim() }, kindIcon(kind, { group }));
}

const mapLink = id => `./#place=${encodeURIComponent(id)}`;

// Places by id, fetched once: {name, kind, status} or {missing: true}.
const places = new Map();
function placeInfo(id) {
  if (!places.has(id)) places.set(id, api.req('GET', `/v1/places/${encodeURIComponent(id)}`, undefined, { okStatuses: [410] })
    .then(r => r.data.feature.properties)
    .catch(() => ({ missing: true })));
  return places.get(id);
}

// A place's icon and name, linked to it on the map (in a new tab, so the
// queue stays open). hint: {name, kind} known already; the rest is fetched.
function placeChip(id, hint = {}) {
  const ico = el('span', {}, kindIco(hint.kind));
  const name = el('span', {}, hint.name ?? 'Loading…');
  const extra = el('span');
  const chip = el('a', { class: 'place-chip', href: mapLink(id), target: '_blank', title: 'Open on the map' }, ico, name, extra);
  placeInfo(id).then(p => {
    if (p.missing) { name.textContent = hint.name ?? `place ${id.slice(0, 8)}`; return; }
    ico.replaceChildren(kindIco(p.kind));
    name.textContent = p.name || hint.name || `Unnamed ${kindLabel(p.kind).toLowerCase()}`;
    if (p.status === 'deleted') extra.replaceChildren(el('span', { class: 'badge deleted' }, 'now deleted'));
  });
  return chip;
}

const userLink = name => name === '(server)' ? el('span', {}, name)
  : el('a', { href: `#user/${encodeURIComponent(name)}` }, name);

// Any JSON value, short.
function value(v) {
  if (v == null) return el('em', { class: 'muted' }, 'not set');
  if (typeof v === 'object') return el('code', { class: 'mod-value' }, JSON.stringify(v));
  return el('span', { class: 'mod-value' }, String(v));
}

// A segmented status filter: [open, accepted, rejected] and so on.
function statusFilter(options, current, onPick) {
  return el('div', { class: 'mod-seg', role: 'radiogroup', 'aria-label': 'Status' },
    options.map(o => el('button', { type: 'button', role: 'radio', 'aria-checked': String(o === current),
      class: o === current ? 'active' : '', onclick: () => onPick(o) }, o[0].toUpperCase() + o.slice(1))));
}

// What an edit result list did, for a toast.
function summarize(results) {
  const n = { applied: 0, unchanged: 0, rejected: 0 };
  for (const r of results) n[r.status] = (n[r.status] ?? 0) + 1;
  const parts = [];
  if (n.applied) parts.push(`${n.applied} applied`);
  if (n.unchanged) parts.push(`${n.unchanged} unchanged`);
  if (n.rejected) parts.push(`${n.rejected} rejected`);
  const errors = results.filter(r => r.error).map(r => r.error);
  return [parts.join(', ') || 'nothing to do', ...new Set(errors)].join('\n');
}

// ---------- tabs and routing ----------

const TABS = [
  { id: 'requests', label: 'Removal requests', icon: 'flag', role: 'moderator', render: showRequests,
    count: () => api.get('/v1/removal-requests?status=open').then(d => d.requests.length) },
  { id: 'duplicates', label: 'Duplicates', icon: 'copy', role: 'trusted', render: showDuplicates,
    count: () => api.get('/v1/link-candidates?status=open').then(d => d.candidates.length) },
  { id: 'conflicts', label: 'Conflicts', icon: 'alert-triangle', role: 'moderator', render: showConflicts,
    count: () => api.get('/v1/conflicts').then(d => d.conflicts.length) },
  { id: 'edits', label: 'Recent edits', icon: 'history', role: 'trusted', render: showEdits },
  { id: 'users', label: 'Users', icon: 'user', role: 'trusted', render: showUsers },
];
// Routes that aren't tabs, and the tab they belong under.
const ROUTES = {
  user: { tab: 'users', render: name => showUser(name) },
  changeset: { tab: 'edits', render: id => showChangeset(id) },
};

const counts = {};
async function refreshCounts() {
  await Promise.all(TABS.filter(t => t.count && atLeast(t.role)).map(async t => {
    try { counts[t.id] = await t.count(); } catch { counts[t.id] = null; }
  }));
  renderTabs();
}

let currentTab = null;
function renderTabs() {
  $('#tabs').replaceChildren(...TABS.filter(t => atLeast(t.role)).map(t => el('a', {
    href: `#${t.id}`, class: 'mod-tab', 'aria-current': t.id === currentTab ? 'page' : null,
  }, icon(t.icon), el('span', {}, t.label), counts[t.id] ? el('span', { class: 'mod-count' }, counts[t.id]) : null)));
}

const view = $('#view');
let renderSeq = 0;
// Each screen renders into view; a screen still loading when the route
// changes checks stale() before writing.
function screen() {
  const seq = ++renderSeq;
  return { stale: () => seq !== renderSeq };
}

function route() {
  const [name, ...rest] = decodeURIComponent(location.hash.slice(1)).split('/');
  const arg = rest.join('/');
  const tab = TABS.find(t => t.id === name);
  const sub = ROUTES[name];
  const first = TABS.find(t => atLeast(t.role));
  if (!tab && !sub) { location.replace(`#${first.id}`); return; }
  currentTab = tab?.id ?? sub.tab;
  renderTabs();
  const needs = TABS.find(t => t.id === currentTab).role;
  if (!atLeast(needs)) {
    view.replaceChildren(empty('shield', 'Not for your role', `This needs ${needs} or above.`));
    return;
  }
  stopMap();
  if (kept?.list.node.isConnected) kept.scroll = window.scrollY;
  window.scrollTo(0, 0);
  tab ? tab.render() : sub.render(arg);
}

// ---------- 1. removal requests (moderators) ----------

let requestStatus = 'open';

async function showRequests() {
  const s = screen();
  const list = el('div', { class: 'mod-list' }, loading());
  view.replaceChildren(
    el('div', { class: 'mod-title' }, el('h2', {}, 'Removal requests'),
      statusFilter(['open', 'accepted', 'rejected'], requestStatus, st => { requestStatus = st; showRequests(); })),
    el('p', { class: 'muted' }, 'People ask for a review, photo or place to be removed. Accepting removes it and closes every other request for it. A place is deleted as a new revision and can be restored; a photo is gone for good and needs an admin.'),
    list);
  await guard(async () => {
    const { requests } = await api.get(`/v1/removal-requests?status=${requestStatus}`);
    if (s.stale()) return;
    if (!requests.length) {
      list.replaceChildren(empty('check', requestStatus === 'open' ? 'Nothing to decide' : `No ${requestStatus} requests`));
      return;
    }
    // Newest decisions first; open ones oldest first (as the API sends them).
    if (requestStatus !== 'open') requests.reverse();
    list.replaceChildren(...requests.map(requestCard));
  });
}

function requestTarget(q) {
  if (q.target_type === 'place') return placeChip(q.target_id);
  // The API has no lookup of one review or photo by id, so only the id shows.
  return el('span', { class: 'muted' }, `${q.target_type} `, el('code', {}, q.target_id));
}

function requestCard(q) {
  const isPhoto = q.target_type === 'photo';
  const canAccept = !isPhoto || atLeast('admin');
  const acceptLabel = { place: 'Delete the place', review: 'Remove the review', photo: 'Delete the photo for good' }[q.target_type] ?? 'Accept';
  const decide = accept => async () => {
    if (accept && !confirm(`${acceptLabel}?${isPhoto ? ' This cannot be undone.' : ''}`)) return;
    try {
      await api.post(`/v1/removal-requests/${q.id}/decision`, { accept });
    } catch (err) {
      if (err.status === 409) { toast(err.message, 'error'); return; }
      throw err;
    }
    toast(accept ? 'Accepted and removed' : 'Rejected; it stays', 'success');
    forget(q.target_id);
    showRequests();
    refreshCounts();
  };
  return el('article', { class: 'mod-card' },
    el('div', { class: 'mod-card-head' },
      el('span', { class: `badge ${q.target_type === 'place' ? 'accent' : ''}` }, q.target_type),
      requestTarget(q),
      q.status !== 'open' ? el('span', { class: `badge ${q.status === 'accepted' ? 'deleted' : 'core'}` }, q.status) : null),
    q.reason ? el('blockquote', { class: 'mod-reason' }, q.reason) : null,
    el('div', { class: 'meta' }, 'asked by ', userLink(q.requested_by), ` · ${when(q.created_at)}`,
      q.decided_by ? [' · decided by ', userLink(q.decided_by), ` · ${when(q.decided_at)}`] : null),
    q.status === 'open' && el('div', { class: 'actions' },
      action('trash', acceptLabel, decide(true), { class: 'danger', disabled: !canAccept,
        title: canAccept ? null : 'Only an admin can remove photos' }),
      action('x', 'Reject', decide(false)),
      !canAccept && el('span', { class: 'muted' }, 'Photos need an admin.')));
}

// ---------- 2. possible duplicates (trusted and up) ----------

let candidateStatus = 'open';

async function showDuplicates() {
  const s = screen();
  const list = el('div', { class: 'mod-list' }, loading());
  const mapBox = el('div', { class: 'mod-map', id: 'dup-map' });
  view.replaceChildren(
    el('div', { class: 'mod-title' }, el('h2', {}, 'Possible duplicates'),
      statusFilter(['open', 'linked', 'dismissed'], candidateStatus, st => { candidateStatus = st; showDuplicates(); })),
    el('p', { class: 'muted' }, 'After each OSM import: our places that look like the same thing as a nearby OSM element. Linking hides the OSM element behind our place (a normal edit that can be reverted). Dismissing means the pair is never proposed again.'),
    mapBox, list);
  await guard(async () => {
    const { candidates } = await api.get(`/v1/link-candidates?status=${candidateStatus}`);
    if (s.stale()) return;
    if (!candidates.length) {
      mapBox.hidden = true;
      list.replaceChildren(empty('check', candidateStatus === 'open' ? 'No possible duplicates' : `None ${candidateStatus}`));
      return;
    }
    if (candidateStatus !== 'open') candidates.reverse();
    const cards = candidates.map(c => candidateCard(c, () => select(c)));
    list.replaceChildren(...cards.map(x => x.card));
    let selected = null;
    function select(c) {
      selected?.classList.remove('selected');
      selected = cards.find(x => x.c === c).card;
      selected.classList.add('selected');
      showPair(mapBox, c);
    }
    select(candidates[0]);
  });
}

function pairSide(label, p, osm) {
  return el('div', { class: 'mod-side' },
    el('div', { class: 'mod-side-label' }, label),
    el('div', { class: 'mod-side-name' },
      el('a', { href: mapLink(p.id), target: '_blank', title: 'Open on the map', class: 'place-chip' },
        kindIco(p.kind, osm ? 'osm' : ''), el('span', {}, p.name || 'no name'))),
    el('div', { class: 'meta' }, kindLabel(p.kind), osm ? ` · ${p.id}` : null));
}

function candidateCard(c, onSelect) {
  const decide = link => async () => {
    try {
      const res = await api.post(`/v1/link-candidates/${c.id}/decision`, { link });
      toast(link ? `Linked${res.result?.rev ? ` (rev ${res.result.rev})` : ''}` : 'Dismissed', 'success');
    } catch (err) {
      // Linked or removed meanwhile: drop it from the list.
      if (err.status === 409 || err.status === 404) toast(`${err.message}. Dropped from the list.`, 'error');
      else throw err;
    }
    showDuplicates();
    refreshCounts();
  };
  const card = el('article', { class: 'mod-card mod-pair', tabindex: 0,
    onclick: e => { if (!e.target.closest('a, button')) onSelect(); },
    onkeydown: e => { if (e.key === 'Enter' && e.target === card) onSelect(); } },
    el('div', { class: 'mod-pair-sides' },
      pairSide('Ours', c.place, false),
      el('div', { class: 'mod-dist' }, `${Math.round(c.distance_m)} m`),
      pairSide('OpenStreetMap', c.osm, true)),
    c.decided_by && el('div', { class: 'meta' }, `${c.status} by `, userLink(c.decided_by), ` · ${when(c.decided_at)}`),
    c.status === 'open' && el('div', { class: 'actions' },
      action('check', 'Link: same place', decide(true), { class: 'primary' }),
      action('x', 'Dismiss: different places', decide(false))));
  return { c, card };
}

// The duplicates map: one MapLibre map, our place and the OSM element as
// kind icons with a line between them.
let map = null, markers = [];
const OFM = 'https://tiles.openfreemap.org/styles/';
const baseStyle = () => OFM + (effectiveTheme() === 'dark' ? 'dark' : 'positron');

function stopMap() {
  if (!map) return;
  map.remove();
  map = null; markers = [];
}

function showPair(box, c) {
  if (typeof maplibregl === 'undefined') { box.hidden = true; return; }
  const a = [c.place.lon, c.place.lat], b = [c.osm.lon, c.osm.lat];
  const line = { type: 'Feature', geometry: { type: 'LineString', coordinates: [a, b] } };
  const draw = () => {
    if (!map.isStyleLoaded()) return;
    const src = map.getSource('pair');
    if (src) src.setData(line);
    else {
      map.addSource('pair', { type: 'geojson', data: line });
      map.addLayer({ id: 'pair', type: 'line', source: 'pair',
        paint: { 'line-color': '#e11d48', 'line-width': 2, 'line-dasharray': [2, 2] } });
    }
  };
  if (!map || map.getContainer() !== box) {
    stopMap();
    map = new maplibregl.Map({ container: box, style: baseStyle(), center: a, zoom: 16,
      attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false });
    map.touchZoomRotate.disableRotation();
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }));
    map.on('style.load', () => draw());
  }
  for (const m of markers) m.remove();
  markers = [
    new maplibregl.Marker({ element: kindIco(c.osm.kind, 'lg mod-marker osm') }).setLngLat(b).addTo(map),
    new maplibregl.Marker({ element: kindIco(c.place.kind, 'lg mod-marker') }).setLngLat(a).addTo(map),
  ];
  markers[0].getElement().title = `OSM: ${c.osm.name ?? kindLabel(c.osm.kind)}`;
  markers[1].getElement().title = `Ours: ${c.place.name ?? kindLabel(c.place.kind)}`;
  draw();
  map.fitBounds([[Math.min(a[0], b[0]), Math.min(a[1], b[1])], [Math.max(a[0], b[0]), Math.max(a[1], b[1])]],
    { padding: 70, maxZoom: 18, duration: 0 });
}
onThemeChange(() => map?.setStyle(baseStyle()));

// ---------- 3. edit conflicts (moderators) ----------

async function showConflicts() {
  const s = screen();
  const list = el('div', { class: 'mod-list' }, loading());
  view.replaceChildren(
    el('div', { class: 'mod-title' }, el('h2', {}, 'Edit conflicts')),
    el('p', { class: 'muted' }, 'Two people changed the same field and the newer edit won. Keep it, or switch to the value that lost (a new revision under a moderation changeset).'),
    list);
  await guard(async () => {
    const { conflicts } = await api.get('/v1/conflicts');
    if (s.stale()) return;
    list.replaceChildren(...conflicts.length ? conflicts.map(conflictCard) : [empty('check', 'No open conflicts')]);
  });
}

function conflictCard(x) {
  const incoming = { label: 'incoming', value: x.incoming_value, made: x.incoming_made_at, who: x.incoming_user };
  const current = { label: 'already there', value: x.current_value, made: x.current_made_at };
  const [won, lost] = x.incoming_won ? [incoming, current] : [current, incoming];
  const side = (title, v, cls) => el('div', { class: `mod-val ${cls}` },
    el('div', { class: 'mod-side-label' }, title),
    value(v.value),
    el('div', { class: 'meta' }, v.label, v.who ? [' from ', userLink(v.who)] : null, v.made ? ` · made ${when(v.made)}` : null));
  const resolve = use => async () => {
    const res = await api.post(`/v1/conflicts/${x.id}/resolve`, { use });
    if (res.result) toast(summarize([res.result]), res.result.status === 'rejected' ? 'error' : 'success');
    else toast('Closed; the newer value stays', 'success');
    forget(x.place_id);
    showConflicts();
    refreshCounts();
  };
  return el('article', { class: 'mod-card' },
    el('div', { class: 'mod-card-head' }, placeChip(x.place_id), el('code', {}, x.field)),
    el('div', { class: 'mod-vals' }, side('Kept (newer)', won, 'won'), side('Lost', lost, 'lost')),
    el('div', { class: 'meta' }, `changeset `, el('a', { href: `#changeset/${x.changeset_id}` }, `#${x.changeset_id}`), ` · ${when(x.created_at)}`),
    el('div', { class: 'actions' },
      action('check', 'Keep the newer value', resolve('winner'), { class: 'primary' }),
      action('restore', 'Use the value that lost', resolve('loser'))));
}

// ---------- 4. recent edits ----------
// /v1/changes is oldest first from a seq, so find the newest seq first
// (probing with limit=1), then read the last page before it.

const PAGE = 200;
let edits = { top: null, from: null, revisions: [] };

async function latestSeq() {
  const has = async since => (await api.get(`/v1/changes?since=${since}&limit=1`)).revisions.length > 0;
  if (!(await has(0))) return 0;
  let lo = 0, hi = 1;
  while (await has(hi)) { lo = hi; hi *= 2; }
  // A revision after lo, none after hi: the newest seq is in (lo, hi].
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (await has(mid)) lo = mid; else hi = mid;
  }
  return hi;
}

async function loadEdits(older) {
  if (!older) edits = { top: await latestSeq(), from: null, revisions: [] };
  const end = older ? edits.from : edits.top;
  const from = Math.max(0, end - PAGE);
  const { revisions } = await api.get(`/v1/changes?since=${from}&limit=${end - from}`);
  edits.from = from;
  edits.revisions.push(...revisions.filter(r => r.seq <= end).reverse());
}

async function showEdits(older = false) {
  const s = screen();
  const list = el('div', { class: 'mod-list' });
  const more = el('div', { class: 'actions' });
  view.replaceChildren(
    el('div', { class: 'mod-title' }, el('h2', {}, 'Recent edits'),
      action('refresh', 'Refresh', () => showEdits(false), { class: 'small' })),
    el('p', { class: 'muted' }, atLeast('moderator')
      ? 'Newest first, by changeset. Restore a place to the revision before an edit, or undo a whole changeset (fields changed later are kept, places it created are deleted).'
      : 'Newest first, by changeset. Restore a place to the revision before an edit.'),
    list, more);
  if (!older || !edits.revisions.length) list.replaceChildren(loading());
  else renderEdits(list);
  await guard(async () => {
    if (!older || edits.top == null) await loadEdits(false);
    else await loadEdits(true);
    if (s.stale()) return;
    renderEdits(list);
    more.replaceChildren(edits.from > 0 ? action('chevron-down', 'Older edits', () => showEdits(true)) : el('span', { class: 'muted' }, 'That is all of them.'));
  });
}

function renderEdits(list) {
  if (!edits.revisions.length) { list.replaceChildren(empty('history', 'No edits yet')); return; }
  // Consecutive revisions of one changeset make one card.
  const groups = [];
  for (const r of edits.revisions) {
    const g = groups.at(-1);
    if (g && g.cs.id === r.changeset.id) g.revs.push(r);
    else groups.push({ cs: r.changeset, revs: [r] });
  }
  list.replaceChildren(...groups.map(g => changesetCard(g.cs, g.revs, { when: g.revs[0].received_at })));
}

// ---------- before and after ----------
// Every revision carries the place's whole state, so what an edit did is
// the difference to the revision before it, from the place's history.

const histories = new Map(); // place id -> Promise of its revisions
function revisionOf(placeId, rev) {
  if (!histories.has(placeId)) {
    const p = api.get(`/v1/places/${encodeURIComponent(placeId)}/history`).then(h => h.revisions);
    p.catch(() => histories.delete(placeId)); // try again next time
    histories.set(placeId, p);
  }
  return histories.get(placeId).then(rs => rs.find(x => x.rev === rev) ?? null);
}
function forget(placeId) {
  if (placeId) { places.delete(placeId); histories.delete(placeId); } else { places.clear(); histories.clear(); }
}

const FIELDS = { name: 'Name', kind: 'Kind', status: 'Status', geom: 'Position', osm: 'OSM element', parent_id: 'Part of' };
const fieldLabel = f => FIELDS[f] ?? (f.startsWith('attrs.')
  ? (k => k[0].toUpperCase() + k.slice(1))(f.slice(6).replace(/_m$/, ' (m)').replaceAll('_', ' '))
  : f);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// The fields that differ between two states (before is null for a new place).
function diff(before, after) {
  const rows = [];
  for (const f of Object.keys(FIELDS)) {
    if (!before && f === 'status') continue;
    if (!same(before?.[f], after[f])) rows.push([f, before?.[f], after[f]]);
  }
  const keys = new Set([...Object.keys(before?.attrs ?? {}), ...Object.keys(after.attrs ?? {})]);
  for (const k of [...keys].sort())
    if (!same(before?.attrs?.[k], after.attrs?.[k])) rows.push([`attrs.${k}`, before?.attrs?.[k], after.attrs?.[k]]);
  return rows;
}

function metres(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// A place's photos, fetched once per place.
const photoLists = new Map();
function photoThumb(placeId, id) {
  if (!photoLists.has(placeId)) photoLists.set(placeId,
    api.get(`/v1/places/${encodeURIComponent(placeId)}/photos`).then(d => d.photos).catch(() => []));
  const box = el('span', { class: 'mod-photo' }, el('code', { class: 'mod-value' }, id));
  photoLists.get(placeId).then(list => {
    const ph = list.find(x => x.id === id);
    box.replaceChildren(ph
      ? el('a', { href: api.url(ph.urls.view), target: '_blank', title: ph.attribution ?? 'Photo' },
        el('img', { src: api.url(ph.urls.thumb), alt: ph.caption ?? 'Photo', loading: 'lazy' }))
      : el('em', { class: 'muted' }, 'photo since removed'));
  });
  return box;
}

// One value of a field, readable. placeId: for photos.
function shown(field, v, placeId) {
  if (v == null || v === '' || (Array.isArray(v) && !v.length)) return el('em', { class: 'muted' }, 'not set');
  if (field === 'kind') return el('span', { class: 'mod-kind' }, kindIco(v), kindLabel(v));
  if (field === 'geom') return el('a', { href: `https://www.openstreetmap.org/?mlat=${v.lat}&mlon=${v.lon}#map=18/${v.lat}/${v.lon}`,
    target: '_blank', rel: 'noopener' }, `${v.lat.toFixed(5)}, ${v.lon.toFixed(5)}`);
  if (field === 'osm' && v.type) return el('a', { href: `https://www.openstreetmap.org/${v.type}/${v.id}`, target: '_blank', rel: 'noopener' }, `${v.type} ${v.id}`);
  if (field === 'parent_id') return placeChip(v);
  if (field.startsWith('attrs.') && attrType[field.slice(6)] === 'photo' && typeof v === 'string') return photoThumb(placeId, v);
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (Array.isArray(v) && v.every(x => typeof x !== 'object')) return v.join(', ');
  if (typeof v === 'object') return el('code', { class: 'mod-value' }, JSON.stringify(v));
  return el('span', { class: 'mod-text' }, String(v));
}

function diffTable(before, after) {
  const pid = after.place_id;
  const rows = diff(before, after);
  if (!rows.length) return el('p', { class: 'muted' }, 'No visible change.');
  return el('div', { class: `mod-diff${before ? '' : ' new'}`, role: 'table' },
    el('div', { class: 'mod-diff-row mod-diff-head', role: 'row' },
      el('span', { role: 'columnheader' }, ''), before ? el('span', { role: 'columnheader' }, 'Before') : null, el('span', { role: 'columnheader' }, before ? 'After' : 'Set to')),
    rows.map(([f, a, b]) => el('div', { class: 'mod-diff-row', role: 'row' },
      el('span', { class: 'mod-diff-field', role: 'rowheader' }, fieldLabel(f),
        f === 'geom' && a && b ? el('span', { class: 'muted' }, ` moved ${Math.round(metres(a, b))} m`) : null),
      before ? el('span', { class: 'mod-diff-old', role: 'cell' }, shown(f, a, pid)) : null,
      el('span', { class: 'mod-diff-new', role: 'cell' }, shown(f, b, pid)))));
}

// Fills box with the revision's before/after once it scrolls near the view.
const diffQueue = new IntersectionObserver(entries => {
  for (const e of entries) if (e.isIntersecting) { diffQueue.unobserve(e.target); e.target.load(); }
}, { rootMargin: '600px 0px' });

function diffBox(r) {
  const box = el('div', { class: 'mod-diff-box' }, el('p', { class: 'muted mod-loading' }, icon('spinner'), 'Loading the revision before…'));
  box.load = async () => {
    try {
      const before = r.rev > 1 ? await revisionOf(r.place_id, r.rev - 1) : null;
      if (r.rev > 1 && !before) throw new Error(`rev ${r.rev - 1} not found`);
      box.replaceChildren(diffTable(before, r));
    } catch (err) {
      box.replaceChildren(el('p', { class: 'muted' }, `Can't show what changed: ${err.message}. Changed: ${(r.changed ?? []).join(', ') || '–'}`));
    }
  };
  diffQueue.observe(box);
  return box;
}

// One revision: the place, before and after, and a restore button.
function revisionLine(r) {
  const created = r.rev === 1;
  const canRestore = atLeast('trusted') && !created;
  return el('li', { class: 'mod-rev' },
    el('div', { class: 'mod-rev-head' },
      placeChip(r.place_id, { name: r.search?.name ?? r.name, kind: r.search?.kind ?? r.kind }),
      el('span', { class: 'muted' }, `rev ${r.rev}`),
      created ? el('span', { class: 'badge core' }, 'created') : null,
      r.status === 'deleted' ? el('span', { class: 'badge deleted' }, 'deletes it') : null,
      r.reverts_rev ? el('span', { class: 'badge' }, `back to rev ${r.reverts_rev}`) : null),
    diffBox(r),
    el('details', {}, el('summary', {}, 'Whole place after this revision'),
      el('pre', {}, JSON.stringify({ kind: r.kind, name: r.name, status: r.status, geom: r.geom, attrs: r.attrs, osm: r.osm, parent_id: r.parent_id }, null, 2))),
    canRestore && el('div', { class: 'actions' },
      action('restore', `Restore rev ${r.rev - 1}`, async () => {
        if (!confirm(`Make this place look like rev ${r.rev - 1} again? Any later edits to it are undone too.`)) return;
        const res = await api.post(`/v1/places/${r.place_id}/revert`, { to_rev: r.rev - 1 });
        toast(summarize([res]), res.status === 'rejected' ? 'error' : 'success');
        forget(r.place_id);
      }, { class: 'small' }),
      el('a', { href: `./#place=${encodeURIComponent(r.place_id)}`, target: '_blank', class: 'mod-small-link' }, 'History on the map')));
}

async function revertChangeset(id) {
  if (!confirm(`Undo changeset #${id}? Fields someone changed afterwards are kept; places it created are deleted.`)) return false;
  const res = await api.post(`/v1/changesets/${id}/revert`);
  toast(`Changeset #${id} reverted as #${res.changeset_id}: ${summarize(res.results)}`, res.results.some(r => r.status === 'rejected') ? 'error' : 'success');
  forget();
  return true;
}

function changesetCard(cs, revs, { when: at, full = false } = {}) {
  const shown = full ? revs : revs.slice(0, 5);
  return el('article', { class: 'mod-card' },
    el('div', { class: 'mod-card-head' },
      el('a', { href: `#changeset/${cs.id}` }, `#${cs.id}`),
      cs.user ? userLink(cs.user) : null,
      cs.client === 'moderation' ? el('span', { class: 'badge accent' }, icon('shield'), 'moderation') : cs.client ? el('span', { class: 'badge' }, cs.client) : null,
      el('span', { class: 'spacer' }),
      at ? el('span', { class: 'muted mod-when' }, when(at)) : null),
    cs.comment ? el('p', { class: 'mod-comment' }, cs.comment) : null,
    el('ul', { class: 'mod-revs' }, shown.map(revisionLine)),
    revs.length > shown.length ? el('p', {}, el('a', { href: `#changeset/${cs.id}` }, `and ${plural(revs.length - shown.length, 'more revision')}`)) : null,
    atLeast('moderator') && el('div', { class: 'actions' },
      action('restore', 'Undo this changeset', async () => {
        if (await revertChangeset(cs.id)) route();
      }, { class: 'danger' })));
}

// ---------- one changeset ----------

async function showChangeset(id) {
  const s = screen();
  view.replaceChildren(el('div', { class: 'mod-title' }, el('h2', {}, `Changeset #${id}`)), loading());
  await guard(async () => {
    const { changeset, revisions } = await api.get(`/v1/changesets/${encodeURIComponent(id)}`);
    if (s.stale()) return;
    view.replaceChildren(
      el('div', { class: 'mod-title' }, el('h2', {}, `Changeset #${changeset.id}`)),
      el('p', { class: 'muted' }, plural(revisions.length, 'revision'), ` · ${when(changeset.created_at)}`),
      revisions.length
        ? changesetCard(changeset, revisions.slice().reverse(), { full: true })
        : empty('history', 'No revisions', 'This changeset changed no places.'));
  });
}

// ---------- 5. users ----------

function userSearch(value = '') {
  const input = el('input', { name: 'username', placeholder: 'Username', required: true, value, autocomplete: 'off', spellcheck: 'false' });
  return el('form', { class: 'mod-user-search', onsubmit: e => {
    e.preventDefault();
    const name = input.value.trim();
    if (name) location.hash = `#user/${encodeURIComponent(name)}`;
  } }, input, el('button', { type: 'submit', class: 'primary' }, icon('search'), 'Look up'));
}

const roleBadge = role => el('span', { class: `badge ${RANK[role] >= RANK.moderator ? 'accent' : role === 'trusted' ? 'core' : ''}` },
  RANK[role] >= RANK.moderator ? icon('shield') : null, role);

function userRow(u) {
  return el('div', { class: 'mod-row' },
    el('span', { class: 'mod-row-text' }, userLink(u.username)),
    u.blocked_at ? el('span', { class: 'badge deleted' }, 'blocked') : null,
    roleBadge(u.role),
    el('span', { class: 'muted mod-when' }, `Joined ${when(u.created_at)}`));
}

// Everyone by username; the next page loads when the end scrolls near.
const USERS_PAGE = 50;
function userList() {
  const rows = new Map(); // username -> its row
  const list = el('div', { class: 'mod-list' });
  const end = el('div', {}, loading());
  let after = '';
  const near = new IntersectionObserver(entries => {
    if (entries.some(e => e.isIntersecting)) load();
  }, { rootMargin: '600px 0px' });
  async function load() {
    near.disconnect(); // one page at a time
    end.replaceChildren(loading());
    try {
      const { users } = await api.get(`/v1/users?limit=${USERS_PAGE}&after=${encodeURIComponent(after)}`);
      for (const u of users) rows.set(u.username, userRow(u));
      list.append(...users.map(u => rows.get(u.username)));
      if (users.length < USERS_PAGE) { end.replaceChildren(el('p', { class: 'muted' }, 'That is all of them.')); return; }
      after = users.at(-1).username;
      near.observe(end); // fires at once if the end is still near
    } catch (err) {
      end.replaceChildren(el('p', { class: 'muted' }, `Can't load the users: ${err.message}`),
        el('div', { class: 'actions' }, btn('refresh', 'Try again', { onclick: load })));
    }
  }
  load();
  return {
    node: el('div', {}, list, end),
    update(u) { // its role or block may have changed on the user's page
      const old = rows.get(u.username);
      if (!old) return;
      rows.set(u.username, userRow(u));
      old.replaceWith(rows.get(u.username));
    },
  };
}

// The last list shown. Its history entry is marked with its id, so going
// back to that entry shows the same list, scrolled to where it was.
let kept = null; // {id, list, scroll}

function showUsers() {
  screen();
  const back = kept && history.state?.users === kept.id;
  if (atLeast('admin') && !back) {
    kept = { id: crypto.randomUUID?.() ?? String(Math.random()), list: userList(), scroll: 0 };
    history.replaceState({ users: kept.id }, '');
  }
  view.replaceChildren(
    el('div', { class: 'mod-title' }, el('h2', {}, 'Users')),
    el('p', { class: 'muted' }, atLeast('moderator')
      ? 'Look someone up by username to see their role, whether they are blocked, why, and what they changed. Usernames elsewhere on this page link here too.'
      : 'Look someone up by username to see what they changed. Usernames elsewhere on this page link here too.'),
    userSearch(),
    ...atLeast('admin') ? [kept.list.node] : []);
  if (back) window.scrollTo(0, kept.scroll);
  else view.querySelector('input').focus();
}

async function showUser(name) {
  const s = screen();
  const info = el('div', {}, atLeast('moderator') ? loading() : null);
  const sets = el('div', { class: 'mod-list' }, loading());
  view.replaceChildren(userSearch(name), el('div', { class: 'mod-title' }, el('h2', {}, name)), info, el('h3', {}, 'Changesets'), sets);
  await Promise.all([
    atLeast('moderator') && guard(async () => {
      let u;
      try { u = await api.get(`/v1/users/${encodeURIComponent(name)}`); } catch (err) {
        if (err.status === 404) { if (!s.stale()) info.replaceChildren(empty('user', 'No such user')); return; }
        throw err;
      }
      kept?.list.update(u);
      if (!s.stale()) info.replaceChildren(userInfo(u));
    }),
    guard(async () => {
      const { changesets } = await api.get(`/v1/users/${encodeURIComponent(name)}/changesets`);
      if (s.stale()) return;
      sets.replaceChildren(...changesets.length ? changesets.map(changesetRow) : [empty('history', 'No changesets')]);
    }),
  ]);
}

function changesetRow(c) {
  return el('div', { class: 'mod-row' },
    el('a', { href: `#changeset/${c.id}` }, `#${c.id}`),
    c.client === 'moderation' ? el('span', { class: 'badge accent' }, 'moderation') : c.client ? el('span', { class: 'badge' }, c.client) : null,
    el('span', { class: 'mod-row-text' }, c.comment ?? ''),
    el('span', { class: 'muted' }, plural(c.revisions, 'revision')),
    el('span', { class: 'muted mod-when' }, when(c.created_at)),
    atLeast('moderator') && c.revisions > 0 && action('restore', 'Undo', async () => {
      if (await revertChangeset(c.id)) route();
    }, { class: 'small danger', title: `Undo changeset #${c.id}` }));
}

function userInfo(u) {
  const self = u.username === me.username;
  const staff = RANK[u.role] >= RANK.moderator;
  const reason = el('textarea', { rows: 2, maxlength: 1000, placeholder: 'Reason (optional, kept in the log)' });
  const change = (path, body, done) => async () => {
    await api.post(`/v1/users/${encodeURIComponent(u.username)}/${path}`, { ...body, reason: reason.value });
    toast(done, 'success');
    route();
  };
  const actions = [];
  if (!self && !staff)
    actions.push(u.role === 'trusted'
      ? action('user', 'Make contributor again', change('role', { role: 'contributor' }, `${u.username} is a contributor again`))
      : action('shield', 'Make trusted', change('role', { role: 'trusted' }, `${u.username} is trusted now`), { class: 'primary' }));
  if (!self && (!staff || atLeast('admin')))
    actions.push(u.blocked_at
      ? action('check', 'Unblock', change('block', { blocked: false }, `${u.username} is unblocked`))
      : action('x', 'Block', async () => {
        if (!confirm(`Block ${u.username}? This logs them out everywhere and stops them logging in. Their edits stay; undo them from their changesets below.`)) return;
        await change('block', { blocked: true }, `${u.username} is blocked`)();
      }, { class: 'danger' }));
  const why = self ? 'Nobody can change their own account.'
    : staff ? `${u.role === 'admin' ? 'Admins' : 'Moderators'} are made and unmade on the server only (set-role).${atLeast('admin') ? '' : ' Only an admin can block them.'}`
    : null;
  return el('div', {},
    el('div', { class: 'badges' },
      roleBadge(u.role),
      u.blocked_at ? el('span', { class: 'badge deleted' }, `blocked since ${when(u.blocked_at)}`) : null),
    el('p', { class: 'muted' }, `Joined ${when(u.created_at)} · ${plural(u.changesets, 'changeset')}`),
    actions.length ? el('div', { class: 'mod-user-actions' }, reason, el('div', { class: 'actions' }, actions)) : null,
    why ? el('p', { class: 'muted' }, why) : null,
    el('h3', {}, 'Log'),
    u.log.length
      ? el('ul', { class: 'mod-log' }, u.log.map(l => el('li', {},
        el('strong', {}, l.action === 'role' ? `${l.old_role} → ${l.new_role}` : l.action === 'block' ? 'blocked' : 'unblocked'),
        ' by ', userLink(l.by), el('span', { class: 'muted' }, ` · ${when(l.at)}`),
        l.reason ? el('div', { class: 'mod-reason' }, l.reason) : null)))
      : el('p', { class: 'muted' }, 'No role changes or blocks.'));
}

// ---------- start ----------

$('#back-ico').replaceWith(icon('chevron-left'));

function gate(title, text) {
  $('#tabs').hidden = true;
  view.replaceChildren(empty('shield', title, text), el('div', { class: 'actions mod-center' }, el('a', { href: './' }, 'Back to the map')));
}

async function init() {
  if (!api.token) { gate('Not logged in', 'Log in on the map first.'); return; }
  try {
    me = await api.get('/v1/me');
  } catch (err) {
    if (err.status === 401) gate('Not logged in', 'Your login has expired. Log in on the map again.');
    else gate("Can't reach the API", err.message);
    return;
  }
  $('#me').textContent = `${me.username} (${me.role})`;
  if (!atLeast('trusted')) {
    gate('Nothing here for you', 'Moderation is for trusted users, moderators and admins.');
    return;
  }
  document.title = `Moderation · mivport`;
  $('#tabs').hidden = false;
  try {
    const { kinds } = await api.get('/v1/kinds', { cache: 'default' });
    kindBy = Object.fromEntries(kinds.map(k => [k.name, k]));
    const { attrs } = await api.get('/v1/attrs', { cache: 'default' });
    attrType = Object.fromEntries(attrs.map(a => [a.key, a.type]));
  } catch { /* labels fall back to kind names, photos to their ids */ }
  // Routing starts once the role is known.
  history.scrollRestoration = 'manual'; // route() and showUsers() scroll
  window.addEventListener('hashchange', route);
  route();
  refreshCounts();
}

init();
