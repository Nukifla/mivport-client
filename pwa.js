// The app as a PWA: registers sw.js (see there for what is cached and how),
// offers "Update available, reload" when a new service worker is waiting,
// "Install app" while the browser allows it, and shows "Offline: can't reach
// the API" instead of failing loads while the API can't be reached.
//
// ?nosw in the address unregisters the service worker and clears its caches
// (for development); it stays off for as long as the page is opened with it.

import { DEFAULT_API } from './api.js';

const SW_CACHE_PREFIXES = ['mivport-', 'poi-']; // poi-: from before the rename
const params = new URLSearchParams(location.search);
const noSw = params.has('nosw');

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'class') n.className = v;
    else n.setAttribute(k, v === true ? '' : v);
  }
  n.append(...kids);
  return n;
}

// ---------- service worker ----------

async function unregister() {
  const regs = await navigator.serviceWorker.getRegistrations();
  await Promise.all(regs.map(r => r.unregister()));
  if (self.caches) for (const k of await caches.keys()) if (SW_CACHE_PREFIXES.some(p => k.startsWith(p))) await caches.delete(k);
  // This page was loaded through the worker; load it once more without.
  if (navigator.serviceWorker.controller && !sessionStorage.getItem('mivport.nosw-reloaded')) {
    sessionStorage.setItem('mivport.nosw-reloaded', '1');
    location.reload();
  }
}

/** Tell the worker the API's address, so it leaves it alone even if it is on our origin. */
function tellApi(worker) {
  let base = DEFAULT_API;
  try { base = localStorage.getItem('mivport.api') ?? base; } catch { /* private mode */ }
  worker?.postMessage({ type: 'api', base });
}

let reloading = false;
async function register() {
  const reg = await navigator.serviceWorker.register('sw.js', { scope: './' });
  const offer = w => { if (w && navigator.serviceWorker.controller) showUpdate(w); };
  offer(reg.waiting);
  reg.addEventListener('updatefound', () => {
    const w = reg.installing;
    w?.addEventListener('statechange', () => { if (w.state === 'installed') offer(w); });
  });
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    tellApi(navigator.serviceWorker.controller);
    if (reloading) location.reload();
  });
  tellApi(reg.active ?? reg.installing ?? reg.waiting);
  addEventListener('storage', e => { if (e.key === 'mivport.api') tellApi(navigator.serviceWorker.controller); });
  // Look for a new version when the app comes back to the front.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
}

function showUpdate(worker) {
  if (document.getElementById('sw-update')) return;
  const bar = el('div', { id: 'sw-update', role: 'status' },
    el('span', {}, 'Update available'),
    el('button', { type: 'button', class: 'primary', onclick: () => {
      reloading = true;
      worker.postMessage({ type: 'skip-waiting' });
      setTimeout(() => location.reload(), 3000); // in case controllerchange never comes
    } }, 'Reload'),
    el('button', { type: 'button', class: 'ghost', 'aria-label': 'Later', title: 'Later', onclick: () => bar.remove() }, '×'));
  document.body.append(bar);
}

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  if (noSw) unregister().catch(err => console.warn('service worker:', err));
  else {
    sessionStorage.removeItem('mivport.nosw-reloaded');
    register().catch(err => console.warn('service worker not registered:', err.message));
  }
}

/** True while the page runs under the service worker. */
export const swControlled = () => !!navigator.serviceWorker?.controller;

// ---------- install ----------

let installPrompt = null;
const installButtons = new Set();
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

addEventListener('beforeinstallprompt', e => {
  e.preventDefault(); // offered in Settings and the menu instead of the browser's banner
  installPrompt = e;
  syncInstall();
});
addEventListener('appinstalled', () => { installPrompt = null; syncInstall(); });

function syncInstall() {
  for (const b of installButtons) {
    if (!b.isConnected) { installButtons.delete(b); continue; }
    b.hidden = !canInstall();
  }
}

/** Whether "Install app" can be offered now. */
export function canInstall() { return !!installPrompt && !standalone(); }

/** Ask the browser to install the app. */
export async function install() {
  if (!installPrompt) return;
  const p = installPrompt;
  installPrompt = null;
  await p.prompt();
  await p.userChoice.catch(() => null);
  syncInstall();
}

/** An "Install app" button for Settings; hidden while it can't be offered. */
export function installButton(makeBtn) {
  const b = makeBtn();
  b.addEventListener('click', install);
  b.hidden = !canInstall();
  installButtons.add(b);
  return b;
}

// ---------- offline: the API can't be reached ----------

const net = el('div', { id: 'net', role: 'status', hidden: true });
document.body.append(net);
let apiDown = false;

function showNet() {
  const offline = navigator.onLine === false;
  net.hidden = !(apiDown || offline);
  document.documentElement.classList.toggle('api-down', !net.hidden);
  net.textContent = "Offline: can't reach the API";
  net.title = offline ? 'This device is offline' : 'The API does not answer';
}

addEventListener('mivport-api', e => {
  if (apiDown === !e.detail.ok) return;
  apiDown = !e.detail.ok;
  showNet();
});
addEventListener('offline', showNet);
addEventListener('online', showNet);
showNet();

/** Whether the API is known to be out of reach right now. */
export const isApiDown = () => apiDown || navigator.onLine === false;
