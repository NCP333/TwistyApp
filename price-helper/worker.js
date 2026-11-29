/**
 * Twisty price helper — a Cloudflare Worker that keeps a private copy of UK
 * Fuel Finder data (GOV.UK) in a D1 database and answers Twisty's
 * "which stations are near this route, and what do they charge?" questions.
 *
 * It also keeps a 30-day cache of cafés from OpenStreetMap (via Overpass), fetched
 * lazily in 0.25° tiles, so Twisty's café searches are a quick database lookup.
 *
 * Bindings (set in the Cloudflare dashboard):
 *   DB                — D1 database
 *   FF_CLIENT_ID      — secret: Fuel Finder client ID
 *   FF_CLIENT_SECRET  — secret: Fuel Finder client secret
 *   ALLOWED_ORIGINS   — optional plain variable, comma-separated (default: https://ncp333.github.io)
 *
 * Follows the Fuel Finder developer guidelines: secrets stay server-side,
 * tokens are reused until expiry, one API request at a time, station data
 * refreshed hourly and prices every 15 minutes using the incremental endpoints.
 */

const API = 'https://www.fuel-finder.service.gov.uk/api/v1';
const STATIONS_TTL = 60 * 60 * 1000;     // 1 hour
const PRICES_TTL = 15 * 60 * 1000;       // 15 minutes
const CALL_BUDGET = 6;                   // Fuel Finder calls per incoming request (keeps each request quick)
const MAX_RESULTS = 400;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS stations (id TEXT PRIMARY KEY, name TEXT, brand TEXT, lat REAL, lng REAL,
     postcode TEXT, address TEXT, motorway INTEGER, supermarket INTEGER, temp_closed INTEGER,
     amenities TEXT, hours TEXT)`,
  `CREATE INDEX IF NOT EXISTS stations_lat ON stations (lat)`,
  `CREATE TABLE IF NOT EXISTS prices (id TEXT, fuel TEXT, price REAL, updated TEXT, PRIMARY KEY (id, fuel))`,
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`,
  `CREATE TABLE IF NOT EXISTS cafes (id TEXT PRIMARY KEY, name TEXT, lat REAL, lng REAL, kind TEXT, amenity TEXT, hours TEXT, web TEXT, tile TEXT)`,
  `CREATE INDEX IF NOT EXISTS cafes_lat ON cafes (lat)`,
  `CREATE TABLE IF NOT EXISTS cafe_tiles (tile TEXT PRIMARY KEY, fetched INTEGER)`,
];

/* ---------------- helpers ---------------- */
const now = () => Date.now();
const ffTime = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19); // "YYYY-MM-DD HH:MM:SS" (UTC)

// D1's free plan allows ~50 queries per request, so bookkeeping is read once and written once.
class Meta {
  constructor(db) { this.db = db; this.m = new Map(); this.dirty = new Set(); }
  async load() { const { results } = await this.db.prepare('SELECT k, v FROM meta').all(); for (const r of results) this.m.set(r.k, r.v); return this; }
  get(k) { return this.m.has(k) ? this.m.get(k) : null; }
  num(k) { return Number(this.get(k) || 0); }
  set(k, v) { this.m.set(k, String(v)); this.dirty.add(k); }
  async flush() {
    if (!this.dirty.size) return;
    const rows = [...this.dirty].map((k) => [k, this.m.get(k)]);
    this.dirty.clear();
    await this.db.prepare(`INSERT INTO meta (k, v) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?) WHERE true
      ON CONFLICT(k) DO UPDATE SET v = excluded.v`).bind(JSON.stringify(rows)).run();
  }
}

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  schemaReady = true;
}

class Budget { constructor(n) { this.left = n; } take() { if (this.left <= 0) return false; this.left--; return true; } }

