// Phone chrome: the bar's search, which grows over the bar's icon buttons
// while in use, the map buttons for thumbs (locate, add place) and picking a
// position under a fixed crosshair. The add button stands in for the bar's
// (which a phone hides) and clicks it, so app.js keeps one handler per action.

import { icon } from './icons.js';
import { lngLatAt } from './map.js';
import { phone, sheetAway } from './sheet.js';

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

// ---------- search: compact in the bar, full width while in use ----------
// CSS widens it while it has focus or text (#bar:has(...)); the back button
// shows meanwhile and, like Esc, clears it and gives the map the bar back.

const search = $('#search');
const backBtn = el('button', { id: 'search-back', class: 'icon-btn phone-only', type: 'button', title: 'Close search',
  'aria-label': 'Close search', onmousedown: e => e.preventDefault() }, icon('chevron-left'));
$('#bar').prepend(backBtn);

function closeSearch() {
  if (search.value) { search.value = ''; search.dispatchEvent(new Event('input')); }
  search.blur();
}
backBtn.addEventListener('click', closeSearch);
// Before app.js's own Esc handling (this module loads first), on a phone only.
search.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || !phone.matches) return;
  e.preventDefault(); e.stopImmediatePropagation();
  closeSearch();
});
const placeholder = search.placeholder;
const syncPlaceholder = () => { search.placeholder = phone.matches ? 'Search' : placeholder; };
syncPlaceholder();
phone.addEventListener('change', syncPlaceholder);

// ---------- map buttons ----------

const fabs = $('.map-fabs');
const addFab = el('button', { id: 'add-fab', class: 'map-fab primary phone-only', type: 'button', title: 'Add a place', 'aria-label': 'Add a place',
  onclick: () => $('#add-btn').click() }, icon('plus'));
fabs.append(addFab);

// ---------- picking a position: move the map under the crosshair ----------

const cross = el('div', { class: 'crosshair', hidden: true, 'aria-hidden': 'true' });
cross.innerHTML = '<svg viewBox="0 0 24 24" width="44" height="44"><path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0" style="fill:var(--pin);stroke:var(--pin-fg)" stroke-width="1.5" stroke-linejoin="round"/><path d="M12 6.5v7M8.5 10h7" style="stroke:var(--pin-fg)" stroke-width="2.2" stroke-linecap="round"/></svg><span class="crosshair-dot"></span>';
const hintText = el('span', { class: 'pick-hint' });
const confirmBtn = el('button', { type: 'button', class: 'primary', id: 'pick-confirm' }, icon('check'), 'Set position');
const cancelBtn = el('button', { type: 'button', id: 'pick-cancel' }, 'Cancel');
const pickBar = el('div', { class: 'pick-bar', hidden: true, role: 'dialog', 'aria-label': 'Pick a position' },
  el('p', {}, hintText, el('span', { class: 'muted' }, 'or tap the spot')),
  el('div', { class: 'pick-actions' }, cancelBtn, confirmBtn));
document.body.append(cross, pickBar);

let picking = null; // { onConfirm, onCancel }

/** The map point under the crosshair's tip. */
function crossPoint() {
  const r = cross.getBoundingClientRect(); // a point: the pin's tip
  return lngLatAt(r.left, r.top);
}

// Center the crosshair in the map between the bar and the pick bar.
function layoutCross() {
  const top = $('#bar').getBoundingClientRect().bottom;
  const bottom = pickBar.getBoundingClientRect().top;
  cross.style.top = `${Math.round((top + bottom) / 2)}px`;
}

/**
 * On a phone, picking a position shows a fixed crosshair over the map and a
 * bar with Cancel and "Set position"; the sheet steps aside meanwhile. A tap
 * on the map still works too (app.js handles it). hint null ends it.
 * Returns false when not on a phone (then app.js shows its own hint).
 */
export function phonePick(hint, onConfirm, onCancel) {
  if (hint == null) {
    if (!picking) return phone.matches;
    picking = null;
    cross.hidden = pickBar.hidden = true;
    document.documentElement.classList.remove('picking');
    sheetAway(false);
    return true;
  }
  if (!phone.matches) return false;
  picking = { onConfirm, onCancel };
  hintText.textContent = hint.replace(/^Click the map to /, 'Move the map to ').replace(/^Move the map to place the new point$/, 'Move the map to put the pin on the new place');
  cross.hidden = pickBar.hidden = false;
  document.documentElement.classList.add('picking');
  sheetAway(true);
  layoutCross();
  confirmBtn.focus({ preventScroll: true });
  return true;
}
confirmBtn.addEventListener('click', () => picking?.onConfirm(crossPoint()));
cancelBtn.addEventListener('click', () => picking?.onCancel());
addEventListener('resize', () => { if (picking) layoutCross(); });
window.visualViewport?.addEventListener('resize', () => { if (picking) layoutCross(); });
