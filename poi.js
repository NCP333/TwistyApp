/* Twisty — coffee & fuel stops, imported café lists, and Google Maps export.
   Loaded after app.js and uses its globals (S, map, $, el, store, …). */
'use strict';

const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const GM_MAX_WAYPOINTS = 9;
// Twisty price helper (Cloudflare Worker holding the Fuel Finder keys). Empty = live prices off.
const PRICE_HELPER_URL = 'https://twisty-prices.nandesh94.workers.dev';
const FUELS = { E10: 'Unleaded (E10)', E5: 'Super unleaded (E5)', B7_STANDARD: 'Diesel', B7_PREMIUM: 'Premium diesel' };
const FUEL_SHORT = { E10: 'E10', E5: 'E5', B7_STANDARD: 'Diesel', B7_PREMIUM: 'Prem. diesel', B10: 'B10', HVO: 'HVO' };

const POI_KINDS = {
  biker:   { label: 'Biker café',   radius: 3000, color: '#df2459' },
  cycling: { label: 'Cycling café', radius: 3000, color: '#0a8a85' },
  cafe:    { label: 'Café',         radius: 800,  color: '#8a5a2b' },
  fuel:    { label: 'Fuel',         radius: 500,  color: '#475569' },
  list:    { label: 'From my list', radius: 5000, color: '#7c3aed' },
};
// "Biker & cycle cafés": places whose name or tags say they're for riders
const BIKER_WORDS = 'biker|bikers|moto|motorrad|motorcycl|motorbike|rider|harley|ducati|triumph|ace caf|petrolhead|pit ?stop|bike ?(&|and|n) ?brew|bikes? ?(&|and|n) ?(coffee|breakfast)|trucker|transport caf';
const CYCLE_WORDS = 'bike|bicycle|cycl|velo|vélo|pedal|peloton|spoke|wheel|cadence|domestique|saddle|chainring';
const RX_BIKER = new RegExp(BIKER_WORDS, 'i');
const RX_CYCLE = new RegExp(CYCLE_WORDS, 'i');

const P = {
  kinds: new Set(store.get('poiKinds2', ['biker', 'lists'])),
  fuel: store.get('fuelType', 'E10'),
  pricesNote: '',
  results: [],
  layer: L.layerGroup().addTo(map),
  ctl: null,
};

