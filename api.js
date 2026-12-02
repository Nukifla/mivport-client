// Thin wrapper around the mivport HTTP API.

function load(key, fallback) {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function save(key, value) {
  try { value == null ? localStorage.removeItem(key) : localStorage.setItem(key, value); } catch { /* private mode */ }
}

// Served from localhost: the dev API on :8080. Anywhere else: the API is on
// the page's own origin (Caddy serves both, see README).
export const DEFAULT_API = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) ? 'http://localhost:8080' : location.origin;

export class ApiError extends Error {
  constructor(status, message, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export class Api {
  constructor() {
    this.base = load('mivport.api', DEFAULT_API).replace(/\/$/, '');
    this.token = load('mivport.token', null);
  }

  setBase(url) { this.base = url.replace(/\/$/, ''); save('mivport.api', this.base); }
  setToken(t) { this.token = t; save('mivport.token', t); }

  // Absolute URL for paths the API returns (photo URLs are relative to it).
  url(path) { return /^https?:/.test(path) ? path : this.base + path; }

  // cache: the fetch cache mode. 'no-cache' (always ask the API) unless the
  // caller knows the response's own Cache-Control should be honored.
  async req(method, path, body, { form = false, okStatuses = [], cache = 'no-cache' } = {}) {
    const headers = {};
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let payload;
    if (form) payload = body;
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    let res;
    try {
      res = await fetch(this.base + path, { method, headers, body: payload, cache });
    } catch {
      dispatchEvent(new CustomEvent('mivport-api', { detail: { ok: false, base: this.base } })); // pwa.js: offline state
      throw new ApiError(0, `Cannot reach the API at ${this.base}. Is it running?`);
    }
    dispatchEvent(new CustomEvent('mivport-api', { detail: { ok: true, base: this.base } }));
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok && !okStatuses.includes(res.status)) {
      if (res.status === 401 && this.token) this.setToken(null);
      throw new ApiError(res.status, data?.error ?? `${res.status} ${res.statusText}`, data);
    }
    if (method !== 'GET') this.onwrite?.(path);
    return { status: res.status, data };
  }

  get(path, opts) { return this.req('GET', path, undefined, opts).then(r => r.data); }
  post(path, body) { return this.req('POST', path, body).then(r => r.data); }
  put(path, body) { return this.req('PUT', path, body).then(r => r.data); }
  del(path) { return this.req('DELETE', path).then(r => r.data); }

  // One edit as a batch of one; returns its result.
  async edit(e) {
    const edit = { edit_id: crypto.randomUUID(), made_at: new Date().toISOString(), ...e };
    const res = await this.post('/v1/edits', { client: 'mivport-client', edits: [edit] });
    return res.results[0];
  }
}
