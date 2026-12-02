// The panel (#panel) as a bottom sheet on phones: snap points (peek: the
// place's header and actions; half; full), drag to resize on the handle or
// anywhere on a collapsed sheet, swipe down to close, and content that
// scrolls once the sheet is full (a pull down at the top then moves the
// sheet again). On a phone held sideways it is a card on the left with the
// same snaps. On wider screens this module does nothing; the panel is a
// side card there.
//
// app.js keeps calling showPanel/closePanel as before: the sheet watches the
// panel and its content, and picks the snap from what is shown (a place
// opens at peek, a form at full, other content at half or the height it
// needs). It also keeps CSS variables on <html> up to date:
//   --vvh    visual viewport height (shrinks with the on-screen keyboard)
//   --kb     keyboard height where the layout viewport doesn't shrink (iOS)
//   --sheet-cover  how much of the bottom of the map the sheet covers now
// and the classes sheet-open, sheet-tall (more than half), sheet-dragging.

/** Phones: narrow, or a touch screen held sideways. Keep in sync with style.css. */
export const PHONE_QUERY = '(max-width: 720px), (max-height: 500px) and (pointer: coarse)';
export const phone = matchMedia(PHONE_QUERY);
const side = matchMedia('(min-width: 721px) and (max-height: 500px) and (pointer: coarse)');

const root = document.documentElement;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

let panel, body, grab, onClose;
let snaps = {};          // name -> visible height in px (only the ones that apply)
let snap = null;         // current snap name
let shown = 0;           // visible height now (px)
let key = null;          // what is shown, to keep the snap when the same thing re-renders
let away = false;        // pushed out of the way (picking a position on the map)
let lastSnap = null;     // snap before going away
const listeners = new Set();

/** Set it up once, with the panel, its body and what closes it (app.js closePanel). */
export function initSheet(opts) {
  ({ panel, body, onClose } = opts);
  grab = document.createElement('div');
  grab.className = 'sheet-grab';
  grab.setAttribute('role', 'button');
  grab.setAttribute('tabindex', '0');
  grab.setAttribute('aria-label', 'Resize panel');
  grab.title = 'Drag to resize';
  panel.prepend(grab);
  grab.addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    const names = order();
    setSnap(names[(names.indexOf(snap) + 1) % names.length], true);
  });
  grab.addEventListener('click', () => { if (phone.matches && snap !== top()) setSnap(top(), true); });

  new MutationObserver(recs => {
    if (!phone.matches) return;
    const vis = recs.some(r => r.attributeName === 'hidden');
    if (vis && panel.hidden) { closed(); return; }
    if (panel.hidden) return;
    onContent(vis);
  }).observe(panel, { attributes: true, attributeFilter: ['hidden'] });
  new MutationObserver(() => { if (phone.matches && !panel.hidden) onContent(false); })
    .observe(body, { childList: true });
  // Content that grows or shrinks (a place loading, a section opening).
  new ResizeObserver(() => {
    if (!phone.matches || panel.hidden || dragging || away) return;
    const before = snaps[snap];
    measure();
    if (snaps[snap] !== before) apply(true);
  }).observe(body);

  touchDrag();
  mouseDrag();
  panel.addEventListener('wheel', e => {
    if (!phone.matches || snap === top() || e.deltaY <= 0) return;
    e.preventDefault();
    setSnap(top(), true);
  }, { passive: false });
  // A field that gets focus needs the room (and the keyboard comes up).
  panel.addEventListener('focusin', e => {
    if (phone.matches && e.target.matches('input:not([type=checkbox]):not([type=radio]), textarea, select') && snap !== top())
      setSnap(top(), true);
  });

  const vv = window.visualViewport;
  vv?.addEventListener('resize', viewport);
  vv?.addEventListener('scroll', viewport);
  addEventListener('resize', viewport);
  phone.addEventListener('change', () => {
    if (phone.matches && !panel.hidden) onContent(true);
    else reset();
  });
  viewport();
}