/* ---------- small geo helpers ---------- */
function nearestSample(samples, lat, lng, from = 0, to = samples.length, stride = 1) {
  let bi = -1, bd = Infinity;
  for (let i = Math.max(0, from); i < Math.min(samples.length, to); i += stride) {
    const d = hav([lat, lng], samples[i]); if (d < bd) { bd = d; bi = i; }
  }
  return { i: bi, d: bd };
}
function nearestFine(samples, lat, lng) {
  const c = nearestSample(samples, lat, lng, 0, samples.length, 4);
  return nearestSample(samples, lat, lng, c.i - 6, c.i + 7, 1);
}
// Douglas–Peucker on lat/lng using a local metric projection
function simplify(pts, tolM) {
  if (pts.length < 3) return pts.slice();
  const k = Math.cos(rad(pts[0][0])) * 111320, kl = 110540;
  const xy = pts.map(([la, lo]) => [lo * k, la * kl]);
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = xy[a], [bx, by] = xy[b], dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1;
    let mi = -1, md = 0;
    for (let i = a + 1; i < b; i++) {
      const t = Math.max(0, Math.min(1, ((xy[i][0] - ax) * dx + (xy[i][1] - ay) * dy) / L2));
      const d = Math.hypot(xy[i][0] - ax - t * dx, xy[i][1] - ay - t * dy);
      if (d > md) { md = d; mi = i; }
    }
    if (md > tolM) { keep[mi] = 1; stack.push([a, mi], [mi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

/* ---------- searching ---------- */
function classify(tags) {
  if (tags.amenity === 'fuel') return 'fuel';
  const name = (tags.name || '') + ' ' + (tags['name:en'] || '') + ' ' + (tags.description || '');
  if (tags.motorcycle_friendly && tags.motorcycle_friendly !== 'no') return 'biker';
  if (RX_BIKER.test(name)) return 'biker';
  if (RX_CYCLE.test(name)) return 'cycling';
  if (/^service:bicycle|^cycling|^cyclist/.test(Object.keys(tags).join(' '))) return 'cycling';
  return tags.amenity === 'cafe' ? 'cafe' : null;
}

// Boxes that cover the route in ~12 km pieces, padded by the search distance (much faster than "around" a long line)
function routeBoxes(samples, padM) {
  const per = Math.max(50, Math.round(12000 / STEP)), boxes = [];
  for (let i = 0; i < samples.length; i += per) {
    let s = 90, w = 180, n = -90, e = -180;
    for (let j = i; j < Math.min(samples.length, i + per + 1); j++) { const [la, lo] = samples[j]; s = Math.min(s, la); n = Math.max(n, la); w = Math.min(w, lo); e = Math.max(e, lo); }
    const dLat = padM / 111000, dLng = padM / (111000 * Math.cos(rad((s + n) / 2)));
    boxes.push([s - dLat, w - dLng, n + dLat, e + dLng]);
  }
  return boxes;
}

// Direct Overpass query (used for fuel when there's no helper, and as a fallback for cafés)
function overpassQuery(boxes, kinds) {
  const bb = (b) => `(${b.map((v) => v.toFixed(4)).join(',')})`;
  const eat = '["amenity"~"^(restaurant|pub|biergarten|fast_food)$"]';
  const q = [];
  for (const b of boxes) {
    if (kinds.has('cafe')) q.push(`nwr["amenity"="cafe"]${bb(b)};`);
    else if (kinds.has('biker') || kinds.has('cycling')) q.push(`nwr["amenity"="cafe"]["name"~"${BIKER_WORDS}|${CYCLE_WORDS}",i]${bb(b)};`);
    if (kinds.has('biker') || kinds.has('cycling') || kinds.has('cafe')) { q.push(`nwr${eat}["name"~"${BIKER_WORDS}|${CYCLE_WORDS}",i]${bb(b)};`); q.push(`nwr${eat}["motorcycle_friendly"]${bb(b)};`); }
    if (kinds.has('fuel')) q.push(`nwr["amenity"="fuel"]${bb(b)};`);
  }
  if (!q.length) return null;
  return `[out:json][timeout:30];(${q.join('')});out center tags 1500;`;
}
function fromOverpass(j, kinds) {
  const out = [], seen = new Set();
  for (const e of j.elements || []) {
    const t = e.tags || {};
    const lat = e.lat ?? e.center?.lat, lng = e.lon ?? e.center?.lon;
    const nm = t.name || (t.amenity === 'fuel' ? (t.brand || t.operator) : null);
    if (lat == null || !nm) continue;
    const kind = classify(t);
    if (!kind || !kinds.has(kind)) continue;
    const key = nm.toLowerCase() + Math.round(lat * 1000) + Math.round(lng * 1000);
    if (seen.has(key)) continue; seen.add(key);
    out.push({ id: e.type + e.id, name: t.amenity === 'fuel' && t.brand && !nm.toLowerCase().includes(t.brand.toLowerCase()) ? `${t.brand} · ${nm}` : nm, lat, lng, kind, hours: t.opening_hours, web: t.website || t['contact:website'], src: 'OpenStreetMap' });
  }
  return out;
}

/* Cafés in the given boxes. Kinds: any of 'biker', 'cycling', 'cafe'.
   Uses the Twisty helper's café cache (fast); falls back to Overpass directly. */
async function fetchCafeList(boxes, kinds, signal, say = () => {}) {
  const ks = new Set(kinds);
  if (PRICE_HELPER_URL) {
    try {
      let j, tries = 0;
      do {
        const r = await fetch(PRICE_HELPER_URL.replace(/\/$/, '') + '/cafes', { method: 'POST', signal, headers: { 'Content-Type': 'text/plain' },
          body: JSON.stringify({ bboxes: boxes.map((b) => b.map((v) => +v.toFixed(4))), kinds: [...ks] }) });
        j = await r.json().catch(() => null);
        if (!r.ok || !j) throw new Error(j?.error || `Café search failed (${r.status}).`);
        if (!j.complete) say('Loading cafés for this area for the first time…');
        tries++;
      } while (!j.complete && !j.warning && tries < 8);
      return (j.cafes || []).map((c) => ({ id: 'osm' + c.id, name: c.name, lat: c.lat, lng: c.lng, kind: c.kind, hours: c.hours || undefined, web: c.web || undefined, src: 'OpenStreetMap' }));
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      if (/too big/i.test(e.message)) throw e;
      say('The café helper is unavailable, trying the public café servers…');
    }
  }
  const q = overpassQuery(boxes, ks);
  return q ? fromOverpass(await overpass(q, signal), ks) : [];
}

async function overpass(query, signal) {
  let lastErr;
  for (const url of OVERPASS) {
    // give each server 25 s, then try the next one
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 25000);
    const onAbort = () => ctl.abort(); signal?.addEventListener('abort', onAbort);
    try {
      const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(query), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ctl.signal });
      if (r.status === 429 || r.status === 504) { lastErr = new Error('The café search servers are busy. Try again in a minute.'); continue; }
      if (!r.ok) { lastErr = new Error(`Café search failed (${r.status}).`); continue; }
      const j = await r.json();
      if (j.remark && /runtime error|timed out|out of memory/i.test(j.remark) && !(j.elements || []).length) { lastErr = new Error('The café search took too long. Try a shorter route or a smaller area.'); continue; }
      return j;
    } catch (e) {
      if (signal?.aborted) throw e;
      lastErr = new Error(e.name === 'AbortError' ? 'The café search took too long. Try again, or try a smaller area.' : 'Could not reach the café search servers.');
    } finally { clearTimeout(t); signal?.removeEventListener('abort', onAbort); }
  }
  throw lastErr;
}

function searchArea() {
  const c = S.cands[S.sel];
  if (c) {
    let tol = 120, line = simplify(c.samples, tol);
    while (line.length > 350) { tol *= 1.6; line = simplify(c.samples, tol); }
    return { line, route: c };
  }
  const b = map.getBounds();
  const diag = hav([b.getSouth(), b.getWest()], [b.getNorth(), b.getEast()]);
  if (diag > 120000) return { tooBig: true };
  return { bbox: [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()] };
}

async function findPois() {
  const area = searchArea();
  if (area.tooBig) { poiStatus('Zoom in to a smaller area, or plan a route, then search again.'); return; }
  P.ctl?.abort(); P.ctl = new AbortController();
  const kinds = P.kinds;
  const out = [];
  $('poiFind').disabled = true;
  try {
    const boxes = area.route ? routeBoxes(area.route.samples, POI_KINDS.biker.radius) : [area.bbox];
    const ck = new Set();
    if (kinds.has('biker')) { ck.add('biker'); ck.add('cycling'); }
    if (kinds.has('cafe')) { ck.add('biker'); ck.add('cycling'); ck.add('cafe'); }
    if (ck.size) {
      poiStatus(area.route ? 'Searching for cafés along your route…' : 'Searching for cafés here…');
      out.push(...await fetchCafeList(boxes, [...ck], P.ctl.signal, poiStatus));
    }
    if (kinds.has('fuel') && !PRICE_HELPER_URL) {
      const q = overpassQuery(area.route ? routeBoxes(area.route.samples, POI_KINDS.fuel.radius) : [area.bbox], new Set(['fuel']));
      out.push(...fromOverpass(await overpass(q, P.ctl.signal), new Set(['fuel'])));
    }
    if (kinds.has('fuel') && PRICE_HELPER_URL) {
      poiStatus('Getting live fuel prices…');
      try { out.push(...await fetchFuelPrices(area, P.ctl.signal)); }
      catch (e) { if (e.name === 'AbortError') throw e; P.pricesNote = e.message + ' Showing other stops only.'; }
    }
    if (kinds.has('lists')) {
      for (const lst of store.get('lists', [])) for (const p of lst.places) out.push({ id: 'l' + lst.id + p.lat + p.lng, name: p.n, lat: p.lat, lng: p.lng, kind: 'list', note: p.d, src: lst.name });
    }
    // place each one relative to the route (or the map view)
    const res = [];
    for (const p of out) {
      if (area.route) {
        const n = nearestFine(area.route.samples, p.lat, p.lng);
        if (n.d > POI_KINDS[p.kind].radius) continue;
        p.idx = n.i; p.off = n.d; p.along = n.i * STEP;
      } else if (area.bbox) {
        const [s, w, nn, e] = area.bbox;
        if (p.lat < s || p.lat > nn || p.lng < w || p.lng > e) continue;
        p.off = hav([p.lat, p.lng], [map.getCenter().lat, map.getCenter().lng]);
      }
      res.push(p);
    }
    const rankKind = { biker: 0, list: 1, cycling: 2, cafe: 3, fuel: 4 };
    res.sort(area.route ? (a, b) => a.along - b.along : (a, b) => rankKind[a.kind] - rankKind[b.kind] || a.off - b.off);
    P.results = res.slice(0, 150);
    markCheapest(P.results);
    renderPois();
    poiStatus(P.pricesNote || (P.results.length ? '' : (area.route ? 'Nothing found near this route. Try “Any café”, or search Google Maps.' : 'Nothing found here. Try “Any café”, zoom out a little, or search Google Maps.')));
    if (P.results.length && !area.route) map.fitBounds(L.latLngBounds(P.results.map((p) => [p.lat, p.lng])).pad(0.2), { maxZoom: 13 });
  } catch (e) { if (e.name !== 'AbortError') poiStatus(e.message); }
  finally { $('poiFind').disabled = false; }
}
function poiStatus(m) { $('poiStatus').textContent = m || ''; }

/* ---------- live UK fuel prices (Fuel Finder via the price helper) ---------- */
const titleCase = (s) => (s && s === s.toUpperCase() ? s.toLowerCase().replace(/\b([a-z])/g, (c) => c.toUpperCase()).replace(/\b(Bp|Esso|Mfg|Uk|Ltd|Jet|Asda|Tesco)\b/gi, (w) => ({ bp: 'BP', mfg: 'MFG', uk: 'UK', ltd: 'Ltd' }[w.toLowerCase()] || w)) : s || '');
async function fetchFuelPrices(area, signal) {
  const body = area.line ? { line: area.line.map(([a, b]) => [+a.toFixed(5), +b.toFixed(5)]), radius: POI_KINDS.fuel.radius } : { bbox: area.bbox };
  const r = await fetch(PRICE_HELPER_URL.replace(/\/$/, '') + '/stations', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'text/plain' }, signal });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) throw new Error(j?.error || `Fuel prices are unavailable right now (${r.status}).`);
  P.pricesNote = j.complete ? '' : 'Fuel prices are still loading for the first time, so some stations may be missing. Search again in a minute.';
  return (j.stations || []).filter((s) => !s.closed).map((s) => {
    const brand = titleCase(s.brand), name = titleCase(s.name);
    return { id: 'ff' + s.id, name: brand && !name.toLowerCase().includes(brand.toLowerCase()) ? `${brand} · ${name}` : name || brand, lat: s.lat, lng: s.lng, kind: 'fuel',
      prices: s.prices || {}, postcode: s.postcode, address: titleCase(s.address), motorway: s.motorway, supermarket: s.supermarket,
      amenities: s.amenities || [], open24: !!s.hours?.usual_days && Object.values(s.hours.usual_days).every((d) => d?.is_24_hours), src: 'Fuel Finder' };
  });
}
function priceFor(p) { return p.prices?.[P.fuel]?.p ?? null; }
function ago(iso) {
  const t = Date.parse(iso); if (!t) return '';
  const m = Math.round((Date.now() - t) / 60000);
  return m < 60 ? `${Math.max(1, m)} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
}
function markCheapest(list) {
  let best = null;
  for (const p of list) { p.cheapest = false; const v = priceFor(p); if (v != null && !p.motorway && (best == null || v < priceFor(best))) best = p; }
  if (best) best.cheapest = true;
}

/* ---------- rendering ---------- */
const CUP = '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M4 9h12v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5V9Zm12 1h1.5a2.5 2.5 0 0 1 0 5H16" fill="none" stroke="#fff" stroke-width="2.2" stroke-linejoin="round"/><path d="M8 3c-1 1.5 1 2 0 4M12 3c-1 1.5 1 2 0 4" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/></svg>';
const PUMP = '<svg viewBox="0 0 24 24" width="15" height="15"><path d="M5 21V5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v16M4 21h12M7 8h6M15 10h2l2 2v6a1.5 1.5 0 0 0 3 0V9l-3-3" fill="none" stroke="#fff" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg>';
function poiIcon(kind, onRoute, p) {
  const k = POI_KINDS[kind] || POI_KINDS.cafe;
  const v = p && kind === 'fuel' ? priceFor(p) : null;
  if (v != null) {
    return L.divIcon({ className: '', html: `<div class="price-mk${p.cheapest ? ' best' : ''}${onRoute ? ' on' : ''}">${PUMP}<span>${v.toFixed(1)}</span></div>`, iconSize: [64, 26], iconAnchor: [32, 13], popupAnchor: [0, -12] });
  }
  return L.divIcon({ className: '', html: `<div class="poi-mk${onRoute ? ' on' : ''}" style="background:${k.color}">${kind === 'fuel' ? PUMP : CUP}</div>`, iconSize: [30, 30], iconAnchor: [15, 15], popupAnchor: [0, -14] });
}
function gmPlaceUrl(p) { return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(p.name + ' ' + p.lat.toFixed(5) + ',' + p.lng.toFixed(5))}`; }
function isOnRoute(p) { const c = S.cands[S.sel]; return !!c?.locs.some((l) => l.poi && Math.abs(l.lat - p.lat) < 1e-5 && Math.abs(l.lng - p.lng) < 1e-5); }

