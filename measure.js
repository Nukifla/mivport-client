// Measuring a route on the map: the ruler button (or M) starts it, each
// click (tap) adds a point, a point can be dragged, a click on the last one
// or Backspace takes it away, and Esc, the × or the button again ends it and
// clears the route. Clicks meanwhile neither open places nor pick a
// position (map.js sends them here instead).
//
// Distances are along the great circles (haversine), and so is the line
// drawn (a long leg is split so it bends like one). A small box shows the
// total, how long sailing it takes at the boat speed, and each leg. The
// unit (NM or km) and the boat speed (always in knots) are set in Settings
// (measureSettings) and kept in localStorage. All of it is in the browser:
// no API calls.

import { icon } from './icons.js';
import { setMeasure, setMeasuring } from './map.js';
import { phone } from './sheet.js';

const $ = sel => document.querySelector(sel);

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'class') n.className = v;
    else n.setAttribute(k, v === true ? '' : v);
  }
  n.append(...kids.flat().filter(k => k != null));
  return n;
}

// ---------- settings: unit and boat speed ----------

const UNIT_KEY = 'mivport.distanceUnit', SPEED_KEY = 'mivport.boatSpeed';
const read = k => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };

const UNITS = { nm: { label: 'NM', name: 'Nautical miles', m: 1852 }, km: { label: 'km', name: 'Kilometres', m: 1000 } };
let unit = read(UNIT_KEY) === 'km' ? 'km' : 'nm'; // a sailors' app: NM unless chosen
let speed = +read(SPEED_KEY) > 0 ? +read(SPEED_KEY) : 5; // knots

/** Show distances in 'nm' or 'km'; remembered. Every unit switch on screen follows. */
export function setDistanceUnit(u) {
  unit = u === 'km' ? 'km' : 'nm';
  write(UNIT_KEY, unit);
  for (const b of document.querySelectorAll('.unit-seg > button')) b.setAttribute('aria-checked', String(b.dataset.value === unit));
  render();
}

/** The boat speed in knots (> 0); remembered. */
export function setBoatSpeed(kn) {
  if (!(kn > 0)) return;
  speed = kn;
  write(SPEED_KEY, String(kn));
  render();
}

function unitSwitch() {
  return el('div', { class: 'segmented unit-seg', role: 'radiogroup', 'aria-label': 'Distance unit' },
    Object.entries(UNITS).map(([id, u]) => el('button', {
      type: 'button', role: 'radio', 'data-value': id, 'aria-checked': String(id === unit), title: u.name,
      onclick: () => setDistanceUnit(id),
    }, u.label)));
}

/** The Settings fields: distance unit and boat speed. */
export function measureSettings() {
  const input = el('input', { type: 'number', min: 0.5, max: 60, step: 0.5, value: speed, inputmode: 'decimal',
    'aria-label': 'Boat speed in knots',
    oninput: e => setBoatSpeed(e.target.valueAsNumber),
    onchange: e => { e.target.value = speed; } }); // back to what is kept when left invalid
  return [
    el('div', { class: 'field' }, el('span', {}, 'Distances'), unitSwitch()),
    el('label', { class: 'field' }, el('span', {}, 'Boat speed'),
      el('span', { class: 'speed-row' }, input, el('span', {}, 'kn')),
      el('small', { class: 'muted' }, 'For the sailing time when measuring a route (M)')),
  ];
}

// ---------- distances ----------

const R = 6371008.8; // the Earth's mean radius, m
const rad = d => d * Math.PI / 180;

