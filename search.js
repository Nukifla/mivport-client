// Place search over the whole database, in the browser.
//
// The API has no text search, but it has the offline-sync flow:
//   GET /exports/manifest.json      core_seq + all.search.jsonl.gz: every place
//                                   (ours and OSM-only) as {id, name, kind, lon, lat, source}
//   GET /v1/changes?since=<seq>     later revisions of our own places; each has
//                                   `search` (the place now, same shape, plus status
//                                   and the osm_id it hides) and, when a link went,
//                                   `released` (the OSM place shown on its own again)
// We download the export once, keep it in IndexedDB, and keep it fresh with
// the change feed. OSM data changes only on re-import, which also rebuilds
// the export, so the index is downloaded again only when the manifest's
// osm.imported_at changes.

const FORMAT = 2;                    // bump when the stored shape changes
const DB = 'mivport-search', STORE = 'index';
const RESYNC_MS = 60_000;
const MAX_RESULTS = 20;

// ---------- text folding ----------

const SPECIAL = { 'æ': 'ae', 'ø': 'o', 'œ': 'oe', 'ß': 'ss', 'đ': 'd', 'ð': 'd', 'þ': 'th', 'ł': 'l', 'ı': 'i' };

/** Lower case, no diacritics, Nordic letters spelled out: "Ærø" -> "aero", "Århus"/"Aarhus" -> "arhus". */
export function fold(s) {
  return (s ?? '').toLowerCase()
    .replace(/[æøœßđðþłı]/g, c => SPECIAL[c])
    .normalize('NFD').replace(/\p{M}+/gu, '')
    .replace(/aa/g, 'a'); // Danish/Norwegian aa = å, so "Aarhus" and "Århus" meet
}
const tokens = s => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
// " tok1 tok2": a token prefix test is then includes(' ' + q).
const keyOf = name => name ? ' ' + tokens(name).join(' ') : '';

// Harbours and anchorages first, shore (restaurants, shops) last.
const GROUP_RANK = { harbour: 0, anchoring: 0, service: 1, facility: 2, other: 2, shore: 3 };

// ---------- IndexedDB (best effort; memory works without it) ----------

try { indexedDB.deleteDatabase('poi-search'); } catch { /* the index from before the rename */ }

function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbGet(key) {
  try {
    const db = await idb();
    return await new Promise((resolve, reject) => {
      const r = db.transaction(STORE).objectStore(STORE).get(key);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    }).finally(() => db.close());
  } catch { return undefined; }
}
async function idbPut(key, value) {
  try {
    const db = await idb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(value, key);
      tx.oncomplete = resolve;
      tx.onerror = tx.onabort = () => reject(tx.error);
    }).finally(() => db.close());
  } catch (e) { console.warn('search index not saved', e); }
}

// ---------- the index ----------

const EXPORT_FILE = 'all.search.jsonl.gz';

/**
 * createSearchIndex(api, { kinds: () => [{name, group, label}] })
 *   ensure()            start loading (IndexedDB, then manifest/export, then changes)
 *   syncIfStale(ms?)    apply the change feed if the last sync is older than ms
 *   markDirty()         our own write happened: next syncIfStale() syncs
 *   find(q, center)     up to 20 hits [{id, name, kind, lon, lat, source, dist}], or null until ready
 *   status()            {state: idle|loading|ready|failed, progress, note, stale, ...}
 *   onChange(cb)        called when the index or its status changes
 */