function poiPopup(p) {
  const box = el('div', { class: 'popup-actions' },
    el('b', { text: p.name }),
    el('small', { class: 'pp-sub', text: [POI_KINDS[p.kind].label, p.kind === 'list' ? p.src : null, p.off != null && p.along != null ? `${fmtDist(p.along)} in · ${fmtDist(p.off, true)} off route` : null].filter(Boolean).join(' · ') }));
  if (p.prices && Object.keys(p.prices).length) {
    const tbl = el('table', { class: 'pp-prices' });
    for (const f of ['E10', 'E5', 'B7_STANDARD', 'B7_PREMIUM']) {
      const pr = p.prices[f]; if (!pr) continue;
      tbl.append(el('tr', { class: f === P.fuel ? 'mine' : '' }, el('td', { text: FUEL_SHORT[f] }), el('td', { class: 'num', text: pr.p.toFixed(1) + 'p' }), el('td', { class: 'pp-age', text: ago(pr.t) })));
    }
    box.append(tbl);
    const extra = [p.cheapest ? 'Cheapest on this search' : null, p.open24 ? 'Open 24 h' : null, p.motorway ? 'Motorway services' : null, p.amenities?.includes('customer_toilets') ? 'Toilets' : null, p.amenities?.includes('air_pump_or_screenwash') ? 'Air' : null].filter(Boolean);
    if (extra.length) box.append(el('small', { class: 'pp-sub', text: extra.join(' · ') }));
    if (p.address) box.append(el('small', { class: 'pp-sub', text: [p.address, p.postcode].filter(Boolean).join(', ') }));
    box.append(el('small', { class: 'pp-src', text: 'Prices: Fuel Finder, GOV.UK (OGL v3.0)' }));
  }
  if (p.hours) box.append(el('small', { class: 'pp-sub', text: 'Hours: ' + p.hours }));
  if (p.note) box.append(el('small', { class: 'pp-sub', text: p.note.slice(0, 140) }));
  box.append(isOnRoute(p)
    ? el('button', { class: 'alt', text: 'Remove from route', onclick: () => { map.closePopup(); removePoiFromRoute(p); } })
    : el('button', { text: S.cands[S.sel] ? 'Add to route' : 'Ride here', onclick: () => { map.closePopup(); addPoiToRoute(p); } }));
  box.append(el('a', { class: 'pp-link', href: gmPlaceUrl(p), target: '_blank', rel: 'noopener', text: p.kind === 'fuel' && !p.prices ? 'See live prices on Google Maps' : 'Open in Google Maps' }));
  if (p.web && /^https?:\/\//.test(p.web)) box.append(el('a', { class: 'pp-link', href: p.web, target: '_blank', rel: 'noopener', text: 'Website' }));
  return box;
}

function renderPois() {
  P.layer.clearLayers();
  const ul = $('poiList'); ul.replaceChildren();
  for (const p of P.results) {
    const on = isOnRoute(p);
    const m = L.marker([p.lat, p.lng], { icon: poiIcon(p.kind, on, p), zIndexOffset: on ? 500 : p.cheapest ? 400 : 0 }).addTo(P.layer);
    m.bindPopup(() => poiPopup(p), { closeButton: false });
    const where = p.along != null ? `${S.units === 'mi' ? 'mile' : 'km'} ${Math.round((S.units === 'mi' ? p.along / 1609.344 : p.along / 1000))} · ${fmtDist(p.off, true)} off` : fmtDist(p.off, true) + ' away';
    const v = p.kind === 'fuel' ? priceFor(p) : null;
    const label = v != null ? `${FUEL_SHORT[P.fuel]} ${v.toFixed(1)}p${p.cheapest ? ' · cheapest' : ''}${p.motorway ? ' · motorway' : ''}` : POI_KINDS[p.kind].label;
    ul.append(el('li', {},
      el('span', { class: 'poi-dot', style: `background:${POI_KINDS[p.kind].color}` }),
      el('button', { class: 'poi-name', onclick: () => { map.flyTo([p.lat, p.lng], 15, { duration: 0.6 }); setTimeout(() => m.openPopup(), 650); } },
        el('b', { text: p.name }), el('small', { class: p.cheapest ? 'cheap' : '', text: `${label}${p.kind === 'list' ? ' · ' + p.src : ''} · ${where}` })),
      on ? el('button', { class: 'mini on', text: 'Added', onclick: () => removePoiFromRoute(p) })
         : el('button', { class: 'mini', text: S.cands[S.sel] ? 'Add' : 'Go', onclick: () => addPoiToRoute(p) })));
  }
  $('poiFind').textContent = S.cands[S.sel] ? 'Find along route' : 'Find in this area';
}

/* ---------- route editing ---------- */
function locIndices(c) {
  const idx = []; let from = 0;
  c.locs.forEach((l, i) => {
    if (i === 0) { idx.push(0); return; }
    if (i === c.locs.length - 1) { idx.push(c.samples.length - 1); return; }
    const n = nearestSample(c.samples, l.lat, l.lng, from, c.samples.length, 2);
    idx.push(n.i); from = n.i;
  });
  return idx;
}

async function addPoiToRoute(p) {
  const c = S.cands[S.sel];
  if (!c) {   // no route yet: plan A → B to it
    if (S.tab !== 'ab') { S.stops = []; switchTab('ab'); }
    if (!S.stops.length && S.me) addStop({ ...S.me }, 'My location');
    addStop(p, p.name, S.stops.length >= 2 ? 'via' : 'end');
    return;
  }
  const idx = locIndices(c);
  const pi = p.idx ?? nearestFine(c.samples, p.lat, p.lng).i;
  let at = idx.findIndex((v, i) => i > 0 && v > pi);
  if (at < 1) at = c.locs.length - 1;
  const locs = c.locs.map((l) => ({ ...l }));
  locs.splice(at, 0, { lat: p.lat, lng: p.lng, type: 'break', name: p.name, poi: true });
  await rerouteWith(locs, c.kind, `Added ${p.name}.`);
}
async function removePoiFromRoute(p) {
  const c = S.cands[S.sel]; if (!c) return;
  const locs = c.locs.filter((l) => !(l.poi && Math.abs(l.lat - p.lat) < 1e-5 && Math.abs(l.lng - p.lng) < 1e-5));
  await rerouteWith(locs, c.kind, `Removed ${p.name}.`);
}
async function rerouteWith(locs, kind, msg) {
  const ctl = begin();
  try {
    status('Updating route…');
    const j = await valhalla(buildReq(locs), ctl.signal);
    const c = makeCand(j.trip, locs, kind);
    if (!c) throw new Error('No route found with that stop.');
    c.rank = 0;
    if (kind === 'ab') {
      const old = S.stops;
      S.stops = locs.filter((l) => l.type !== 'through').map((l) => ({ lat: l.lat, lng: l.lng, label: l.name || old.find((o) => Math.abs(o.lat - l.lat) < 1e-6 && Math.abs(o.lng - l.lng) < 1e-6)?.label || fmtLatLng(l) }));
      renderStops(); drawMarkers();
    }
    S.cands = [c]; select(0); setHash();
    // keep café positions in sync with the new geometry
    for (const p of P.results) { const n = nearestFine(c.samples, p.lat, p.lng); p.idx = n.i; p.off = n.d; p.along = n.i * STEP; }
    renderPois();
    status(''); if (msg) toast(msg, 2000);
  } catch (e) { if (e.name !== 'AbortError') status(e.message); }
  finally { end(ctl); }
}

function renderRouteStops(c) {
  const ul = $('routeStops'); ul.replaceChildren();
  const ps = c ? c.locs.filter((l) => l.poi) : [];
  ul.hidden = !ps.length;
  for (const l of ps) {
    ul.append(el('li', {}, el('span', { class: 'pin cup' }), el('span', { class: 'startname', text: l.name || fmtLatLng(l) }),
      el('button', { 'aria-label': 'Remove this stop', text: '×', onclick: () => removePoiFromRoute({ ...l }) })));
  }
}

/* ---------- Google Maps export ---------- */
function gmapsLinks(c) {
  const s = c.samples, m = s.length, D = c.total, n = c.coords.length;
  const idx = locIndices(c);
  const pts = [];
  c.locs.forEach((l, k) => { if (k > 0 && k < c.locs.length - 1 && l.type !== 'through') pts.push({ i: idx[k], p: [l.lat, l.lng], must: true }); });
  // Google plans its own roads between stops, and a stop in the middle of a road can be reached from either
  // direction (hence U-turns). So each stop sits a short way past a turn, on the road the route turns onto:
  // Google then has to make that same turn, in the same direction.
  const anchors = [];
  for (let k = 1; k < c.mans.length - 1; k++) {
    const mn = c.mans[k];
    if ((mn.type >= 4 && mn.type <= 6) || mn.type === 26) continue;            // arrivals, roundabout entries
    const d0 = c.cum[Math.min(mn.idx, n - 1)], d1 = c.cum[Math.min(c.mans[k + 1].idx, n - 1)], seg = d1 - d0;
    if (seg < 300) continue;
    const i = Math.min(m - 2, Math.round((d0 + Math.min(450, seg * 0.35)) / STEP));
    anchors.push({ i, p: s[i], score: seg });
  }
  // one anchor per equal slice of the ride: the turn onto the longest stretch in that slice
  const want = Math.max(c.kind === 'loop' ? 3 : 1, Math.ceil(D / 10000));
  for (let q = 0; q < want; q++) {
    const a = (q / want) * m, b = ((q + 1) / want) * m;
    if (pts.some((x) => x.must && x.i >= a && x.i < b)) continue;
    let best = anchors.filter((x) => x.i >= a && x.i < b && x.i > m * 0.03 && x.i < m * 0.97).sort((x, y) => y.score - x.score)[0];
    if (!best) { const i = Math.min(m - 2, Math.round((a + b) / 2)); best = { i, p: s[i] }; }
    if (!pts.some((x) => Math.abs(x.i - best.i) * STEP < 1500)) pts.push(best);
  }
  pts.sort((a, b) => a.i - b.i);
  const Q = [{ i: 0, p: [c.locs[0].lat, c.locs[0].lng] }, ...pts, { i: m - 1, p: [c.locs.at(-1).lat, c.locs.at(-1).lng] }];
  const f = (q) => q.p[0].toFixed(6) + ',' + q.p[1].toFixed(6);
  const links = [];
  for (let k = 0; k < Q.length - 1;) {
    const e = Math.min(Q.length - 1, k + GM_MAX_WAYPOINTS + 1);
    const seg = Q.slice(k, e + 1);
    const wps = seg.slice(1, -1).map(f).join('|');
    links.push({ from: seg[0].i * STEP, to: seg.at(-1).i * STEP, n: seg.length - 2,
      url: `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(f(seg[0]))}&destination=${encodeURIComponent(f(seg.at(-1)))}${wps ? '&waypoints=' + encodeURIComponent(wps) : ''}&travelmode=driving` });
    k = e;
  }
  return links;
}
function renderGmaps(c) {
  const a = $('btnGmaps'), box = $('gmParts');
  box.hidden = true; box.replaceChildren();
  if (!c) return;
  const links = gmapsLinks(c);
  if (links.length === 1) { a.href = links[0].url; a.dataset.multi = ''; return; }
  a.href = '#'; a.dataset.multi = '1';
  box.append(el('p', { class: 'hint', text: `Google Maps takes ${GM_MAX_WAYPOINTS} stops per route, so this ride is split into ${links.length} parts. Open part 1 now and the next part when you reach its end. Tick “Avoid motorways” in Google's route options.` }));
  links.forEach((l, i) => box.append(el('a', { class: 'ghost gm-part', href: l.url, target: '_blank', rel: 'noopener' },
    el('b', { text: `Part ${i + 1}` }), el('span', { class: 'num muted', text: `${fmtDist(l.from)} → ${fmtDist(l.to)}` }))));
}
$('btnGmaps').addEventListener('click', (e) => {
  if ($('btnGmaps').dataset.multi) { e.preventDefault(); $('gmParts').hidden = !$('gmParts').hidden; }
  else toast('In Google Maps, open route options and tick “Avoid motorways”. Google chooses its own roads between stops; for the exact route, use GPX in an app like OsmAnd, Kurviger or Calimoto.', 8000);
});

/* ---------- imported lists ---------- */
function parseCsvLine(line) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
    else if (ch === '"') q = true; else if (ch === ',' || ch === ';' || ch === '\t') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur); return out.map((s) => s.trim());
}
function parsePlaces(text, filename) {
  const places = [];
  const add = (n, lat, lng, d) => { lat = +lat; lng = +lng; if (isFinite(lat) && isFinite(lng) && !(lat === 0 && lng === 0) && Math.abs(lat) <= 90) places.push({ n: String(n || 'Unnamed place').trim().slice(0, 120), lat, lng, d: d ? String(d).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) : undefined }); };
  const t = text.trimStart();
  if (t.startsWith('<')) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    for (const pm of doc.getElementsByTagName('Placemark')) {
      const pt = pm.getElementsByTagName('Point')[0];
      const co = (pt || pm).getElementsByTagName('coordinates')[0]?.textContent.trim().split(/\s+/)[0];
      if (!co) continue;
      const [lng, lat] = co.split(',');
      add(pm.getElementsByTagName('name')[0]?.textContent, lat, lng, pm.getElementsByTagName('description')[0]?.textContent);
    }
    for (const w of doc.getElementsByTagName('wpt')) add(w.getElementsByTagName('name')[0]?.textContent, w.getAttribute('lat'), w.getAttribute('lon'), w.getElementsByTagName('desc')[0]?.textContent);
  } else if (t.startsWith('{') || t.startsWith('[')) {
    const j = JSON.parse(text);
    const feats = Array.isArray(j) ? j : j.features || [];
    for (const f of feats) {
      const g = f.geometry, pr = f.properties || {};
      if (!g || g.type !== 'Point') continue;
      add(pr.name || pr.Title || pr.title || pr.location?.name, g.coordinates[1], g.coordinates[0], pr.description || pr.location?.address || pr.address);
    }
  } else {
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    const head = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
    const col = (...names) => head.findIndex((h) => names.includes(h));
    let ni = col('name', 'title', 'place', 'venue'), la = col('lat', 'latitude', 'y'), lo = col('lng', 'lon', 'long', 'longitude', 'x'), di = col('description', 'desc', 'notes', 'note', 'address');
    const start = la >= 0 && lo >= 0 ? 1 : 0;
    if (start === 0) { ni = 0; la = 1; lo = 2; }
    for (const line of lines.slice(start)) { const r = parseCsvLine(line); add(r[ni], r[la], r[lo], di >= 0 ? r[di] : undefined); }
  }
  if (!places.length) throw new Error(`No places with coordinates found in ${filename}.`);
  return places;
}
async function unzipFirstKml(buf) {
  const v = new DataView(buf);
  for (let o = 0; o + 30 < buf.byteLength && v.getUint32(o, true) === 0x04034b50;) {
    const method = v.getUint16(o + 8, true), size = v.getUint32(o + 18, true), nl = v.getUint16(o + 26, true), xl = v.getUint16(o + 28, true);
    const name = new TextDecoder().decode(new Uint8Array(buf, o + 30, nl));
    const data = new Uint8Array(buf, o + 30 + nl + xl, size);
    if (/\.kml$/i.test(name)) {
      if (method === 0) return new TextDecoder().decode(data);
      if (method === 8 && 'DecompressionStream' in window) return await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
      break;
    }
    if (!size) break;
    o += 30 + nl + xl + size;
  }
  throw new Error('Could not open this KMZ file. In Google My Maps, tick “Export as KML instead of KMZ” and import that file.');
}
$('listFile').addEventListener('change', async (e) => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  try {
    const buf = await file.arrayBuffer();
    const isZip = new Uint8Array(buf.slice(0, 2)).join() === '80,75';
    const text = isZip ? await unzipFirstKml(buf) : new TextDecoder().decode(buf);
    const places = parsePlaces(text, file.name);
    const lists = store.get('lists', []);
    lists.push({ id: Date.now().toString(36), name: file.name.replace(/\.(kml|kmz|gpx|geojson|json|csv)$/i, ''), places });
    if (!store.set('lists', lists)) throw new Error('This list is too large to store on this device.');
    P.kinds.add('lists'); store.set('poiKinds2', [...P.kinds]); syncPoiChips();
    renderLists();
    toast(`Imported ${places.length} places. They now show up when you search for stops.`);
    findPois();
  } catch (err) { toast(err.message || 'Could not read that file.', 5000); }
});
function renderLists() {
  const lists = store.get('lists', []);
  $('listCount').textContent = lists.length ? `· ${lists.length}` : '';
  const ul = $('listList'); ul.replaceChildren();
  for (const l of lists) {
    ul.append(el('li', {},
      el('div', { class: 'nm' }, el('b', { text: l.name }), el('small', { text: `${l.places.length} places` })),
      el('button', { text: 'Show', onclick: () => { P.results = l.places.map((p) => ({ id: 'l' + l.id + p.lat + p.lng, name: p.n, lat: p.lat, lng: p.lng, kind: 'list', note: p.d, src: l.name, off: 0 })); renderPois(); map.fitBounds(L.latLngBounds(P.results.map((p) => [p.lat, p.lng])).pad(0.1)); } }),
      el('button', { text: 'Delete', onclick: (ev) => {
        const b = ev.currentTarget;
        if (b.dataset.arm) { store.set('lists', store.get('lists', []).filter((x) => x.id !== l.id)); renderLists(); }
        else { b.dataset.arm = '1'; b.textContent = 'Sure?'; setTimeout(() => { if (b.isConnected) { delete b.dataset.arm; b.textContent = 'Delete'; } }, 3000); }
      } })));
  }
}