/** cb(snapName) after the user moved the sheet to another snap. */
export function onSheetSnap(cb) { listeners.add(cb); }

/** How much of the map the sheet covers ({bottom, left} px), or null off phones. */
export function sheetInset() {
  if (!phone.matches || !panel) return null;
  if (panel.hidden || away) return { bottom: 0, left: 0 };
  if (side.matches) return { bottom: 0, left: panel.offsetWidth + 8 };
  return { bottom: Math.min(snaps[snap] ?? 0, vvh() * 0.6), left: 0 };
}

/** Push the sheet out of the way (true) while the map is needed, or bring it back. */
export function sheetAway(on) {
  if (!phone.matches || !panel || panel.hidden || on === away) return;
  away = on;
  if (on) { lastSnap = snap; shown = 0; place(true); }
  else setSnap(lastSnap ?? snap, true);
}

export function sheetSnap() { return phone.matches && panel && !panel.hidden ? snap : null; }

/** Move to a snap ('peek' | 'half' | 'full'); the nearest one that applies. */
export function setSnap(name, animate = true) {
  measure();
  const names = order();
  if (!names.length) return;
  if (!(name in snaps)) {
    const want = { peek: 0, half: 1, full: 2 }[name] ?? 1;
    name = names.reduce((b, n) => Math.abs(rank(n) - want) < Math.abs(rank(b) - want) ? n : b, names[0]);
  }
  away = false;
  snap = name;
  shown = snaps[name];
  place(animate);
}

// ---------- metrics ----------

function vvh() { return window.visualViewport?.height ?? innerHeight; }

function safeTop() {
  return parseFloat(getComputedStyle(root).getPropertyValue('--sat')) || 0;
}

let lastVvh = 0;
function viewport() {
  const vv = window.visualViewport;
  const h = vvh();
  root.style.setProperty('--vvh', `${h}px`);
  // iOS keeps the layout viewport under the keyboard; lift the sheet by it.
  const kb = vv ? Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop)) : 0;
  root.style.setProperty('--kb', `${kb}px`);
  if (Math.abs(h - lastVvh) < 1) return;
  lastVvh = h;
  if (phone.matches && panel && !panel.hidden && !away) { measure(); apply(false); }
}

/** The tallest the sheet gets: up to just under the app bar (which stays on top). */
function maxHeight() {
  const bar = document.getElementById('bar')?.getBoundingClientRect().bottom ?? Math.max(safeTop(), 0);
  return Math.round(vvh() - bar - 8);
}

const rank = n => ({ peek: 0, half: 1, full: 2 })[n];
function order() { return Object.keys(snaps).sort((a, b) => snaps[a] - snaps[b]); }
function top() { const o = order(); return o[o.length - 1]; }

// The snaps for what is shown now.
function measure() {
  const max = maxHeight();
  panel.style.setProperty('--sheet-max', `${max}px`);
  // The content's own height (the panel box is always max tall).
  const pad = parseFloat(getComputedStyle(panel).paddingBottom) || 0;
  const content = Math.ceil(body.offsetTop + body.offsetHeight + pad);
  const full = Math.min(max, content);
  let half = side.matches ? null : Math.round(vvh() * 0.5);
  let peek = peekHeight();
  if (peek != null && peek >= full - 40) peek = null;
  if (half != null && (half >= full - 40 || (peek != null && half <= peek + 40))) half = null;
  snaps = { full };
  if (half != null) snaps.half = half;
  if (peek != null) snaps.peek = peek;
}

// Peek: a place's header and its actions (or the loading skeleton's top).
function peekHeight() {
  if (body.querySelector('[aria-label="Loading place"]')) return 176;
  const head = body.querySelector('.place-head');
  if (!head) return null;
  const actions = body.querySelector(':scope > .actions') ?? head;
  return Math.ceil(actions.offsetTop + actions.offsetHeight + 14);
}