/** Meters between two {lat, lng} along the great circle (haversine). */
export function distance(a, b) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Points along the great circle from a to b, every 20 km or so (a short leg
// is just its ends), as [lng, lat], lng kept continuous from `from`.
function greatCircle(a, b, from) {
  const d = distance(a, b) / R;
  const n = Math.min(100, Math.max(1, Math.ceil(d * R / 20000)));
  const v = p => [Math.cos(rad(p.lat)) * Math.cos(rad(p.lng)), Math.cos(rad(p.lat)) * Math.sin(rad(p.lng)), Math.sin(rad(p.lat))];
  const [pa, pb] = [v(a), v(b)];
  const out = [];
  let lng = from;
  for (let k = 1; k <= n; k++) {
    const t = k / n;
    const [fa, fb] = d < 1e-9 ? [1 - t, t] : [Math.sin((1 - t) * d) / Math.sin(d), Math.sin(t * d) / Math.sin(d)];
    const [x, y, z] = pa.map((c, j) => fa * c + fb * pb[j]);
    let l = Math.atan2(y, x) * 180 / Math.PI;
    l += 360 * Math.round((lng - l) / 360); // no jump across the antimeridian
    out.push([l, Math.atan2(z, Math.hypot(x, y)) * 180 / Math.PI]);
    lng = l;
  }
  return out;
}

function fmtDist(m) {
  const v = m / UNITS[unit].m;
  if (unit === 'km' && v < 1) return `${Math.round(m)} m`;
  return `${v.toFixed(v < 10 ? 2 : v < 100 ? 1 : 0)} ${UNITS[unit].label}`;
}

// Hours as "45 min", "2 h 29 min", and from 24 hours on in days: "1 d 4 h".
function fmtTime(h) {
  const min = Math.round(h * 60);
  if (min < 60) return `${min} min`;
  if (min < 24 * 60) return `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
  const hours = Math.round(min / 60);
  return `${Math.floor(hours / 24)} d${hours % 24 ? ` ${hours % 24} h` : ''}`;
}
const sailTime = m => fmtTime(m / 1852 / speed);
const fmtSpeed = kn => `${+kn.toFixed(1)} kn`;

// ---------- measuring ----------

let points = null; // [{lat, lng}] while measuring
let onStart = () => {};
const btn = $('#measure-btn');
let box, total, legs, hint;

/** Whether a route is being measured. */
export function measuring() { return points != null; }

/** Set it up once; onStart() runs when measuring starts (app.js: stop picking). */
export function initMeasure(opts = {}) {
  onStart = opts.onStart ?? onStart;
  btn.append(icon('ruler'));
  btn.addEventListener('click', toggleMeasure);
  total = el('span', { class: 'measure-total', 'aria-live': 'polite' });
  legs = el('ol', { class: 'measure-legs' });
  hint = el('p', { class: 'measure-hint' });
  box = el('div', { class: 'measure-box', role: 'region', 'aria-label': 'Measure distance', hidden: true },
    el('div', { class: 'measure-head' }, icon('ruler'), total, unitSwitch(),
      el('button', { type: 'button', class: 'icon-btn small', title: 'Stop measuring (Esc)', 'aria-label': 'Stop measuring',
        onclick: stopMeasure }, icon('x'))),
    legs, hint);
  $('main').append(box);
}

export function toggleMeasure() { if (measuring()) stopMeasure(); else startMeasure(); }

export function startMeasure() {
  if (measuring()) return;
  onStart();
  points = [];
  setMeasuring({
    click: (ll, i) => {
      if (i >= 0 && i === points.length - 1) points.pop(); // the last point: take it away
      else if (i < 0) points.push(ll);
      update();
    },
    drag: (i, ll) => { points[i] = ll; update(); },
  });
  btn.classList.add('active');
  btn.setAttribute('aria-pressed', 'true');
  box.hidden = false;
  update();
}

export function stopMeasure() {
  if (!measuring()) return;
  points = null;
  setMeasuring(null);
  setMeasure({ type: 'FeatureCollection', features: [] });
  btn.classList.remove('active');
  btn.setAttribute('aria-pressed', 'false');
  box.hidden = true;
}

/** Take the last point away (Backspace). */
export function undoMeasure() {
  if (!points?.length) return;
  points.pop();
  update();
}

// The route on the map, then the box.
function update() {
  const line = [];
  points.forEach((p, i) => {
    if (i === 0) line.push([p.lng, p.lat]);
    else line.push(...greatCircle(points[i - 1], p, line.at(-1)[0]));
  });
  setMeasure({ type: 'FeatureCollection', features: [
    ...(points.length > 1 ? [{ type: 'Feature', geometry: { type: 'LineString', coordinates: line }, properties: {} }] : []),
    ...points.map((p, i) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
      properties: { i, last: i === points.length - 1 } })),
  ] });
  render();
}

function render() {
  if (!box || !points) return;
  const leg = points.slice(1).map((p, i) => distance(points[i], p));
  const sum = leg.reduce((a, b) => a + b, 0);
  const tap = phone.matches ? 'Tap' : 'Click';
  if (points.length < 2) {
    total.replaceChildren(el('b', {}, 'Measure'));
    hint.textContent = `${tap} the map to add points`;
  } else {
    total.replaceChildren(el('b', {}, fmtDist(sum)), ' ', el('span', {}, `· ${sailTime(sum)} at ${fmtSpeed(speed)}`));
    hint.textContent = phone.matches ? 'Tap the last point to undo · drag a point to move it'
      : 'Click the last point or Backspace to undo · drag to move · Esc to end';
  }
  legs.replaceChildren(...(leg.length > 1 ? leg.map((d, i) =>
    el('li', {}, el('span', {}, `Leg ${i + 1}`), el('span', {}, fmtDist(d)), el('span', {}, sailTime(d)))) : []));
  legs.hidden = leg.length < 2;
}