/* ---------- controls ---------- */
function syncPoiChips() {
  $('poiChips').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(P.kinds.has(b.dataset.k))));
  $('fuelPick').hidden = !(P.kinds.has('fuel') && PRICE_HELPER_URL);
  $('fuelType').value = P.fuel;
}
$('fuelType').addEventListener('change', () => {
  P.fuel = $('fuelType').value; store.set('fuelType', P.fuel);
  markCheapest(P.results); renderPois();
});
$('poiChips').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const k = b.dataset.k;
  if (P.kinds.has(k)) P.kinds.delete(k); else P.kinds.add(k);
  store.set('poiKinds2', [...P.kinds]); syncPoiChips();
});
$('poiFind').addEventListener('click', findPois);
$('btnCoffee').addEventListener('click', () => {
  $('panel').classList.remove('collapsed');
  $('poiBlock').scrollIntoView({ behavior: 'smooth', block: 'start' });
  findPois();
});
function updateGoogleSearch() {
  const c = S.cands[S.sel];
  const ctr = c ? L.latLngBounds(c.coords).getCenter() : map.getCenter();
  const z = c ? 10 : Math.max(9, Math.min(14, map.getZoom()));
  const term = P.kinds.has('biker') ? 'biker cafe' : 'cafe';
  $('poiGoogle').href = `https://www.google.com/maps/search/${encodeURIComponent(term)}/@${ctr.lat.toFixed(5)},${ctr.lng.toFixed(5)},${z}z`;
}
map.on('moveend', updateGoogleSearch);
$('poiChips').addEventListener('click', updateGoogleSearch);

/* called by app.js whenever the selected route changes */
window.onRouteChanged = function (c) {
  if (c) for (const p of P.results) { const n = nearestFine(c.samples, p.lat, p.lng); p.idx = n.i; p.off = n.d; p.along = n.i * STEP; }
  renderRouteStops(c);
  renderGmaps(c);
  updateGoogleSearch();
  if (!c) P.results = [];
  renderPois();
};

syncPoiChips();
renderLists();
updateGoogleSearch();
renderPois();