// ---------- what is shown ----------

function contentKey() {
  if (body.querySelector('.pf')) return 'form';
  if (body.querySelector('.place-head, [aria-label="Loading place"]')) return `place ${location.hash}`;
  return `other ${body.querySelector('h2')?.textContent ?? ''}`;
}

function defaultSnap(k) {
  const asked = body.querySelector('[data-snap]')?.dataset.snap;
  if (asked) return asked;
  if (k === 'form') return 'full';
  if (k.startsWith('place')) return 'peek';
  // Something to type in (log in, settings): the keyboard will need the room.
  if (body.querySelector('input:not([type=checkbox]):not([type=radio]):not([type=hidden]), textarea')) return 'full';
  return 'half';
}

function onContent(opened) {
  const k = contentKey();
  if (opened) {
    // Start out of sight, then slide up to the snap.
    measure();
    shown = 0;
    place(false);
    panel.getBoundingClientRect();
  }
  const same = !opened && k === key;
  key = k;
  away = false;
  if (same) { measure(); apply(true); }
  else setSnap(defaultSnap(k), true);
}

// The same snap, at its height for the content now (it may be gone).
function apply(animate) {
  if (away) return;
  if (!(snap in snaps)) { setSnap(snap, animate); return; }
  shown = snaps[snap];
  place(animate);
}

function closed() {
  key = null; snap = null; away = false; shown = 0;
  root.classList.remove('sheet-open', 'sheet-tall');
  root.style.setProperty('--sheet-cover', '0px');
  root.style.setProperty('--sheet-left', '0px');
}

function reset() {
  closed();
  if (!panel) return;
  panel.style.removeProperty('--sheet-off');
  panel.classList.remove('sheet-full', 'sheet-anim');
}

// Put the sheet at `shown` px visible.
function place(animate) {
  const max = maxHeight();
  panel.classList.toggle('sheet-anim', animate && !reducedMotion.matches);
  panel.style.setProperty('--sheet-off', `${Math.max(0, max - shown)}px`);
  const atTop = snap === top() && !away && !dragging;
  panel.classList.toggle('sheet-full', atTop);
  if (!atTop && !dragging && panel.scrollTop) panel.scrollTop = 0;
  root.classList.toggle('sheet-open', !panel.hidden);
  root.classList.toggle('sheet-tall', !side.matches && shown > vvh() * 0.6);
  root.style.setProperty('--sheet-cover', side.matches ? '0px' : `${Math.round(Math.min(shown, vvh()))}px`);
  root.style.setProperty('--sheet-left', side.matches && shown > 0 && !panel.hidden ? `${Math.round(panel.getBoundingClientRect().right)}px` : '0px');
}

// ---------- dragging ----------

let dragging = false;

// Settle after a drag: the snap nearest to where the flick would carry it,
// or close when flung below the lowest one.
function release(h, v) {
  dragging = false;
  root.classList.remove('sheet-dragging');
  const projected = h - v * 180; // v in px/ms, positive downwards
  const names = order();
  const lowest = snaps[names[0]];
  if (projected < lowest * 0.55 || (v > 1.1 && snap === names[0] && h < lowest)) {
    shown = 0;
    place(true);
    const done = () => { panel.removeEventListener('transitionend', done); if (shown === 0 && !dragging) onClose(); };
    panel.addEventListener('transitionend', done);
    setTimeout(done, 400);
    return;
  }
  const best = names.reduce((b, n) => Math.abs(snaps[n] - projected) < Math.abs(snaps[b] - projected) ? n : b, names[0]);
  const moved = best !== snap;
  setSnap(best, true);
  if (moved) for (const cb of listeners) cb(best);
}

function startDrag() {
  dragging = true;
  measure();
  root.classList.add('sheet-dragging');
  panel.classList.remove('sheet-anim');
}