export function createSearchIndex(api, { kinds }) {
  let base = null;
  let st;              // see reset()
  const listeners = new Set();
  const emit = () => listeners.forEach(cb => { try { cb(); } catch (e) { console.error(e); } });

  function reset() {
    base = api.base;
    st = {
      state: 'idle', progress: null, note: null, stale: false,
      byId: new Map(),     // id -> {id, name, kind, lon, lat, source, key}
      meta: null,          // {importKey, exportSha, generatedAt, exportSeq}
      seq: 0, syncedAt: 0, dirty: false, syncing: null, loading: null,
      version: 0,          // bumped whenever byId changes (for the caches below)
      timings: {},
    };
  }
  reset();

  // A search record ({id, name, kind, lon, lat, source}) into an index map.
  // Its search key (keyOf) is made when first needed, or while the browser
  // is idle (warmKeys): folding 600 000 names at load would hold up the page.
  const put = (map, r) =>
    map.set(r.id, { id: r.id, name: r.name ?? null, kind: r.kind, lon: r.lon, lat: r.lat, source: r.source, key: undefined });
  const keyOfEntry = e => e.key ??= keyOf(e.name);

  // Fill in the search keys a slice at a time while the browser is idle.
  let warming = null;
  function warmKeys() {
    if (warming) return;
    const idle = window.requestIdleCallback ?? (cb => setTimeout(() => cb({ timeRemaining: () => 8 }), 50));
    let it = st.byId.values(), my = st.byId;
    warming = true;
    const step = dl => {
      if (my !== st.byId) { it = st.byId.values(); my = st.byId; } // a new index meanwhile
      for (let n = 0; ; n++) {
        if ((n & 255) === 0 && dl.timeRemaining() < 1) return idle(step);
        const r = it.next();
        if (r.done) { warming = null; return; }
        keyOfEntry(r.value);
      }
    };
    idle(step);
  }

  // ----- persist -----

  function snapshot() {
    return {
      v: FORMAT, base, meta: st.meta, seq: st.seq, syncedAt: st.syncedAt,
      entries: [...st.byId.values()].map(e => [e.id, e.name, e.kind, e.lon, e.lat, e.source === 'core' ? 1 : 0]),
    };
  }
  function install(rec) {
    st.byId = new Map();
    for (const [id, name, kind, lon, lat, core] of rec.entries) put(st.byId, { id, name, kind, lon, lat, source: core ? 'core' : 'osm' });
    st.meta = rec.meta;
    st.version++;
    st.seq = rec.seq;
    st.syncedAt = rec.syncedAt ?? 0;
  }
  let saveTimer;
  function save() {
    clearTimeout(saveTimer);
    const b = base;
    saveTimer = setTimeout(() => { if (b === base) idbPut(base, snapshot()); }, 300);
  }

  // ----- load -----

  function ensure() {
    if (api.base !== base) reset();
    if (st.state === 'idle') st.loading = load();
    return st.loading;
  }

  async function load() {
    const my = st;
    const t0 = performance.now();
    st.state = 'loading';
    st.progress = { text: 'Indexing places…' };
    emit();
    const cached = await idbGet(base);
    if (my !== st) return;
    if (cached?.v === FORMAT) {
      install(cached);
      st.state = 'ready';
      st.timings.cacheMs = Math.round(performance.now() - t0);
      emit();
      warmKeys();
    }
    let manifest;
    try {
      manifest = await getJSON('/exports/manifest.json');
    } catch (e) {
      if (my !== st) return;
      if (st.state !== 'ready') return fail(e.status === 404 ? 'this API has no exports' : 'the place index could not be fetched');
      return syncChanges(); // offline: the cached index still works
    }
    if (my !== st) return;
    const file = manifest.files?.find(f => f.path === EXPORT_FILE);
    if (!file) return st.state === 'ready' ? syncChanges() : fail('this API has no search export');
    // OSM data changes only with a new import, and every import is followed
    // by a new export. Our own places are covered by the change feed. So a
    // new export with the same import needs no download.
    const key = manifest.osm?.imported_at ?? file.sha256;
    const reDownload = !st.meta || st.meta.importKey !== key || manifest.core_seq < st.meta.exportSeq; // the latter: database reset
    if (reDownload) {
      try {
        await download(manifest, file, key, my);
      } catch (e) {
        console.warn('search index download failed', e);
        if (my !== st) return;
        if (st.state !== 'ready') return fail('the place index could not be downloaded');
      }
      if (my !== st) return;
    }
    checkStale(manifest);
    await syncChanges();
  }

  function fail(why) {
    st.state = 'failed';
    st.progress = null;
    st.note = why;
    emit();
  }

  async function getJSON(path) {
    const res = await fetch(base + path, { cache: 'no-cache' });
    if (!res.ok) throw Object.assign(new Error(`${res.status} ${path}`), { status: res.status });
    return res.json();
  }

  // The export, one search record per line. The file is gzip; a server
  // may also send it with Content-Encoding: gzip, and then the browser has
  // already unpacked it. The first two bytes tell which.
  async function download(manifest, file, key, my, retried = false) {
    const t0 = performance.now();
    const res = await fetch(`${base}/exports/${file.path}`, { cache: 'no-cache' }); // max-age=300 would otherwise hand us the previous file
    if (!res.ok) throw new Error(`${res.status} ${file.path}`);
    const reader = res.body.getReader();
    const first = await reader.read();
    const head = first.value ?? new Uint8Array();
    const gz = head[0] === 0x1f && head[1] === 0x8b;
    const chunks = gz ? [head] : null; // for the sha256 check
    let loaded = head.length;
    const raw = new ReadableStream({
      start(c) { if (head.length) c.enqueue(head); if (first.done) c.close(); },
      async pull(c) {
        const { done, value } = await reader.read();
        if (done) { c.close(); return; }
        loaded += value.length;
        chunks?.push(value);
        c.enqueue(value);
      },
      cancel(r) { reader.cancel(r); },
    });
    const text = (gz ? raw.pipeThrough(new DecompressionStream('gzip')) : raw).pipeThrough(new TextDecoderStream());

    const byId = new Map();
    let count = 0, buf = '', lastEmit = 0;
    const line = s => { if (s) { put(byId, JSON.parse(s)); count++; } };
    for await (const chunk of streamIter(text)) {
      if (my !== st) { reader.cancel(); return; }
      buf += chunk;
      let start = 0, nl;
      while ((nl = buf.indexOf('\n', start)) >= 0) { line(buf.slice(start, nl)); start = nl + 1; }
      buf = buf.slice(start);
      const now = performance.now();
      if (now - lastEmit > 100) {
        lastEmit = now;
        st.progress = { text: 'Indexing places…', pct: gz ? Math.min(99, Math.round(loaded / file.bytes * 100)) : null, count };
        emit();
      }
    }
    line(buf.trim());

    if (gz && file.sha256 && crypto.subtle) {
      const all = new Uint8Array(loaded);
      let o = 0;
      for (const c of chunks) { all.set(c, o); o += c.length; }
      const hex = [...new Uint8Array(await crypto.subtle.digest('SHA-256', all))].map(b => b.toString(16).padStart(2, '0')).join('');
      if (hex !== file.sha256) {
        // The exporter swapped files between our manifest and download.
        if (retried) throw new Error('export sha256 mismatch');
        const m = await getJSON('/exports/manifest.json');
        const f2 = m.files?.find(f => f.path === EXPORT_FILE);
        if (!f2) throw new Error('export vanished');
        return download(m, f2, m.osm?.imported_at ?? f2.sha256, my, true);
      }
    }
    if (my !== st) return;
    st.byId = byId;
    st.version++;
    st.meta = { importKey: key, exportSha: file.sha256, generatedAt: manifest.generated_at, exportSeq: manifest.core_seq };
    st.seq = manifest.core_seq;
    st.syncedAt = 0;
    st.state = 'ready';
    st.progress = null;
    st.timings.download = { ms: Math.round(performance.now() - t0), bytes: loaded, gzip: gz, places: count };
    console.info('search index:', st.timings.download);
    emit();
    save();
    warmKeys();
  }

  // Does /v1/osm/status report a newer import than the export has?
  // (`just import` in dev does not re-export; production cron does both.)
  function checkStale(manifest) {
    const my = st;
    getJSON('/v1/osm/status').then(s => {
      if (my !== st) return;
      const exp = manifest.osm?.imported_at;
      st.stale = !!(s.imported_at && exp && Date.parse(s.imported_at) > Date.parse(exp) + 1000);
      if (st.stale) emit();
    }).catch(() => {});
  }

  // ----- change feed -----

  function syncIfStale(ms = RESYNC_MS) {
    if (st.state !== 'ready') return;
    if (st.syncing && !st.dirty) return st.syncing; // the map calls this on every pan
    if (st.dirty || Date.now() - st.syncedAt > ms) return syncChanges();
  }

  function syncChanges() {
    if (st.state !== 'ready') return;
    if (st.syncing) { st.again = true; return st.syncing; }
    const my = st;
    st.dirty = false;
    st.syncing = (async () => {
      const t0 = performance.now();
      let since = st.seq, applied = 0;
      try {
        for (;;) {
          const d = await getJSON(`/v1/changes?since=${since}&limit=5000`);
          if (my !== st) return;
          for (const r of d.revisions) { applyRevision(r); applied++; }
          since = d.next_since;
          if (!d.more || !d.revisions.length) break;
        }
        st.seq = since;
        st.syncedAt = Date.now();
        st.timings.sync = { ms: Math.round(performance.now() - t0), revisions: applied };
        // Saved only when something changed: the stored copy is the whole
        // index, and writing it out holds up the page for a moment. (A load
        // syncs anyway, so a stale stored syncedAt costs nothing.)
        if (applied) { st.version++; emit(); save(); }
      } catch (e) {
        console.warn('search index sync failed', e);
      } finally {
        if (my === st) {
          st.syncing = null;
          if (st.again) { st.again = false; syncChanges(); }
        }
      }
    })();
    return st.syncing;
  }

  // One revision, applied to the index. `search` is the place as it now
  // stands (name and position filled in from OSM where it has none);
  // osm_id is the "osm:n123" place it hides. `released` is the OSM place a
  // dropped or changed link shows on its own again.
  function applyRevision(r) {
    const p = r.search;
    if (r.released) put(st.byId, r.released);
    if (!p) return;
    if (p.osm_id) st.byId.delete(p.osm_id); // stays hidden while linked, even when the place is deleted
    if (p.status !== 'active' || p.lon == null) st.byId.delete(p.id); // deleted, or nothing positions it
    else put(st.byId, p);
  }

  // ----- matching -----

  let kindsRef = null, kindInfo = new Map();
  function kindTable() {
    const ks = kinds() ?? [];
    if (ks !== kindsRef) {
      kindsRef = ks;
      kindInfo = new Map(ks.map(k => [k.name, {
        rank: GROUP_RANK[k.group] ?? 2,
        key: ' ' + [...new Set([...tokens(k.label), ...tokens(k.name.replace(/_/g, ' '))])].join(' '),
      }]));
    }
    return kindInfo;
  }

  // onlyKinds: a Set; matches through a kind label count only for these
  // kinds (the kind rows app.js shows), so "harbour" doesn't fill up with
  // harbour offices when Harbour is the kind row on top.
  function find(q, center, { onlyKinds } = {}) {
    if (st.state !== 'ready') return null;
    const t0 = performance.now();
    const qt = tokens(q);
    if (!qt.length) return [];
    const qs = qt.join(' ');
    const ki = kindTable();
    // Kinds whose label has a word starting with each query token.
    const kindHit = qt.map(t => {
      const set = new Set();
      for (const [name, k] of ki) if (k.key.includes(' ' + t)) set.add(name);
      return set;
    });
    const cosLat = Math.cos((center?.lat ?? 0) * Math.PI / 180);
    const hits = [];
    for (const e of st.byId.values()) {
      const key = keyOfEntry(e);
      let worst = 0;
      for (let i = 0; i < qt.length; i++) {
        const t = qt[i];
        let m;
        if (key && key.includes(' ' + t)) m = 0;                  // a word of the name starts with it
        else if (key && t.length >= 3 && key.includes(t)) m = 1;  // inside a word ("havn" in "lystbadehavn")
        else if (kindHit[i].has(e.kind)) m = 2;                   // the kind label ("fuel", "marina")
        else { worst = -1; break; }
        if (m > worst) worst = m;
      }
      if (worst < 0) continue;
      // 0 exact name, 1 name starts with the query, 2 word prefixes, 3 inside words, 4 via the kind
      const tier = key === ' ' + qs ? 0 : key.startsWith(' ' + qs) ? 1 : 2 + worst;
      if (onlyKinds && tier === 4 && !onlyKinds.has(e.kind)) continue;
      let dist = 0;
      if (center) {
        const dx = (e.lon - center.lng) * cosLat, dy = e.lat - center.lat;
        dist = Math.sqrt(dx * dx + dy * dy) * 111_195;
      }
      hits.push({ s: tier * 1e10 + (ki.get(e.kind)?.rank ?? 2) * 1e9 + Math.min(dist, 9e8), e, dist, tier });
    }
    hits.sort((a, b) => a.s - b.s);
    const out = hits.slice(0, MAX_RESULTS).map(h => ({ ...h.e, dist: center ? h.dist : null, bearing: center ? bearing(center, h.e) : null,
      viaKind: h.tier === 4 }));
    st.timings.lastQueryMs = performance.now() - t0;
    st.timings.lastMatches = hits.length;
    return out;
  }

  // ----- per kind -----

  let countsAt = -1, counts = new Map();
  /** Map kind -> number of places in the index. */
  function kindCounts() {
    if (st.state !== 'ready') return null;
    if (countsAt !== st.version) {
      counts = new Map();
      for (const e of st.byId.values()) counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
      countsAt = st.version;
    }
    return counts;
  }

  let inAt = '', inCounts = new Map();
  /** Map kind -> number of places in these bounds ({west, south, east, north}). */
  function kindCountsIn(b) {
    if (st.state !== 'ready') return null;
    const key = `${st.version} ${b.west} ${b.south} ${b.east} ${b.north}`;
    if (key !== inAt) {
      inCounts = new Map();
      eachIn(b, e => inCounts.set(e.kind, (inCounts.get(e.kind) ?? 0) + 1));
      inAt = key;
    }
    return inCounts;
  }

  // ----- by position -----

  // The places in 1° cells (rebuilt when the index changes), so the map can
  // ask for what is around the view without walking every place.
  let gridAt = -1, grid = new Map();
  const cellOf = (lon, lat) => (Math.floor(lat) + 90) * 360 + (Math.floor(lon) + 180);
  function cells() {
    if (gridAt !== st.version) {
      grid = new Map();
      for (const e of st.byId.values()) {
        const c = cellOf(e.lon, e.lat);
        const a = grid.get(c);
        if (a) a.push(e); else grid.set(c, [e]);
      }
      gridAt = st.version;
    }
    return grid;
  }
  // fn(entry) for each place in the bounds. The map's bounds can run past
  // ±180° (world copies): those parts are wrapped onto the real longitudes.
  function eachIn(b, fn) {
    const g = cells();
    const south = Math.max(-90, b.south), north = Math.min(90, b.north);
    const wide = b.east - b.west >= 360;
    const west = wide ? -180 : b.west, east = wide ? 180 : b.east;
    const wrap = x => ((x + 180) % 360 + 360) % 360 - 180;
    const seen = new Set(); // a cell reached twice through world copies
    for (let y = Math.floor(south); y <= Math.min(89, Math.floor(north)); y++)
      for (let x = Math.floor(west); x <= Math.floor(east) && x < Math.floor(west) + 360; x++) {
        const cx = wrap(x), c = cellOf(cx, y);
        if (seen.has(c)) continue;
        seen.add(c);
        const a = g.get(c);
        if (!a) continue;
        // The part of the bounds over this copy of the cell, in real longitudes.
        const shift = x - cx, w = west - shift, e = east - shift;
        for (const p of a) if (p.lat >= south && p.lat <= north && p.lon >= w && p.lon <= e) fn(p);
      }
  }

  /** The indexed places of these kinds (a Set) in these bounds, or null until ready. */
  function ofKindsIn(kindSet, b) {
    if (st.state !== 'ready') return null;
    const out = [];
    eachIn(b, e => { if (kindSet.has(e.kind)) out.push(e); });
    return out;
  }

  /** Every indexed place of these kinds (a Set), or null until ready. */
  function ofKinds(kindSet) {
    if (st.state !== 'ready') return null;
    const out = [];
    for (const e of st.byId.values()) if (kindSet.has(e.kind)) out.push(e);
    return out;
  }

  return {
    ensure,
    kindCounts,
    kindCountsIn,
    ofKinds,
    ofKindsIn,
    version: () => st.version,
    syncIfStale,
    sync: () => syncChanges(),
    markDirty() { st.dirty = true; },
    find,
    size: () => st.byId.size,
    status: () => ({ state: st.state, progress: st.progress, note: st.note, stale: st.stale, places: st.byId.size,
      seq: st.seq, syncedAt: st.syncedAt, meta: st.meta, timings: st.timings }),
    onChange(cb) { listeners.add(cb); return () => listeners.delete(cb); },
  };
}