/* ---------------- Fuel Finder auth ---------------- */
async function token(env, meta, budget) {
  const tok = meta.get('access_token');
  const exp = meta.num('access_expires');
  if (tok && exp - now() > 120000) return tok;

  // try the refresh token first, then a fresh login
  const refresh = meta.get('refresh_token');
  const rexp = meta.num('refresh_expires');
  let data = null;
  if (refresh && rexp - now() > 120000 && budget.take()) {
    data = await post(`${API}/oauth/regenerate_access_token`, { client_id: env.FF_CLIENT_ID, refresh_token: refresh }).catch(() => null);
  }
  if (!data) {
    if (!env.FF_CLIENT_ID || !env.FF_CLIENT_SECRET) throw new HttpError(500, 'The price helper is missing its Fuel Finder keys (FF_CLIENT_ID / FF_CLIENT_SECRET).');
    if (!budget.take()) throw new HttpError(503, 'Busy, try again shortly.');
    data = await post(`${API}/oauth/generate_access_token`, { client_id: env.FF_CLIENT_ID, client_secret: env.FF_CLIENT_SECRET });
  }
  const t = now();
  meta.set('access_token', data.access_token);
  meta.set('access_expires', t + (data.expires_in || 3600) * 1000);
  if (data.refresh_token) {
    meta.set('refresh_token', data.refresh_token);
    meta.set('refresh_expires', t + (data.refresh_token_expires_in || 172800) * 1000);
  }
  return data.access_token;
}

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

async function post(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || j.success === false || !j.data?.access_token) {
    throw new HttpError(502, `Fuel Finder login failed (${r.status}${j?.message ? ': ' + j.message : ''}).`);
  }
  return j.data;
}

async function apiGet(env, meta, budget, path, params) {
  if (!budget.take()) return { skipped: true };
  const tok = await token(env, meta, budget);
  const qs = new URLSearchParams(params).toString();
  const r = await fetch(`${API}${path}?${qs}`, { headers: { Authorization: `Bearer ${tok}`, Accept: 'application/json' } });
  if (r.status === 401) { meta.set('access_expires', 0); throw new HttpError(502, 'Fuel Finder rejected the access token; it will be renewed on the next request.'); }
  if (r.status === 404 || (r.status === 400 && Number(params['batch-number']) > 1)) return { rows: [] };   // past the last batch
  if (r.status === 429) throw new HttpError(503, 'Fuel Finder rate limit reached, try again in a minute.');
  if (!r.ok) throw new HttpError(502, `Fuel Finder request failed (${r.status}).`);
  const j = await r.json();
  const rows = Array.isArray(j) ? j : Array.isArray(j.data) ? j.data : [];
  return { rows };
}

/* ---------------- syncing ---------------- */
function stationRow(s) {
  const loc = s.location || {};
  const lat = Number(loc.latitude), lng = Number(loc.longitude);
  if (!s.node_id || !isFinite(lat) || !isFinite(lng)) return null;
  const addr = [loc.address_line_1, loc.address_line_2, loc.city].filter(Boolean).join(', ');
  return [s.node_id, s.trading_name || '', s.brand_name || '', lat, lng, loc.postcode || '', addr,
    s.is_motorway_service_station ? 1 : 0, s.is_supermarket_service_station ? 1 : 0, s.temporary_closure ? 1 : 0,
    JSON.stringify(s.amenities || []), JSON.stringify(s.opening_times || null)];
}

const chunks = (a, n) => { const out = []; for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n)); return out; };
const col = (i) => `json_extract(value, '$[${i}]')`;