function dragTo(h) {
  const max = snaps[top()];
  // Past the top it gives a little, like a rubber band.
  shown = h > max ? max + (h - max) * 0.2 : Math.max(0, h);
  place(false);
}

// Touch: decide on the first move whether it moves the sheet or scrolls.
function touchDrag() {
  let y0, x0, h0, decided, mine, samples;
  panel.addEventListener('touchstart', e => {
    if (!phone.matches || e.touches.length !== 1) { decided = true; mine = false; return; }
    const t = e.touches[0];
    y0 = t.clientY; x0 = t.clientX; h0 = shown; decided = false; mine = false;
    samples = [[e.timeStamp, t.clientY]];
    // On the handle it is always the sheet.
    if (grab.contains(e.target)) { decided = mine = true; startDrag(); }
    // With text selected in the sheet, a touch adjusts the selection.
    else if (!getSelection().isCollapsed && panel.contains(getSelection().anchorNode)) { decided = true; mine = false; }
  }, { passive: true });
  panel.addEventListener('touchmove', e => {
    if (!phone.matches || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dy = t.clientY - y0, dx = t.clientX - x0;
    if (!decided) {
      // On text, a little jitter is a long press to select it, not a drag.
      const slop = e.target.closest?.('h2, .coords') ? 10 : 2;
      if (Math.abs(dy) < slop && Math.abs(dx) < slop) return;
      decided = true;
      const full = snap === top() && panel.classList.contains('sheet-full');
      const sideways = Math.abs(dx) > Math.abs(dy);
      const inScroller = e.target.closest?.('.seg, .kind-list, pre, textarea, input[type=range]');
      // A collapsed sheet moves with any vertical drag; a full one only when
      // pulled down from the top of its content.
      mine = !sideways && !(inScroller && full) && (!full || (dy > 0 && panel.scrollTop <= 0));
      if (mine) startDrag();
    }
    if (!mine) return;
    if (e.cancelable) e.preventDefault();
    samples.push([e.timeStamp, t.clientY]);
    if (samples.length > 6) samples.shift();
    dragTo(h0 - dy);
  }, { passive: false });
  const end = e => {
    if (!mine || !dragging) return;
    mine = false;
    const now = e.timeStamp;
    const recent = samples.filter(s => now - s[0] < 120);
    const [t1, y1] = recent[0] ?? samples[0];
    const [t2, y2] = samples[samples.length - 1];
    const v = t2 > t1 ? (y2 - y1) / (t2 - t1) : 0;
    release(shown, v);
  };
  panel.addEventListener('touchend', end);
  panel.addEventListener('touchcancel', end);
}

// Mouse (and pen): drag the handle.
function mouseDrag() {
  let y0, h0, samples;
  grab.addEventListener('pointerdown', e => {
    if (!phone.matches || e.pointerType === 'touch' || e.button !== 0) return;
    grab.setPointerCapture(e.pointerId);
    y0 = e.clientY; h0 = shown; samples = [[e.timeStamp, e.clientY]];
    startDrag();
  });
  grab.addEventListener('pointermove', e => {
    if (!dragging || e.pointerType === 'touch' || !grab.hasPointerCapture(e.pointerId)) return;
    samples.push([e.timeStamp, e.clientY]);
    if (samples.length > 6) samples.shift();
    dragTo(h0 - (e.clientY - y0));
  });
  const up = e => {
    if (!dragging || e.pointerType === 'touch') return;
    const [t1, y1] = samples[0], [t2, y2] = samples[samples.length - 1];
    // A click without a move is handled by the click listener.
    if (Math.abs(e.clientY - y0) < 3) { dragging = false; root.classList.remove('sheet-dragging'); apply(true); return; }
    release(shown, t2 > t1 ? (y2 - y1) / (t2 - t1) : 0);
  };
  grab.addEventListener('pointerup', up);
  grab.addEventListener('pointercancel', up);
}