function bearing(from, to) {
  const dx = (to.lon - from.lng) * Math.cos(from.lat * Math.PI / 180), dy = to.lat - from.lat;
  return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((Math.atan2(dx, dy) * 180 / Math.PI) + 360) % 360 / 45) % 8];
}

// ---------- kinds by name ----------

// English plurals, as far as the kind labels need them: the query and the
// labels are compared in the singular, so "supermarkets", "toilet" and
// "chandleries" meet "Supermarket", "Toilets" and "Chandlery".
function singular(w) {
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  if (w.length > 4 && /(ch|sh|x|ss)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

/**
 * Kinds (and groups of kinds) a query names: "supermarket", "supermarkets",
 * "super", "fuel", "toilet", "shore". kinds: [{name, group, label}] from
 * /v1/kinds; groupLabel(g) the group's name ("Shore", "Services").
 * Every query word must start a word of the label (or the kind's name), in
 * the singular. Best first: all words whole, the whole label named, shorter
 * labels; a kind before its group on a tie. A group only counts with two or
 * more kinds. Returns [{type: 'kind'|'group', id, kinds: [names], label}].
 */
export function matchKinds(q, kinds, groupLabel, max = 4) {
  const qt = tokens(q);
  if (!qt.length) return [];
  const qs = qt.map(singular);
  const cands = [];
  for (const k of kinds) cands.push({ type: 'kind', id: k.name, kinds: [k.name], label: k.label,
    words: tokens(k.label), extra: tokens(k.name.replace(/_/g, ' ')) });
  const byGroup = new Map();
  for (const k of kinds) (byGroup.get(k.group) ?? byGroup.set(k.group, []).get(k.group)).push(k.name);
  for (const [g, ks] of byGroup) if (ks.length > 1) {
    const label = groupLabel(g) ?? g;
    cands.push({ type: 'group', id: g, kinds: ks, label, words: tokens(label), extra: tokens(g) });
  }
  const out = [];
  for (const c of cands) {
    const all = [...c.words, ...c.extra], sw = all.map(singular);
    let partial = 0;
    const used = new Set();
    let ok = true;
    for (let i = 0; i < qt.length && ok; i++) {
      let j = sw.findIndex(w => w === qs[i]);
      if (j >= 0) { used.add(all[j]); continue; }
      j = all.findIndex((w, n) => w.startsWith(qt[i]) || sw[n].startsWith(qs[i]));
      if (j >= 0) { used.add(all[j]); partial++; } else ok = false;
    }
    if (!ok) continue;
    // Two letters name too much ("ma": marina, mooring, …), unless whole ("wc").
    if (partial && qt.join('').length < 3) continue;
    const whole = c.words.every(w => used.has(w));
    out.push({ c, score: [partial ? 1 : 0, whole ? 0 : 1, c.words.length, c.type === 'kind' ? 0 : 1] });
  }
  out.sort((a, b) => { for (let i = 0; i < 4; i++) if (a.score[i] !== b.score[i]) return a.score[i] - b.score[i]; return 0; });
  return out.slice(0, max).map(({ c }) => ({ type: c.type, id: c.id, kinds: c.kinds, label: c.label }));
}

// Mass nouns stay as they are ("Fuel", "Drinking water", "Shore power").
const UNCOUNTED = new Set(['water', 'power', 'fuel', 'electricity', 'disposal', 'other', 'info', 'information']);

/** A kind label in the plural, for "Supermarkets" rows: the last word of
 * each " / " part ("Pubs / bars"); mass nouns and words in -s stay. */
export function pluralLabel(label) {
  return label.split(' / ').map(part => part.replace(/(\p{L}+)$/u, w => {
    const lw = w.toLowerCase();
    if (UNCOUNTED.has(lw) || /s$/.test(lw)) return w;
    if (/[^aeiou]y$/.test(lw)) return w.slice(0, -1) + (w === w.toUpperCase() ? 'IES' : 'ies');
    if (/(ch|sh|x)$/.test(lw)) return w + 'es';
    return w + 's';
  })).join(' / ');
}

/** "350 m", "4.2 km", "120 km NE": a rough hint of where a hit is from the map centre. */
export function distanceHint(dist, dir) {
  if (dist == null) return '';
  if (dist < 1000) return `${Math.round(dist / 50) * 50 || 50} m`;
  const km = dist / 1000;
  return `${km < 10 ? km.toFixed(1) : Math.round(km)} km${km >= 2 && dir ? ' ' + dir : ''}`;
}

// ReadableStream async iteration is not in every browser yet.
async function* streamIter(stream) {
  const r = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await r.read();
      if (done) return;
      yield value;
    }
  } finally { r.releaseLock(); }
}