async function saveStations(db, list) {
  const rows = [], closed = [];
  for (const s of list) {
    if (s.permanent_closure === true) { if (s.node_id) closed.push(s.node_id); continue; }
    const r = stationRow(s); if (r) rows.push(r);
  }
  for (const part of chunks(rows, 1500)) {
    await db.prepare(`INSERT INTO stations (id, name, brand, lat, lng, postcode, address, motorway, supermarket, temp_closed, amenities, hours)
      SELECT ${[...Array(12).keys()].map(col).join(', ')} FROM json_each(?) WHERE true
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, brand = excluded.brand, lat = excluded.lat, lng = excluded.lng,
        postcode = excluded.postcode, address = excluded.address, motorway = excluded.motorway, supermarket = excluded.supermarket,
        temp_closed = excluded.temp_closed, amenities = excluded.amenities, hours = excluded.hours`).bind(JSON.stringify(part)).run();
  }
  if (closed.length) await db.prepare('DELETE FROM stations WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(closed)).run();
}

function normPrice(p) {
  let v = Number(p);
  if (!isFinite(v) || v <= 0) return null;
  if (v < 10) v *= 100;            // a few sites report pounds instead of pence
  return Math.round(v * 10) / 10;
}

async function savePrices(db, list) {
  const rows = [];
  for (const s of list) {
    for (const fp of s.fuel_prices || []) {
      const fuel = String(fp.fuel_type || '').toUpperCase(), price = normPrice(fp.price);
      if (!s.node_id || !fuel || price == null) continue;
      rows.push([s.node_id, fuel, price, fp.price_change_effective_timestamp || fp.price_last_updated || null]);
    }
  }
  for (const part of chunks(rows, 5000)) {
    await db.prepare(`INSERT INTO prices (id, fuel, price, updated) SELECT ${[0, 1, 2, 3].map(col).join(', ')} FROM json_each(?) WHERE true
      ON CONFLICT(id, fuel) DO UPDATE SET price = excluded.price, updated = excluded.updated`).bind(JSON.stringify(part)).run();
  }
}

/**
 * One dataset ("stations" or "prices") moves through: full load (batch by batch,
 * resumable across requests) → incremental updates whenever it is older than its TTL.
 */
async function syncDataset(env, meta, budget, kind) {
  const db = env.DB;
  const path = kind === 'stations' ? '/pfs' : '/pfs/fuel-prices';
  const save = kind === 'stations' ? saveStations : savePrices;
  const ttl = kind === 'stations' ? STATIONS_TTL : PRICES_TTL;

  if (!meta.get(`${kind}_full_done`)) {
    let batch = meta.num(`${kind}_full_next`) || 1;
    if (batch === 1 && !meta.get(`${kind}_full_started`)) meta.set(`${kind}_full_started`, now());
    while (true) {
      const res = await apiGet(env, meta, budget, path, { 'batch-number': batch });
      if (res.skipped) return;
      if (!res.rows.length) {
        meta.set(`${kind}_full_done`, 1);
        meta.set(`${kind}_synced`, meta.get(`${kind}_full_started`));
        return;
      }
      await save(db, res.rows);
      batch++;
      meta.set(`${kind}_full_next`, batch);
    }
  }

  const synced = meta.num(`${kind}_synced`);
  if (now() - synced < ttl) return;
  if (!meta.get(`${kind}_inc_started`)) meta.set(`${kind}_inc_started`, now());
  const since = ffTime(synced - 5 * 60 * 1000);       // small overlap so nothing slips between syncs
  let batch = meta.num(`${kind}_inc_next`) || 1;
  while (true) {
    const res = await apiGet(env, meta, budget, path, { 'batch-number': batch, 'effective-start-timestamp': since });
    if (res.skipped) { meta.set(`${kind}_inc_next`, batch); return; }
    if (!res.rows.length) break;
    await save(db, res.rows);
    batch++;
  }
  meta.set(`${kind}_synced`, meta.get(`${kind}_inc_started`));
  meta.set(`${kind}_inc_next`, 1);
  meta.set(`${kind}_inc_started`, '');
}

async function sync(env, meta) {
  // one sync at a time (the API allows a single concurrent request)
  if (now() - meta.num('sync_lock') < 25000) return;
  meta.set('sync_lock', now());
  await meta.flush();
  try {
    const budget = new Budget(CALL_BUDGET);
    await syncDataset(env, meta, budget, 'stations');
    await syncDataset(env, meta, budget, 'prices');
  } finally {
    meta.set('sync_lock', 0);
    await meta.flush();
  }
}

/* ---------------- queries ---------------- */
const R = 6371008.8, rad = (d) => d * Math.PI / 180;
function distToSegM(p, a, b) {
  const k = Math.cos(rad(p[0])) * 111320, kl = 110540;
  const ax = (a[1] - p[1]) * k, ay = (a[0] - p[0]) * kl, bx = (b[1] - p[1]) * k, by = (b[0] - p[0]) * kl;
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  const t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}

async function query(env, body) {
  const db = env.DB;
  let line = Array.isArray(body.line) ? body.line.filter((p) => Array.isArray(p) && isFinite(p[0]) && isFinite(p[1])).slice(0, 1000) : null;
  let bbox = Array.isArray(body.bbox) && body.bbox.length === 4 ? body.bbox.map(Number) : null;
  const radius = Math.min(5000, Math.max(100, Number(body.radius) || 1500));
  if (line && line.length) {
    const pad = radius / 111000;
    const lats = line.map((p) => p[0]), lngs = line.map((p) => p[1]);
    const latMid = (Math.min(...lats) + Math.max(...lats)) / 2;
    bbox = [Math.min(...lats) - pad, Math.min(...lngs) - pad / Math.cos(rad(latMid)), Math.max(...lats) + pad, Math.max(...lngs) + pad / Math.cos(rad(latMid))];
  }
  if (!bbox || bbox.some((v) => !isFinite(v))) throw new HttpError(400, 'Send either "line" (a list of [lat, lng]) or "bbox" ([south, west, north, east]).');
  if ((bbox[2] - bbox[0]) * (bbox[3] - bbox[1]) > 40) throw new HttpError(400, 'That area is too big. Zoom in or use a route.');

  const { results } = await db.prepare(`SELECT s.id, s.name, s.brand, s.lat, s.lng, s.postcode, s.address, s.motorway, s.supermarket,
      s.temp_closed, s.amenities, s.hours, p.fuel, p.price, p.updated
    FROM stations s LEFT JOIN prices p ON p.id = s.id
    WHERE s.lat BETWEEN ? AND ? AND s.lng BETWEEN ? AND ? LIMIT 20000`).bind(bbox[0], bbox[2], bbox[1], bbox[3]).all();

  const byId = new Map();
  for (const r of results) {
    let s = byId.get(r.id);
    if (!s) {
      s = { id: r.id, name: r.name, brand: r.brand, lat: r.lat, lng: r.lng, postcode: r.postcode, address: r.address,
        motorway: !!r.motorway, supermarket: !!r.supermarket, closed: !!r.temp_closed,
        amenities: safeJson(r.amenities, []), hours: safeJson(r.hours, null), prices: {} };
      byId.set(r.id, s);
    }
    if (r.fuel) s.prices[r.fuel] = { p: r.price, t: r.updated };
  }
  let out = [...byId.values()];
  if (line && line.length > 1) {
    out = out.filter((s) => {
      const p = [s.lat, s.lng];
      for (let i = 1; i < line.length; i++) if (distToSegM(p, line[i - 1], line[i]) <= radius) return true;
      return false;
    });
  } else if (line && line.length === 1) {
    out = out.filter((s) => distToSegM([s.lat, s.lng], line[0], line[0]) <= radius);
  }
  return out.slice(0, MAX_RESULTS);
}
function safeJson(s, d) { try { return s ? JSON.parse(s) : d; } catch { return d; } }

/* ---------------- cafés (OpenStreetMap via Overpass, cached in D1) ---------------- */
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const TILE = 0.25;                       // degrees (~28 km × 17 km in the UK)
const CAFE_TTL = 30 * 24 * 3600 * 1000;  // cafés change slowly
const TILE_BUDGET = 10;                  // tiles fetched from Overpass per request
const BIKER_WORDS = 'biker|bikers|moto|motorrad|motorcycl|motorbike|rider|harley|ducati|triumph|ace caf|petrolhead|pit ?stop|bike ?(&|and|n) ?brew|bikes? ?(&|and|n) ?(coffee|breakfast)|trucker|transport caf';
const CYCLE_WORDS = 'bike|bicycle|cycl|velo|vélo|pedal|peloton|spoke|wheel|cadence|domestique|saddle|chainring';
const RX_BIKER = new RegExp(BIKER_WORDS, 'i'), RX_CYCLE = new RegExp(CYCLE_WORDS, 'i');

const tileKey = (la, lo) => `${(Math.floor(la / TILE) * TILE).toFixed(2)}_${(Math.floor(lo / TILE) * TILE).toFixed(2)}`;
function tilesFor(b) {
  const out = [];
  for (let la = Math.floor(b[0] / TILE) * TILE; la < b[2]; la += TILE)
    for (let lo = Math.floor(b[1] / TILE) * TILE; lo < b[3]; lo += TILE) out.push(tileKey(la + 1e-9, lo + 1e-9));
  return out;
}

function classifyCafe(amenity, name, mf) {
  if (mf && mf !== 'no') return 'biker';
  if (RX_BIKER.test(name)) return 'biker';
  if (RX_CYCLE.test(name)) return 'cycling';
  return amenity === 'cafe' ? 'cafe' : null;
}

async function fetchTile(tile) {
  const [la, lo] = tile.split('_').map(Number);
  const bb = `(${la.toFixed(2)},${lo.toFixed(2)},${(la + TILE).toFixed(2)},${(lo + TILE).toFixed(2)})`;
  const eat = '["amenity"~"^(restaurant|pub|biergarten|fast_food)$"]';
  const q = `[out:csv(::type,::id,::lat,::lon,amenity,name,motorcycle_friendly,opening_hours,website;false)][timeout:25];` +
    `(nwr["amenity"="cafe"]${bb};nwr${eat}["name"~"${BIKER_WORDS}|${CYCLE_WORDS}",i]${bb};nwr${eat}["motorcycle_friendly"]${bb};);out center;`;
  let lastErr;
  for (const url of OVERPASS) {
    try {
      const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Twisty route planner (personal use)' } });
      if (!r.ok) { lastErr = new Error(`Overpass ${r.status}`); continue; }
      const text = await r.text();
      if (/^\s*</.test(text)) { lastErr = new Error('Overpass returned an error page'); continue; }
      const rows = [];
      for (const line of text.split('\n')) {
        const f = line.split('\t');
        if (f.length < 6) continue;
        const lat = Number(f[2]), lng = Number(f[3]), name = (f[5] || '').trim();
        if (!name || !isFinite(lat) || !isFinite(lng)) continue;
        const kind = classifyCafe(f[4], name, f[6]);
        if (!kind) continue;
        const web = /^https?:\/\//.test(f[8] || '') ? f[8].trim() : '';
        rows.push([f[0][0] + f[1], name.slice(0, 120), lat, lng, kind, f[4], (f[7] || '').slice(0, 200), web.slice(0, 300), tileKey(lat, lng)]);
      }
      return rows;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('Overpass unavailable');
}

async function saveTile(db, tile, rows) {
  await db.prepare('DELETE FROM cafes WHERE tile = ?').bind(tile).run();
  for (let i = 0; i < rows.length; i += 2000) {
    await db.prepare(`INSERT OR REPLACE INTO cafes (id, name, lat, lng, kind, amenity, hours, web, tile)
      SELECT ${[...Array(9).keys()].map((i) => `json_extract(value, '$[${i}]')`).join(', ')} FROM json_each(?)`).bind(JSON.stringify(rows.slice(i, i + 2000))).run();
  }
  await db.prepare('INSERT INTO cafe_tiles (tile, fetched) VALUES (?, ?) ON CONFLICT(tile) DO UPDATE SET fetched = excluded.fetched').bind(tile, now()).run();
}

async function cafes(env, body) {
  const db = env.DB;
  const boxes = (Array.isArray(body.bboxes) ? body.bboxes : body.bbox ? [body.bbox] : [])
    .map((b) => (Array.isArray(b) ? b.map(Number) : null)).filter((b) => b && b.length === 4 && b.every(isFinite)).slice(0, 80);
  if (!boxes.length) throw new HttpError(400, 'Send "bboxes": a list of [south, west, north, east].');
  const need = [...new Set(boxes.flatMap(tilesFor))];
  if (need.length > 120) throw new HttpError(400, 'That area is too big. Zoom in or use a shorter route.');

  const { results: have } = await db.prepare('SELECT tile, fetched FROM cafe_tiles WHERE tile IN (SELECT value FROM json_each(?))').bind(JSON.stringify(need)).all();
  const fresh = new Map(have.map((r) => [r.tile, r.fetched]));
  const missing = need.filter((t) => !(now() - (fresh.get(t) || 0) < CAFE_TTL));
  let loaded = 0, warning = null;
  for (const t of missing.slice(0, TILE_BUDGET)) {
    try { await saveTile(db, t, await fetchTile(t)); loaded++; }
    catch (e) { warning = 'Some café data could not be loaded right now: ' + e.message; break; }
  }

  // one query over the union of the boxes
  const s = Math.min(...boxes.map((b) => b[0])), w = Math.min(...boxes.map((b) => b[1])), n = Math.max(...boxes.map((b) => b[2])), e = Math.max(...boxes.map((b) => b[3]));
  const { results } = await db.prepare('SELECT id, name, lat, lng, kind, amenity, hours, web FROM cafes WHERE lat BETWEEN ? AND ? AND lng BETWEEN ? AND ? LIMIT 20000').bind(s, n, w, e).all();
  const kinds = new Set(Array.isArray(body.kinds) && body.kinds.length ? body.kinds : ['biker', 'cycling', 'cafe']);
  const inBox = (r) => boxes.some((b) => r.lat >= b[0] && r.lat <= b[2] && r.lng >= b[1] && r.lng <= b[3]);
  const list = results.filter((r) => kinds.has(r.kind) && inBox(r)).slice(0, 3000);
  return { cafes: list, complete: missing.length <= loaded, tiles_left: Math.max(0, missing.length - loaded), warning };
}

/* ---------------- HTTP ---------------- */
function cors(req, env) {
  const allowed = (env.ALLOWED_ORIGINS || 'https://ncp333.github.io').split(',').map((s) => s.trim());
  const origin = req.headers.get('Origin') || '';
  const ok = allowed.includes(origin) || /^http:\/\/localhost(:\d+)?$/.test(origin);
  return ok ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' } : { Vary: 'Origin' };
}
const json = (obj, status, headers) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });

export default {
  async fetch(req, env, ctx) {
    const h = cors(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    const url = new URL(req.url);
    try {
      if (!env.DB) throw new HttpError(500, 'The price helper has no database. Bind a D1 database named DB.');
      await ensureSchema(env.DB);
      const meta = await new Meta(env.DB).load();

      if (url.pathname === '/' || url.pathname === '/status') {
        let syncError = null;
        await sync(env, meta).catch((e) => { syncError = e.message; });
        const st = await env.DB.prepare('SELECT COUNT(*) AS n FROM stations').first();
        const pr = await env.DB.prepare('SELECT COUNT(DISTINCT id) AS n FROM prices').first();
        return json({
          ok: true, stations: st.n, stations_with_prices: pr.n,
          stations_complete: !!meta.get('stations_full_done'), prices_complete: !!meta.get('prices_full_done'),
          prices_synced: meta.num('prices_synced') || null, warning: syncError,
          source: 'Fuel Finder, GOV.UK. Contains public sector information licensed under the Open Government Licence v3.0.',
        }, 200, h);
      }

      if (url.pathname === '/stations') {
        if (!h['Access-Control-Allow-Origin'] && req.headers.get('Origin')) throw new HttpError(403, 'This price helper only answers Twisty.');
        const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {
          bbox: url.searchParams.get('bbox')?.split(',').map(Number),
        };
        let syncError = null;
        await sync(env, meta).catch((e) => { syncError = e.message; });
        const stations = await query(env, body);
        return json({
          stations,
          complete: !!meta.get('stations_full_done') && !!meta.get('prices_full_done'),
          prices_synced: meta.num('prices_synced') || null,
          warning: syncError,
          source: 'Fuel Finder, GOV.UK (Open Government Licence v3.0)',
        }, 200, h);
      }
      if (url.pathname === '/cafes') {
        if (!h['Access-Control-Allow-Origin'] && req.headers.get('Origin')) throw new HttpError(403, 'This helper only answers Twisty.');
        const body = await req.json().catch(() => ({}));
        return json({ ...(await cafes(env, body)), source: 'Cafés © OpenStreetMap contributors' }, 200, h);
      }
      return json({ error: 'Not found' }, 404, h);
    } catch (e) {
      return json({ error: e.message || 'Something went wrong.' }, e.status || 500, h);
    }
  },
};
