/* Twisty — curvy motorcycle route planner.
   Map: Leaflet + OSM/CARTO/OpenTopoMap raster tiles.
   Routing: Valhalla "motorcycle" costing (FOSSGIS public server).
   Geocoding: Photon (komoot). */
'use strict';

const VALHALLA = 'https://valhalla1.openstreetmap.de/route';
const PHOTON = 'https://photon.komoot.io/api/';
const STEP = 20;               // resample spacing (m) for curvature analysis
const WINDOW = 25;             // samples in the rolling curvature window (25 × 20 m = 500 m)
const CLASS_LIMITS = [45, 120, 230];   // deg/km thresholds: straight | flowing | curvy | twisty

const CURVY = {
  fast:   { hw: 1.0, trails: 0.0,  loopPts: 3, label: 'Quick' },
  curvy:  { hw: 0.0, trails: 0.0,  loopPts: 3, label: 'Curvy' },
  twisty: { hw: 0.0, trails: 0.25, loopPts: 4, label: 'Extra twisty' },
};

const LANGS = ['en-US','en-GB','de-DE','fr-FR','it-IT','es-ES','ca-ES','nl-NL','pt-PT','pt-BR','pl-PL','cs-CZ','sk-SK','sl-SI','hu-HU','sv-SE','da-DK','nb-NO','fi-FI','ru-RU','uk-UA','el-GR','tr-TR','ja-JP','hi-IN'];

const TILES = [   // all keyless; "Night" is the street map with its colours inverted
  { name: 'Street', url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attr: '© OpenStreetMap contributors', max: 19 },
  { name: 'Terrain', url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', attr: '© OpenStreetMap contributors, SRTM | © OpenTopoMap (CC-BY-SA)', sub: 'abc', max: 17 },
  { name: 'Night', url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attr: '© OpenStreetMap contributors', max: 19, night: true },
  { name: 'Satellite', url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', attr: 'Imagery © Esri, Maxar, Earthstar Geographics', max: 19 },
];

/* ---------- storage helpers ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem('twisty:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('twisty:' + k, JSON.stringify(v)); return true; } catch { return false; } },
};

/* ---------- state ---------- */
const S = {
  tab: 'loop',
  curvy: store.get('curvy', 'curvy'),
  dir: null,
  distKm: store.get('distKm', 120),
  units: store.get('units', 'km'),
  avoid: store.get('avoid', { tolls: false, ferries: false, unpaved: true }),
  me: null,              // {lat,lng}
  loopStart: null,       // {lat,lng,label}
  stops: [],             // A→B: [{lat,lng,label}]
  loopMode: store.get('loopMode', 'ride'),      // 'ride' = just ride, 'coffee' = loop out to a café and back
  coffeeKind: store.get('coffeeKind', 'biker'), // 'biker' = biker & cycle cafés, 'any' = any café
  cands: [],
  sel: -1,
  busy: null,            // AbortController
  ride: null,
};

/* ---------- dom ---------- */
const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v);
  }
  for (const c of kids) if (c != null) n.append(c);
  return n;
};

/* ---------- geo math ---------- */
const R = 6371008.8, rad = (d) => d * Math.PI / 180, deg = (r) => r * 180 / Math.PI;
function hav(a, b) {
  const dLat = rad(b[0] - a[0]), dLon = rad(b[1] - a[1]);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}
function bearing(a, b) {
  const y = Math.sin(rad(b[1] - a[1])) * Math.cos(rad(b[0]));
  const x = Math.cos(rad(a[0])) * Math.sin(rad(b[0])) - Math.sin(rad(a[0])) * Math.cos(rad(b[0])) * Math.cos(rad(b[1] - a[1]));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}
function destPoint(p, brg, dist) {
  const d = dist / R, b = rad(brg), la = rad(p.lat), lo = rad(p.lng);
  const la2 = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(b));
  const lo2 = lo + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(la2));
  return { lat: deg(la2), lng: ((deg(lo2) + 540) % 360) - 180 };
}
const angDiff = (a, b) => { let d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

/* ---------- polyline6 ---------- */
function decode(str, prec = 6) {
  const f = 10 ** prec, out = [];
  let i = 0, lat = 0, lng = 0;
  while (i < str.length) {
    for (const which of [0, 1]) {
      let b, shift = 0, res = 0;
      do { b = str.charCodeAt(i++) - 63; res |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const v = (res & 1) ? ~(res >> 1) : (res >> 1);
      if (which === 0) lat += v; else lng += v;
    }
    out.push([lat / f, lng / f]);
  }
  return out;
}
function encode(coords, prec = 6) {
  const f = 10 ** prec;
  let out = '', pa = 0, pb = 0;
  const enc = (v) => { v = v < 0 ? ~(v << 1) : (v << 1); let s = ''; while (v >= 0x20) { s += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; } return s + String.fromCharCode(v + 63); };
  for (const [la, lo] of coords) { const a = Math.round(la * f), b = Math.round(lo * f); out += enc(a - pa) + enc(b - pb); pa = a; pb = b; }
  return out;
}

/* ---------- formatting ---------- */
const KM_PER_MI = 1.609344;
// Ride-length slider runs 0–100 on a log scale from 5 miles (8 km) to 400 km, so short loops get fine steps
const D_MIN = 8.05, D_MAX = 400;
function sliderToKm(v) {
  const raw = D_MIN * Math.pow(D_MAX / D_MIN, v / 100);
  if (S.units === 'mi') { const mi = raw / KM_PER_MI, st = mi < 20 ? 1 : mi < 60 ? 5 : 10; return Math.round(mi / st) * st * KM_PER_MI; }
  const st = raw < 30 ? 1 : raw < 100 ? 5 : 10; return Math.round(raw / st) * st;
}
function kmToSlider(km) { return Math.round(100 * Math.log(Math.max(D_MIN, km) / D_MIN) / Math.log(D_MAX / D_MIN)); }
function fmtDist(m, short = false) {
  if (S.units === 'mi') {
    const mi = m / 1609.344;
    if (mi < 0.2 && short) return Math.round(m * 3.28084 / 50) * 50 + ' ft';
    return (mi < 10 ? mi.toFixed(1) : Math.round(mi)) + ' mi';
  }
  if (m < 1000 && short) return Math.round(m / 10) * 10 + ' m';
  const km = m / 1000;
  return (km < 10 ? km.toFixed(1) : Math.round(km)) + ' km';
}
function fmtTime(s) {
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return h ? `${h} h ${String(m).padStart(2, '0')}` : `${m} min`;
}
function fmtLatLng(p) { return `${p.lat.toFixed(4)}, ${p.lng.toFixed(4)}`; }

/* ---------- toast ---------- */
let toastT;
function toast(msg, ms = 3500) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, ms);
}
function status(msg) { $('status').textContent = msg || ''; }

/* ---------- map ---------- */
const lastView = store.get('view', { lat: 46.53, lng: 10.45, z: 9 }); // Stelvio area until we know where you are
const map = L.map('map', { zoomControl: false, attributionControl: true, worldCopyJump: true }).setView([lastView.lat, lastView.lng], lastView.z);
L.control.zoom({ position: 'bottomright' }).addTo(map);
let tileIdx = store.get('tiles2', matchMedia('(prefers-color-scheme: dark)').matches ? 2 : 0);
let tileLayer;
function setTiles(i) {
  tileIdx = (i + TILES.length) % TILES.length;
  const t = TILES[tileIdx];
  if (tileLayer) map.removeLayer(tileLayer);
  tileLayer = L.tileLayer(t.url, { attribution: t.attr, subdomains: t.sub || 'abc', maxZoom: t.max, detectRetina: false, crossOrigin: false }).addTo(map);
  store.set('tiles2', tileIdx);
  document.getElementById('map').classList.toggle('night', !!t.night);
}
setTiles(tileIdx);
map.on('moveend', () => { const c = map.getCenter(); store.set('view', { lat: c.lat, lng: c.lng, z: map.getZoom() }); });

const routeLayer = L.layerGroup().addTo(map);
const altLayer = L.layerGroup().addTo(map);
const markerLayer = L.layerGroup().addTo(map);
let meMarker = null;

const icon = (cls, txt) => L.divIcon({ className: '', html: `<div class="mk ${cls}"><span>${txt}</span></div>`, iconSize: [28, 28], iconAnchor: [14, 28], popupAnchor: [0, -26] });
const meIcon = () => L.divIcon({ className: '', html: '<div class="me"><div class="hd" hidden></div></div>', iconSize: [22, 22], iconAnchor: [11, 11] });

function setMe(lat, lng, heading) {
  S.me = { lat, lng };
  if (!meMarker) meMarker = L.marker([lat, lng], { icon: meIcon(), interactive: false, zIndexOffset: 1000 }).addTo(map);
  else meMarker.setLatLng([lat, lng]);
  const hd = meMarker.getElement()?.querySelector('.hd');
  if (hd) { if (heading != null && !isNaN(heading)) { hd.hidden = false; hd.style.transform = `rotate(${heading}deg)`; } else hd.hidden = true; }
}

function locate(fly = true) {
  return new Promise((resolve) => {
    if (!navigator.geolocation) { toast('This browser cannot share your location. Tap the map to choose a start.'); return resolve(null); }
    navigator.geolocation.getCurrentPosition((p) => {
      setMe(p.coords.latitude, p.coords.longitude);
      if (fly) map.flyTo([p.coords.latitude, p.coords.longitude], Math.max(map.getZoom(), 11), { duration: 0.8 });
      resolve(S.me);
    }, (e) => {
      toast(e.code === 1 ? 'Location is blocked. Allow it in your browser settings, or tap the map to choose a start.' : 'Could not get your location. Tap the map to choose a start.');
      resolve(null);
    }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
  });
}

/* ---------- markers ---------- */
function drawMarkers() {
  markerLayer.clearLayers();
  if (S.tab === 'loop' || (S.tab === 'saved' && S.cands[S.sel]?.kind === 'loop')) {
    const p = S.loopStart;
    if (p) {
      const m = L.marker([p.lat, p.lng], { icon: icon('s', 'S'), draggable: true }).addTo(markerLayer);
      m.on('dragend', () => { const ll = m.getLatLng(); setLoopStart({ lat: ll.lat, lng: ll.lng }); });
    }
  } else {
    S.stops.forEach((p, i) => {
      const last = i === S.stops.length - 1 && S.stops.length > 1;
      const m = L.marker([p.lat, p.lng], { icon: icon(i === 0 ? 's' : last ? 'e' : 'v', i === 0 ? 'A' : last ? 'B' : String(i)), draggable: true }).addTo(markerLayer);
      m.on('dragend', () => { const ll = m.getLatLng(); S.stops[i] = { lat: ll.lat, lng: ll.lng, label: fmtLatLng(ll) }; renderStops(); reverse(S.stops[i]).then(renderStops); if (S.stops.length >= 2) plan(); });
    });
  }
}

/* ---------- place names ---------- */
async function reverse(p) {
  try {
    const r = await fetch(`https://photon.komoot.io/reverse?lat=${p.lat}&lon=${p.lng}&limit=1`);
    const j = await r.json();
    const f = j.features?.[0]?.properties;
    if (f) p.label = [f.name || f.street, f.city || f.county || f.state].filter(Boolean).join(', ') || p.label;
  } catch { /* keep coordinates */ }
  return p;
}

function setLoopStart(p, label) {
  S.loopStart = { lat: p.lat, lng: p.lng, label: label || fmtLatLng(p) };
  $('loopStart').textContent = S.loopStart.label;
  drawMarkers();
  if (!label) reverse(S.loopStart).then((q) => { if (S.loopStart === q) $('loopStart').textContent = q.label; });
}

/* ---------- A→B stops ---------- */
function renderStops() {
  const ol = $('stops'); ol.replaceChildren();
  if (!S.stops.length) ol.append(el('li', { class: 'empty', text: 'No start yet. Tap the map or use your location.' }));
  S.stops.forEach((p, i) => {
    const last = i === S.stops.length - 1 && S.stops.length > 1;
    ol.append(el('li', {},
      el('span', { class: 'pin ' + (i === 0 ? 's' : last ? 'e' : 'v'), text: i === 0 ? 'A' : last ? 'B' : String(i) }),
      el('span', { class: 'startname', text: p.label || fmtLatLng(p) }),
      el('button', { 'aria-label': 'Remove this point', text: '×', onclick: () => { S.stops.splice(i, 1); renderStops(); drawMarkers(); if (S.stops.length >= 2) plan(); else clearRoute(); } })));
  });
  if (!S.stops.length && S.me) {
    ol.append(el('li', { class: 'empty' }, el('button', { class: 'link', text: 'Start from my location', onclick: () => { addStop({ ...S.me }, 'My location'); } })));
  }
}
function addStop(p, label, where = 'end') {
  const s = { lat: p.lat, lng: p.lng, label: label || fmtLatLng(p) };
  if (where === 'start') S.stops.unshift(s);
  else if (where === 'via' && S.stops.length >= 2) S.stops.splice(S.stops.length - 1, 0, s);
  else S.stops.push(s);
  renderStops(); drawMarkers();
  if (!label) reverse(s).then(renderStops);
  if (S.stops.length >= 2) plan();
}

/* ---------- map click popup ---------- */
map.on('click', (e) => {
  if (S.ride) return;
  const p = { lat: e.latlng.lat, lng: e.latlng.lng };
  const box = el('div', { class: 'popup-actions' });
  const close = () => map.closePopup();
  if (S.tab === 'ab') {
    if (!S.stops.length) box.append(el('button', { text: 'Start here', onclick: () => { close(); addStop(p); } }));
    else {
      box.append(el('button', { text: S.stops.length === 1 ? 'Ride to here' : 'New destination', onclick: () => { close(); addStop(p); } }));
      if (S.stops.length >= 2) box.append(el('button', { class: 'alt', text: 'Add as stop on the way', onclick: () => { close(); addStop(p, null, 'via'); } }));
      box.append(el('button', { class: 'alt', text: 'Start here instead', onclick: () => { close(); S.stops[0] = { ...p, label: fmtLatLng(p) }; reverse(S.stops[0]).then(renderStops); renderStops(); drawMarkers(); if (S.stops.length >= 2) plan(); } }));
    }
  } else {
    box.append(el('button', { text: 'Start a loop here', onclick: () => { close(); switchTab('loop'); setLoopStart(p); } }));
    box.append(el('button', { class: 'alt', text: 'Plan A → B from here', onclick: () => { close(); S.stops = []; switchTab('ab'); addStop(p); } }));
  }
  L.popup({ closeButton: false, offset: [0, -4] }).setLatLng(e.latlng).setContent(box).openOn(map);
});

/* ---------- Valhalla ---------- */
let lastReq = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function lang() {
  const n = (navigator.language || 'en-US');
  return LANGS.find((l) => l.toLowerCase() === n.toLowerCase()) || LANGS.find((l) => l.slice(0, 2) === n.slice(0, 2).toLowerCase()) || 'en-US';
}
function buildReq(locs, extra = {}) {
  const lvl = CURVY[S.curvy];
  const mo = { use_highways: lvl.hw, use_tolls: S.avoid.tolls ? 0 : 0.5, use_trails: lvl.trails, use_ferry: S.avoid.ferries ? 0 : 0.5 };
  if (S.avoid.unpaved) mo.exclude_unpaved = true;
  return {
    locations: locs.map((l) => {
      const o = { lat: +l.lat.toFixed(6), lon: +l.lng.toFixed(6), type: l.type || 'break' };
      if (l.heading != null) { o.heading = Math.round(l.heading); o.heading_tolerance = 50; }       // ride through in this direction
      else if (l.type === 'through') o.search_filter = { min_road_class: l.minClass || 'tertiary' }; // keep loop stops off dead ends
      return o;
    }),
    costing: 'motorcycle',
    costing_options: { motorcycle: mo },
    directions_options: { units: S.units === 'mi' ? 'miles' : 'kilometers', language: lang() },
    ...extra,
  };
}
async function valhalla(body, signal) {
  // The public server asks for gentle use: keep requests about a second apart.
  const wait = Math.max(0, lastReq + 1100 - Date.now());
  if (wait) await sleep(wait);
  if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
  lastReq = Date.now();
  let res, j;
  try {
    // give up on a request after 30 s so a stalled server can't freeze the planner
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 30000);
    const onAbort = () => ctl.abort(); signal?.addEventListener('abort', onAbort);
    try {
      res = await fetch(VALHALLA + '?json=' + encodeURIComponent(JSON.stringify(body)), { signal: ctl.signal });
      j = await res.json().catch(() => null);
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
  } catch (e) {
    if (signal?.aborted) throw e;
    if (e.name === 'AbortError') throw new Error('The routing server took too long to answer. Try again.');
    throw new Error('Could not reach the routing server. Check your connection and try again.');
  }
  if (res.status === 429) throw new Error('The routing server is busy. Wait a few seconds and try again.');
  if (!res.ok || !j?.trip) throw new Error(j?.error ? `No route found: ${j.error}` : `Routing failed (${res.status}).`);
  return j;
}

function parseTrip(trip) {
  const coords = [], mans = [];
  trip.legs.forEach((leg, li) => {
    const pts = decode(leg.shape);
    const off = coords.length ? coords.length - 1 : 0;
    if (coords.length) pts.shift();
    coords.push(...pts);
    const lastLeg = li === trip.legs.length - 1;
    for (const m of leg.maneuvers) {
      if (!lastLeg && m.type >= 4 && m.type <= 6) continue;
      if (li > 0 && m.type >= 1 && m.type <= 3) continue;
      mans.push({ text: m.instruction, idx: m.begin_shape_index + off, type: m.type, time: m.time });
    }
  });
  return { coords, mans, time: trip.summary.time };
}

/* ---------- curvature analysis ---------- */
function analyze(coords, mans) {
  const n = coords.length;
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + hav(coords[i - 1], coords[i]);
  const total = cum[n - 1] || 0;

  // resample at fixed spacing
  const samples = [];
  let j = 0;
  for (let d = 0; d <= total; d += STEP) {
    while (j < n - 2 && cum[j + 1] < d) j++;
    const seg = cum[j + 1] - cum[j];
    const t = seg > 0 ? (d - cum[j]) / seg : 0;
    samples.push([coords[j][0] + (coords[j + 1][0] - coords[j][0]) * t, coords[j][1] + (coords[j + 1][1] - coords[j][1]) * t]);
  }
  if (samples.length < 3) return null;
  const m = samples.length;

  // heading change per sample
  const turn = new Float32Array(m);
  for (let i = 1; i < m - 1; i++) {
    const t = angDiff(bearing(samples[i - 1], samples[i]), bearing(samples[i], samples[i + 1]));
    turn[i] = t < 2 ? 0 : Math.min(t, 90);
  }
  // junction turns aren't curves: blank them out, along with roundabouts
  const mask = (a, b) => { for (let i = Math.max(0, Math.floor(a / STEP)); i <= Math.min(m - 1, Math.ceil(b / STEP)); i++) turn[i] = 0; };
  for (let k = 0; k < mans.length; k++) {
    const mn = mans[k], d = cum[Math.min(mn.idx, n - 1)];
    mask(d - 40, d + 40);
    if (mn.type === 26 && mans[k + 1]) mask(d, cum[Math.min(mans[k + 1].idx, n - 1)] + 20);
  }

  // rolling curvature (deg/km) and class per sample
  const half = WINDOW >> 1, cls = new Uint8Array(m), curv = new Float32Array(m);
  let acc = 0;
  for (let i = 0; i < Math.min(m, half); i++) acc += turn[i];
  for (let i = 0; i < m; i++) {
    if (i + half < m) acc += turn[i + half];
    if (i - half - 1 >= 0) acc -= turn[i - half - 1];
    const span = (Math.min(m - 1, i + half) - Math.max(0, i - half) + 1) * STEP / 1000;
    curv[i] = acc / span;
    cls[i] = curv[i] < CLASS_LIMITS[0] ? 0 : curv[i] < CLASS_LIMITS[1] ? 1 : curv[i] < CLASS_LIMITS[2] ? 2 : 3;
  }

  // retracing: share of route that runs over road already ridden earlier
  const cell = 0.00035, cosl = Math.cos(rad(samples[0][0])) || 1, seen = new Map();
  let over = 0;
  for (let i = 0; i < m; i++) {
    const cx = Math.floor(samples[i][1] * cosl / cell), cy = Math.floor(samples[i][0] / cell);
    let hit = false;
    for (let dx = -1; dx <= 1 && !hit; dx++) for (let dy = -1; dy <= 1 && !hit; dy++) {
      const f = seen.get((cx + dx) + ':' + (cy + dy));
      if (f != null && f < i - 60) hit = true;
    }
    if (hit) over++;
    const key = cx + ':' + cy;
    if (!seen.has(key)) seen.set(key, i);
  }

  let sum = 0; const mix = [0, 0, 0, 0];
  for (let i = 0; i < m; i++) { sum += turn[i]; mix[cls[i]]++; }
  const km = total / 1000;
  const avg = km > 0 ? sum / km : 0;
  return {
    samples, cls, cum, total,
    avg, score: Math.round(100 * (1 - Math.exp(-avg / 110))),
    mix: mix.map((v) => v / m),
    twistyM: (mix[2] + mix[3]) * STEP,
    overlap: over / m,
  };
}

function makeCand(trip, locs, kind) {
  const t = parseTrip(trip);
  const a = analyze(t.coords, t.mans);
  if (!a) return null;
  return { ...t, ...a, locs, kind };
}

/* ---------- drawing ---------- */
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
function drawRoute() {
  routeLayer.clearLayers(); altLayer.clearLayers();
  const c = S.cands[S.sel];
  S.cands.forEach((o, i) => {
    if (i === S.sel) return;
    const line = L.polyline(o.coords, { color: css('--c0'), weight: 4, opacity: 0.55, dashArray: '6 8' }).addTo(altLayer);
    line.on('click', (e) => { L.DomEvent.stop(e); select(i); });
  });
  if (!c) return;
  const colors = [css('--c0'), css('--c1'), css('--c2'), css('--c3')];
  L.polyline(c.samples, { color: css('--casing'), weight: 10, opacity: 0.95, interactive: false }).addTo(routeLayer);
  let start = 0;
  for (let i = 1; i <= c.samples.length; i++) {
    if (i === c.samples.length || c.cls[i] !== c.cls[start]) {
      L.polyline(c.samples.slice(start, Math.min(i + 1, c.samples.length)), { color: colors[c.cls[start]], weight: 6, opacity: 1, interactive: false, lineCap: 'round' }).addTo(routeLayer);
      start = i;
    }
  }
  c.locs.filter((p) => p.poi).forEach((p) => L.marker([p.lat, p.lng], { icon: poiIcon('biker', true), interactive: false, zIndexOffset: 600 }).addTo(routeLayer));
  // the loop's own planning points aren't stops, so they aren't drawn
}

function fitRoute() {
  const c = S.cands[S.sel]; if (!c) return;
  const wide = innerWidth >= 900;
  map.fitBounds(L.latLngBounds(c.coords), { paddingTopLeft: [wide ? 410 : 20, 70], paddingBottomRight: [wide ? 30 : 20, wide ? 30 : Math.min(innerHeight * 0.62, 520)] });
}

/* ---------- arrows for maneuvers ---------- */
function arrowSvg(type) {
  const rot = { 9: 40, 10: 90, 11: 135, 16: -40, 15: -90, 14: -135, 12: 180, 13: -180, 18: 30, 19: -30, 20: 40, 21: -40, 23: 25, 24: -25, 36: 30, 37: -30 }[type] ?? 0;
  if (type >= 4 && type <= 6) return '<svg class="arrow" viewBox="0 0 24 24"><path d="M6 21V4h11l-2 4 2 4H6" fill="currentColor"/></svg>';
  if (type === 26 || type === 27) return '<svg class="arrow" viewBox="0 0 24 24"><circle cx="12" cy="13" r="5" fill="none" stroke="currentColor" stroke-width="2.4"/><path d="M12 8V2m-3 3 3-3 3 3" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  if (type === 28 || type === 29) return '<svg class="arrow" viewBox="0 0 24 24"><path d="M3 15h18l-3 5H6zM7 15V8h8l3 7M11 8V4" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>';
  if (Math.abs(rot) === 180) return '<svg class="arrow" viewBox="0 0 24 24"><path d="M8 21V9a4 4 0 0 1 8 0v4m-3-3 3 3 3-3" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  return `<svg class="arrow" viewBox="0 0 24 24"><g transform="rotate(${rot} 12 14)"><path d="M12 22V6m-5 5 5-5 5 5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></g></svg>`;
}

/* ---------- results UI ---------- */
function renderResults() {
  const c = S.cands[S.sel];
  $('resultBlock').hidden = !c;
  window.onRouteChanged?.(c || null);
  if (!c) return;
  const cands = $('cands'); cands.replaceChildren();
  const best = S.cands.reduce((b, o, i) => (o.rank > S.cands[b].rank ? i : b), 0);
  S.cands.forEach((o, i) => {
    cands.append(el('button', { class: 'cand', 'aria-pressed': String(i === S.sel), onclick: () => select(i) },
      i === best && S.cands.length > 1 ? el('span', { class: 'best', text: 'Best pick' }) : null,
      el('b', { class: 'num', text: fmtDist(o.total) }),
      o.label ? el('small', { class: 'via', text: 'via ' + o.label }) : null,
      el('small', { text: `${fmtTime(o.time)} · score ${o.score}` })));
  });
  $('cands').parentElement.querySelector('.label').hidden = S.cands.length < 2;
  cands.hidden = S.cands.length < 2;

  $('gVal').textContent = c.score;
  $('gArc').setAttribute('stroke-dasharray', `${c.score} 100`);
  $('gArc').style.stroke = css(['--c0', '--c1', '--c2', '--c3'][c.score < 30 ? 0 : c.score < 50 ? 1 : c.score < 70 ? 2 : 3]);
  $('gNeedle').setAttribute('transform', `rotate(${-90 + c.score * 1.8} 60 62)`);
  $('stDist').textContent = fmtDist(c.total);
  $('stTime').textContent = fmtTime(c.time);
  $('stTwisty').textContent = fmtDist(c.twistyM);
  $('stDeg').textContent = Math.round(c.avg) + '°';
  const mix = $('mix'); mix.replaceChildren();
  c.mix.forEach((v, k) => { if (v > 0) { const i = el('i', { class: 'c' + k, title: ['Straight', 'Flowing', 'Curvy', 'Twisty'][k] + ' ' + Math.round(v * 100) + '%' }); i.style.width = (v * 100) + '%'; mix.append(i); } });

  const ol = $('turns'); ol.replaceChildren();
  c.mans.forEach((mn, k) => {
    const next = c.mans[k + 1];
    const len = next ? c.cum[Math.min(next.idx, c.cum.length - 1)] - c.cum[Math.min(mn.idx, c.cum.length - 1)] : 0;
    const li = el('li', { onclick: () => map.flyTo(c.coords[Math.min(mn.idx, c.coords.length - 1)], 16, { duration: 0.6 }) });
    const ic = el('span'); ic.innerHTML = arrowSvg(mn.type);
    li.append(ic, el('span', { text: mn.text }), el('small', { class: 'num', text: len ? fmtDist(len, true) : '' }));
    ol.append(li);
  });
  $('turnCount').textContent = `· ${c.mans.length} steps`;
}

function select(i) {
  S.sel = i;
  drawRoute(); renderResults();
}
function clearRoute() {
  S.cands = []; S.sel = -1;
  routeLayer.clearLayers(); altLayer.clearLayers();
  renderResults();
}

/* ---------- planners ---------- */
function rankAndShow(fit = true) {
  S.cands.sort((a, b) => b.rank - a.rank);
  select(0);
  if (fit) {
    fitRoute();
    $('panel').classList.remove('collapsed');
    requestAnimationFrame(() => $('resultBlock').scrollIntoView({ block: 'start', behavior: 'smooth' }));
  }
}

function loopWaypoints(start, targetM, dirDeg, nPts, k) {
  const r = (targetM * k) / (2 * Math.PI);
  const theta = dirDeg == null ? Math.random() * 360 : dirDeg + (Math.random() - 0.5) * 50;
  const center = destPoint(start, theta, r);
  const back = (theta + 180) % 360;            // bearing from center back to start
  const cw = Math.random() < 0.5 ? 1 : -1;
  const pts = [];
  for (let i = 1; i <= nPts; i++) {
    const a = back + cw * (i * 360 / (nPts + 1)) + (Math.random() - 0.5) * 24;
    pts.push(destPoint(center, a, r * (0.85 + Math.random() * 0.3)));
  }
  return pts;
}

/* Out-and-back spurs: stretches where the route rides out and comes back the same way.
   Returns merged [from, to] sample-index ranges. The ride out from, and back to, the start is allowed. */
function findSpurs(samples, total) {
  const m = samples.length, cell = 0.00035, cosl = Math.cos(rad(samples[0][0])) || 1;
  const grid = new Map(), raw = [];
  const key = (p) => [Math.floor(p[1] * cosl / cell), Math.floor(p[0] / cell)];
  for (let i = 0; i < m; i++) {
    const [cx, cy] = key(samples[i]);
    let k = -1;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (const j of grid.get((cx + dx) + ':' + (cy + dy)) || []) {
        if (j < i - 12 && (k < 0 || j < k) && hav(samples[i], samples[j]) < 35) k = j;
      }
    }
    if (k >= 0) {
      const len = (i - k) * STEP, q = (i - k) >> 2;
      // out-and-back means the quarter points mirror each other; a genuine small loop doesn't
      if (len > 150 && len < 0.4 * total && hav(samples[k + q], samples[i - q]) < 60) raw.push([k, i]);
    }
    const kk = cx + ':' + cy; if (!grid.has(kk)) grid.set(kk, []); grid.get(kk).push(i);
  }
  raw.sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const r of raw) { const last = out[out.length - 1]; if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else out.push([...r]); }
  return out;
}
// Spurs that lead to a stop you chose (e.g. a café down a side road) are fine
function loopSpurs(c) {
  const prot = c.locs.filter((l) => l.poi).map((l) => nearestFine(c.samples, l.lat, l.lng).i);
  return findSpurs(c.samples, c.total).filter(([a, b]) => !prot.some((i) => i >= a - 5 && i <= b + 5));
}
function spurLength(c) { return (c.spurs || []).reduce((s, [a, b]) => s + (b - a) * STEP, 0); }

// Re-plan a loop through points on its own path, minus the spurs, each with a direction of travel.
async function cleanLoop(c, start, signal) {
  const keep = new Uint8Array(c.samples.length).fill(1);
  for (const [a, b] of c.spurs) for (let i = a + 1; i < b; i++) keep[i] = 0;
  const idx = []; for (let i = 0; i < keep.length; i++) if (keep[i]) idx.push(i);
  const n = Math.max(4, Math.min(10, Math.round(c.total / 9000)));
  const near = (i) => c.spurs.some(([a, b]) => Math.abs(i - a) < 10 || Math.abs(i - b) < 10);
  const stops = c.locs.filter((l) => l.poi).map((l) => ({ ...l, _i: nearestFine(c.samples, l.lat, l.lng).i }));
  const pts = [];
  for (let k = 1; k <= n; k++) {
    let t = Math.round((k / (n + 1)) * (idx.length - 1));
    while (t < idx.length - 4 && near(idx[t])) t++;
    const i = idx[t], i2 = idx[Math.min(idx.length - 1, t + 3)];
    if (i2 === i || stops.some((s) => Math.abs(s._i - i) * STEP < 1000)) continue;
    pts.push({ lat: c.samples[i][0], lng: c.samples[i][1], type: 'through', heading: bearing(c.samples[i], c.samples[i2]), _i: i });
  }
  const mid = [...pts, ...stops].sort((x, y) => x._i - y._i).map(({ _i, ...l }) => l);
  const locs = [{ ...start, type: 'break' }, ...mid, { ...start, type: 'break' }];
  const j = await valhalla(buildReq(locs), signal);
  return makeCand(j.trip, locs, 'loop');
}

/* ---------- coffee run: a loop out to a café and back ---------- */
function coffeeLocs(start, cafe, minClass) {
  const a = [start.lat, start.lng], b = [cafe.lat, cafe.lng];
  const brg = bearing(a, b), d = hav(a, b), mid = destPoint(start, brg, d / 2), cw = Math.random() < 0.5 ? 1 : -1;
  // out on one side of the start–café line, back on the other: roughly a circle with the café at the far side
  const A = destPoint(mid, brg - 90 * cw, d * 0.42), B = destPoint(mid, brg + 90 * cw, d * 0.42);
  return [{ ...start, type: 'break' }, { ...A, type: 'through', minClass }, { lat: cafe.lat, lng: cafe.lng, type: 'break', name: cafe.name, poi: true },
    { ...B, type: 'through', minClass }, { ...start, type: 'break' }];
}

async function planCoffee() {
  const start = S.loopStart;
  if (!start) { toast('Choose a start first: use your location or tap the map.'); return; }
  const ctl = begin();
  clearRoute();
  const target = S.distKm * 1000;
  let k = store.get('coffeeK', 0.7);                 // café distance × π ÷ loop length, learned as you go
  const r = (target * k) / Math.PI;                  // how far away the café should be
  const minClass = target < 25000 ? 'unclassified' : 'tertiary';
  try {
    status(`Looking for cafés about ${fmtDist(r)} away…`);
    const sq = (c, half) => { const dLat = half / 111000, dLng = half / (111000 * Math.cos(rad(c.lat))); return [c.lat - dLat, c.lng - dLng, c.lat + dLat, c.lng + dLng]; };
    // near enough: one square around the start; further out: a ring of overlapping squares
    const boxes = r < 25000 ? [sq(start, r * 1.8)] : Array.from({ length: 24 }, (_, i) => sq(destPoint(start, i * 15, r), Math.min(14000, r * 0.45)));
    let list = await fetchCafeList(boxes, S.coffeeKind === 'biker' ? ['biker', 'cycling'] : ['biker', 'cycling', 'cafe'], ctl.signal, status);
    const all = list;
    let lo = 0.65, hi = 1.4;
    const band = (c) => { const d = hav([start.lat, start.lng], [c.lat, c.lng]); return d > lo * r && d < hi * r; };
    list = all.filter(band);
    if (list.length < 2) { lo = 0.45; hi = 1.75; list = all.filter(band); }
    let note = '';
    if (S.coffeeKind === 'biker' && list.length < 2) {
      const more = (await fetchCafeList(boxes, ['cafe'], ctl.signal, status)).filter(band);
      if (more.length) { note = 'Few biker or cycle cafés out this way, so ordinary cafés are included.'; list = list.concat(more); }
    }
    const bonus = { biker: 3, cycling: 2, cafe: 0 };
    for (const c of list) {
      const d = hav([start.lat, start.lng], [c.lat, c.lng]);
      c.brg = bearing([start.lat, start.lng], [c.lat, c.lng]);
      c.sc = (bonus[c.kind] || 0) - 4 * Math.abs(d / r - 1) - (S.dir != null ? angDiff(c.brg, S.dir) / 45 : 0) + (c.hours ? 0.3 : 0);
    }
    list.sort((x, y) => y.sc - x.sc);
    const picks = [];
    for (const c of list) {
      if (picks.length >= 3) break;
      if (picks.some((p) => angDiff(p.brg, c.brg) < 40 || p.name === c.name)) continue;
      picks.push(c);
    }
    if (!picks.length) { status(`No cafés found about ${fmtDist(r)} away. Try a different distance, or choose “Any café”.`); return; }

    let ok = 0;
    for (const [n, cafe] of picks.entries()) {
      if (ctl.signal.aborted) break;
      status(`Planning loop ${n + 1} of ${picks.length}: via ${cafe.name}…`);
      let j, locs = coffeeLocs(start, cafe, minClass);
      try { j = await valhalla(buildReq(locs), ctl.signal); }
      catch (e) {
        if (e.name === 'AbortError') throw e;
        locs = coffeeLocs(start, cafe, 'residential');
        try { j = await valhalla(buildReq(locs), ctl.signal); } catch (e2) { if (e2.name === 'AbortError') throw e2; continue; }
      }
      let c = makeCand(j.trip, locs, 'loop');
      if (!c) continue;
      c.spurs = loopSpurs(c);
      if (c.spurs.length) {
        try { const c2 = await cleanLoop(c, start, ctl.signal); if (c2) { c2.spurs = loopSpurs(c2); if (spurLength(c2) < spurLength(c) && c2.total > 0.6 * target) c = c2; } }
        catch (e) { if (e.name === 'AbortError') throw e; }
      }
      const ratio = c.total / target;
      k = Math.min(1.1, Math.max(0.35, k / Math.sqrt(ratio)));
      c.label = cafe.name; c.cafeKind = cafe.kind;
      c.rank = c.score * (1 - 0.9 * c.overlap) - 70 * Math.abs(ratio - 1) - 300 * (spurLength(c) / c.total) + 8 * (bonus[cafe.kind] || 0);
      S.cands.push(c); ok++;
      rankAndShow(ok === 1);
    }
    store.set('coffeeK', k);
    // drop loops that still ride out and back, as long as a clean one exists
    const isClean = (c) => spurLength(c) / c.total < 0.04;
    if (S.cands.some(isClean) && S.cands.some((c) => !isClean(c))) { S.cands = S.cands.filter(isClean); rankAndShow(false); }
    status(ok ? note : 'Could not plan a loop to those cafés. Try a different distance.');
    if (ok) { fitRoute(); setHash(); }
  } catch (e) { if (e.name !== 'AbortError') status(e.message); }
  finally { end(ctl); }
}

async function planLoop(count = 4, append = false) {
  const start = S.loopStart;
  if (!start) { toast('Choose a start first: use your location or tap the map.'); return; }
  const ctl = begin();
  const target = S.distKm * 1000;
  const lvl = CURVY[S.curvy];
  let k = store.get('loopK', 0.72);           // straight-line loop length ÷ road length, learned as you go
  if (!append) clearRoute();
  let ok = 0, fail = 0;
  const spurry = [];                       // loops that still ride out and back; shown only if nothing better turns up
  const clean = (c) => spurLength(c) / c.total < 0.04;
  try {
    for (let n = 0, tries = 0; ok < count && tries < count * 2 + 1 && !ctl.signal.aborted; tries++) {
      n = ok;
      status(`Scouting loop ${n + 1} of ${count}…`);
      const wps = loopWaypoints(start, target, S.dir, lvl.loopPts, k);
      const mk = (type) => [{ ...start, type: 'break' }, ...wps.map((p) => ({ ...p, type })), { ...start, type: 'break' }];
      // stops are "through" points: the route may not turn round at them
      const minClass = target < 25000 ? 'unclassified' : 'tertiary';
      let j, locs = mk('through').map((l) => (l.type === 'through' ? { ...l, minClass } : l));
      try { j = await valhalla(buildReq(locs), ctl.signal); }
      catch (e) {
        if (e.name === 'AbortError') throw e;
        locs = locs.map((l) => (l.type === 'through' ? { ...l, minClass: 'residential' } : l));
        try { j = await valhalla(buildReq(locs), ctl.signal); } catch (e2) { if (e2.name === 'AbortError') throw e2; fail++; status(e2.message); continue; }
      }
      let c = makeCand(j.trip, locs, 'loop');
      if (!c) { fail++; continue; }
      c.spurs = loopSpurs(c);
      if (c.spurs.length) {
        status(`Smoothing loop ${n + 1}…`);
        try {
          const c2 = await cleanLoop(c, start, ctl.signal);
          if (c2) { c2.spurs = loopSpurs(c2); if (spurLength(c2) < spurLength(c) && c2.total > 0.6 * target) c = c2; }
        } catch (e) { if (e.name === 'AbortError') throw e; }
      }
      const ratio = c.total / target;
      k = Math.min(1.2, Math.max(0.35, k / Math.sqrt(ratio)));   // nudge toward the right size
      c.rank = c.score * (1 - 0.9 * c.overlap) - 70 * Math.abs(ratio - 1) - 300 * (spurLength(c) / c.total);
      if (!clean(c)) { spurry.push(c); continue; }
      S.cands.push(c); ok++;
      rankAndShow(ok === 1 && !append);
      if (ok === 1) fitRoute();
    }
    store.set('loopK', k);
    if (ok < 2 && spurry.length) {
      spurry.sort((x, y) => y.rank - x.rank);
      for (const c of spurry.slice(0, 2 - ok)) { S.cands.push(c); ok++; }
      rankAndShow(!append);
    }
    if (!ok) status(fail ? 'No loop found here. Try a different length, direction, or start point.' : '');
    else { status(''); fitRoute(); }
    if (ok) setHash();
  } catch (e) { if (e.name !== 'AbortError') status(e.message); }
  finally { end(ctl); }
}

async function planAB() {
  if (S.stops.length < 2) { toast('Add a start and a destination by tapping the map.'); return; }
  const ctl = begin();
  clearRoute();
  const locs = S.stops.map((p) => ({ lat: p.lat, lng: p.lng, type: 'break' }));
  try {
    status('Finding routes…');
    const j = await valhalla(buildReq(locs, locs.length === 2 ? { alternates: 2 } : {}), ctl.signal);
    const trips = [j.trip, ...(j.alternates || []).map((a) => a.trip)];
    for (const t of trips) { const c = makeCand(t, locs, 'ab'); if (c) S.cands.push(c); }
    // For twisty mode on a simple A→B, also scout detours to either side
    if (S.curvy !== 'fast' && locs.length === 2) {
      const a = S.stops[0], b = S.stops[1], d = hav([a.lat, a.lng], [b.lat, b.lng]);
      const mid = destPoint(a, bearing([a.lat, a.lng], [b.lat, b.lng]), d / 2), brg = bearing([a.lat, a.lng], [b.lat, b.lng]);
      const sides = S.curvy === 'twisty' ? [90, -90] : [90];
      for (const s of sides) {
        if (ctl.signal.aborted) break;
        status('Scouting a twistier detour…');
        const via = destPoint(mid, brg + s * (Math.random() < 0.5 ? 1 : -1), d * 0.18);
        const l2 = [locs[0], { ...via, type: 'through' }, locs[1]];
        try { const j2 = await valhalla(buildReq(l2), ctl.signal); const c = makeCand(j2.trip, l2, 'ab'); if (c) S.cands.push(c); }
        catch (e) { if (e.name === 'AbortError') throw e; }
      }
    }
    const minLen = Math.min(...S.cands.map((c) => c.total));
    for (const c of S.cands) {
      const ratio = c.total / minLen;
      c.rank = S.curvy === 'fast' ? -c.time : c.score * (1 - 0.9 * c.overlap) - 60 * Math.max(0, ratio - 1.35);
    }
    status('');
    rankAndShow();
    setHash();
  } catch (e) { if (e.name !== 'AbortError') status(e.message); }
  finally { end(ctl); }
}

async function routeFixed(locs, kind) {
  const ctl = begin();
  clearRoute();
  try {
    status('Loading shared route…');
    const j = await valhalla(buildReq(locs), ctl.signal);
    const c = makeCand(j.trip, locs, kind);
    if (c) { c.rank = 0; S.cands.push(c); rankAndShow(); }
    status('');
  } catch (e) { if (e.name !== 'AbortError') status(e.message); }
  finally { end(ctl); }
}

function begin() {
  if (S.busy) S.busy.abort();
  const ctl = new AbortController();
  S.busy = ctl;
  $('go').disabled = true;
  return ctl;
}
function end(ctl) {
  if (S.busy === ctl) { S.busy = null; $('go').disabled = false; updateGo(); }
}

function plan() { return S.tab === 'ab' ? planAB() : planLoop(); }

/* ---------- share / gpx / save ---------- */
function setHash() {
  const c = S.cands[S.sel]; if (!c) return;
  const locs = c.locs.map((l) => `${l.lat.toFixed(5)},${l.lng.toFixed(5)}${l.type === 'through' ? 't' + (l.heading != null ? Math.round(l.heading) : '') : ''}`).join(';');
  history.replaceState(null, '', `#${c.kind}=${locs}&c=${S.curvy}`);
}
function readHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  const kind = h.has('loop') ? 'loop' : h.has('ab') ? 'ab' : null;
  if (!kind) return false;
  if (CURVY[h.get('c')]) S.curvy = h.get('c');
  const locs = h.get(kind).split(';').map((s) => {
    const m = s.match(/^(-?[\d.]+),(-?[\d.]+)(t(\d+)?)?$/); if (!m) return null;
    const l = { lat: +m[1], lng: +m[2], type: m[3] ? 'through' : 'break' };
    if (m[4]) l.heading = +m[4];
    return l;
  }).filter((l) => l && isFinite(l.lat) && isFinite(l.lng));
  if (locs.length < 2) return false;
  if (kind === 'loop') { switchTab('loop'); setLoopStart(locs[0]); }
  else { switchTab('ab'); S.stops = locs.map((l) => ({ lat: l.lat, lng: l.lng, label: fmtLatLng(l) })); S.stops.forEach((s) => reverse(s).then(renderStops)); renderStops(); drawMarkers(); }
  routeFixed(locs, kind);
  return true;
}

function routeName(c) {
  const d = new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const base = c.kind === 'loop' ? (S.loopStart?.label?.split(',')[0] || 'Loop') + (c.label ? ` → ${c.label} loop` : ' loop') : `${S.stops[0]?.label?.split(',')[0] || 'A'} → ${S.stops.at(-1)?.label?.split(',')[0] || 'B'}`;
  return `${base} · ${fmtDist(c.total)} · ${d}`;
}

function downloadGpx() {
  const c = S.cands[S.sel]; if (!c) return;
  const esc = (s) => String(s).replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[ch]));
  const name = routeName(c);
  const wpts = c.locs.filter((l) => l.type !== 'through').map((l, i) => `  <wpt lat="${l.lat.toFixed(6)}" lon="${l.lng.toFixed(6)}"><name>${esc(l.name || (i === 0 ? 'Start' : 'Stop ' + i))}</name></wpt>`).join('\n');
  const trk = c.coords.map(([la, lo]) => `      <trkpt lat="${la.toFixed(6)}" lon="${lo.toFixed(6)}"/>`).join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Twisty" xmlns="http://www.topografix.com/GPX/1/1">\n  <metadata><name>${esc(name)}</name><time>${new Date().toISOString()}</time></metadata>\n${wpts}\n  <trk><name>${esc(name)}</name><trkseg>\n${trk}\n  </trkseg></trk>\n</gpx>\n`;
  const blob = new Blob([xml], { type: 'application/gpx+xml' });
  const a = el('a', { href: URL.createObjectURL(blob), download: name.replace(/[^\w\- ]+/g, '').replace(/\s+/g, '-').slice(0, 60) + '.gpx' });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast('GPX downloaded. Import it into your sat-nav or riding app.');
}

async function share() {
  setHash();
  const url = location.href;
  const c = S.cands[S.sel];
  if (navigator.share) { try { await navigator.share({ title: 'Twisty route', text: c ? routeName(c) : 'Motorcycle route', url }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  try { await navigator.clipboard.writeText(url); toast('Link copied. Anyone who opens it gets the same route.'); }
  catch { toast('Copy this link from the address bar to share the route.'); }
}

function savedList() { return store.get('saved', []); }
function saveRoute() {
  const c = S.cands[S.sel]; if (!c) return;
  const name = (window.prompt('Name this route', routeName(c)) ?? '').trim();
  if (!name) return;
  const list = savedList();
  list.unshift({ id: Date.now().toString(36), name, kind: c.kind, created: Date.now(), curvy: S.curvy, locs: c.locs, enc: encode(c.coords), mans: c.mans, time: c.time, start: c.kind === 'loop' ? S.loopStart : null, stops: c.kind === 'ab' ? S.stops : null });
  if (!store.set('saved', list)) { toast('Could not save: browser storage is full or blocked.'); return; }
  renderSaved();
  toast('Saved. Find it under the Saved tab.');
}
function renderSaved() {
  const list = savedList();
  $('savedCount').textContent = list.length ? `(${list.length})` : '';
  const ul = $('savedList'); ul.replaceChildren();
  if (!list.length) { ul.append(el('li', { class: 'empty', text: 'Routes you save appear here, stored on this device.' })); return; }
  for (const r of list) {
    ul.append(el('li', {},
      el('div', { class: 'nm' }, el('b', { text: r.name }), el('small', { text: `${r.kind === 'loop' ? 'Round trip' : 'A → B'} · ${CURVY[r.curvy]?.label || ''} · ${new Date(r.created).toLocaleDateString()}` })),
      el('button', { text: 'Open', onclick: () => openSaved(r) }),
      el('button', { text: 'Delete', 'aria-label': 'Delete ' + r.name, onclick: (ev) => {
        const b = ev.currentTarget;
        if (b.dataset.arm) { store.set('saved', savedList().filter((x) => x.id !== r.id)); renderSaved(); }
        else { b.dataset.arm = '1'; b.textContent = 'Sure?'; setTimeout(() => { if (b.isConnected) { delete b.dataset.arm; b.textContent = 'Delete'; } }, 3000); }
      } })));
  }
}
function openSaved(r) {
  const coords = decode(r.enc);
  const a = analyze(coords, r.mans);
  if (!a) return;
  if (CURVY[r.curvy]) { S.curvy = r.curvy; syncControls(); }
  if (r.kind === 'loop' && r.start) { S.loopStart = r.start; $('loopStart').textContent = r.start.label; }
  if (r.kind === 'ab' && r.stops) { S.stops = r.stops; renderStops(); }
  switchTab(r.kind === 'loop' ? 'loop' : 'ab');
  S.cands = [{ coords, mans: r.mans, time: r.time, ...a, locs: r.locs, kind: r.kind, rank: 0 }];
  rankAndShow();
  setHash();
}

/* ---------- ride mode ---------- */
let watchId = null, wakeLock = null;
async function startRide() {
  const c = S.cands[S.sel]; if (!c) return;
  if (!navigator.geolocation) { toast('Ride mode needs your location, and this browser cannot share it.'); return; }
  S.ride = { c, i: 0, follow: true };
  document.body.classList.add('riding');
  $('ride').hidden = false;
  $('rideInstr').textContent = 'Waiting for GPS…';
  map.closePopup();
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { wakeLock = null; }
  watchId = navigator.geolocation.watchPosition(onRidePos, (e) => {
    $('rideInstr').textContent = e.code === 1 ? 'Location is blocked. Allow it to use ride mode.' : 'Searching for GPS signal…';
  }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
  if (S.me) map.setView([S.me.lat, S.me.lng], 16);
}
function stopRide() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null; S.ride = null;
  try { wakeLock?.release(); } catch { /* ignore */ }
  wakeLock = null;
  document.body.classList.remove('riding');
  $('ride').hidden = true;
  fitRoute();
}
document.addEventListener('visibilitychange', async () => {
  if (S.ride && document.visibilityState === 'visible' && !wakeLock) { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* ignore */ } }
});
function onRidePos(p) {
  const r = S.ride; if (!r) return;
  const pos = [p.coords.latitude, p.coords.longitude];
  setMe(pos[0], pos[1], p.coords.heading);
  const s = r.c.samples;
  // look near the last match first, fall back to the whole route
  let best = -1, bd = Infinity;
  const scan = (a, b) => { for (let i = Math.max(0, a); i < Math.min(s.length, b); i++) { const d = hav(pos, s[i]); if (d < bd) { bd = d; best = i; } } };
  scan(r.i - 20, r.i + 400);
  if (bd > 150) scan(0, s.length);
  const off = bd > 70;
  $('ride').querySelector('.ride-top').classList.toggle('off', off);
  if (!off) r.i = best;
  const along = r.i * STEP;
  const left = Math.max(0, r.c.total - along);
  $('rideLeft').textContent = fmtDist(left);
  const eta = new Date(Date.now() + r.c.time * (left / r.c.total) * 1000);
  $('rideEta').textContent = eta.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (off) {
    $('rideArrow').innerHTML = '';
    $('rideDist').textContent = fmtDist(bd, true);
    $('rideInstr').textContent = 'Off route. Head back to the coloured line.';
  } else {
    const next = r.c.mans.find((mn) => r.c.cum[Math.min(mn.idx, r.c.cum.length - 1)] > along + 8);
    if (next) {
      const d = r.c.cum[Math.min(next.idx, r.c.cum.length - 1)] - along;
      $('rideArrow').innerHTML = arrowSvg(next.type);
      $('rideDist').textContent = fmtDist(d, true);
      $('rideInstr').textContent = next.text;
    } else {
      $('rideArrow').innerHTML = arrowSvg(4);
      $('rideDist').textContent = '';
      $('rideInstr').textContent = 'You have arrived. Nice ride.';
    }
  }
  if (r.follow) map.setView(pos, Math.max(map.getZoom(), 15), { animate: true });
}
map.on('dragstart', () => { if (S.ride) { S.ride.follow = false; $('rideCenter').hidden = false; } });
$('rideCenter').onclick = () => { if (S.ride) { S.ride.follow = true; $('rideCenter').hidden = true; if (S.me) map.setView([S.me.lat, S.me.lng], 16); } };
$('rideExit').onclick = stopRide;

/* ---------- search ---------- */
let searchT, searchCtl;
$('q').addEventListener('input', () => {
  clearTimeout(searchT);
  const q = $('q').value.trim();
  if (q.length < 3) { $('results').hidden = true; return; }
  searchT = setTimeout(async () => {
    searchCtl?.abort(); searchCtl = new AbortController();
    const c = map.getCenter();
    try {
      const r = await fetch(`${PHOTON}?q=${encodeURIComponent(q)}&limit=6&lat=${c.lat.toFixed(3)}&lon=${c.lng.toFixed(3)}`, { signal: searchCtl.signal });
      const j = await r.json();
      const ul = $('results'); ul.replaceChildren();
      for (const f of j.features || []) {
        const pr = f.properties, [lon, lat] = f.geometry.coordinates;
        const title = pr.name || [pr.street, pr.housenumber].filter(Boolean).join(' ') || pr.city;
        const sub = [pr.city !== title ? pr.city : null, pr.state, pr.country].filter(Boolean).join(', ');
        ul.append(el('li', {}, el('button', { onclick: () => pickPlace({ lat, lng: lon }, title) }, title || sub, el('small', { text: sub }))));
      }
      if (!ul.children.length) ul.append(el('li', {}, el('button', { disabled: '' }, 'No places found')));
      ul.hidden = false;
    } catch (e) { if (e.name !== 'AbortError') toast('Search is unavailable right now.'); }
  }, 350);
});
$('q').addEventListener('keydown', (e) => { if (e.key === 'Escape') { $('results').hidden = true; $('q').blur(); } });
document.addEventListener('click', (e) => { if (!e.target.closest('.search')) $('results').hidden = true; });
function pickPlace(p, label) {
  $('results').hidden = true; $('q').value = label || '';
  map.flyTo([p.lat, p.lng], 12, { duration: 0.8 });
  const box = el('div', { class: 'popup-actions' }, el('b', { text: label || '' }));
  box.append(el('button', { text: 'Start a loop here', onclick: () => { map.closePopup(); switchTab('loop'); setLoopStart(p, label); } }));
  box.append(el('button', { class: 'alt', text: S.tab === 'ab' && S.stops.length ? 'Ride to here' : 'Plan A → B from here', onclick: () => { map.closePopup(); if (!(S.tab === 'ab' && S.stops.length)) S.stops = []; switchTab('ab'); addStop(p, label); } }));
  setTimeout(() => L.popup({ closeButton: false }).setLatLng([p.lat, p.lng]).setContent(box).openOn(map), 850);
}

/* ---------- controls ---------- */
function switchTab(t) {
  if (S.tab === t) return;
  const prevKind = S.tab;
  S.tab = t;
  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === t)));
  $('pane-loop').hidden = t !== 'loop'; $('pane-ab').hidden = t !== 'ab'; $('pane-saved').hidden = t !== 'saved';
  $('options').hidden = t === 'saved';
  const c = S.cands[S.sel];
  if (t !== 'saved' && c && c.kind !== t) clearRoute();
  if (t === 'ab') renderStops();
  if (t === 'saved') renderSaved();
  updateGo(); drawMarkers();
  void prevKind;
}
function updateGo() {
  const b = $('go');
  if (S.busy) { b.textContent = 'Scouting…'; return; }
  if (S.tab === 'ab') { b.textContent = 'Plan route'; return; }
  if (S.loopMode === 'coffee') { b.textContent = S.cands.length ? 'Try other cafés' : 'Find coffee loops'; return; }
  b.textContent = S.cands.length && S.cands[0].kind === 'loop' ? 'Find more loops' : 'Find twisty loops';
}
function syncLoopMode() {
  document.querySelectorAll('#loopMode button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.m === S.loopMode)));
  document.querySelectorAll('#coffeeKind button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.k === S.coffeeKind)));
  $('coffeeOpts').hidden = S.loopMode !== 'coffee';
  $('loopHint').textContent = S.loopMode === 'coffee'
    ? 'Twisty finds 2–3 cafés at the right distance and plans a circular loop through each one.'
    : 'A circular ride that comes back to where you started.';
  updateGo();
}
$('loopMode').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (S.loopMode !== b.dataset.m) { S.loopMode = b.dataset.m; store.set('loopMode', S.loopMode); clearRoute(); }
  syncLoopMode();
});
$('coffeeKind').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  S.coffeeKind = b.dataset.k; store.set('coffeeKind', S.coffeeKind); syncLoopMode();
});
function syncControls() {
  document.querySelectorAll('#curvySeg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.c === S.curvy)));
  $('dist').value = kmToSlider(S.distKm);
  $('distOut').textContent = S.units === 'mi' ? Math.round(S.distKm / KM_PER_MI) + ' mi' : Math.round(S.distKm) + ' km';
  const tk = document.querySelectorAll('.ticks span');
  [0, 33, 67, 100].forEach((v, i) => { const km = sliderToKm(v); if (tk[i]) tk[i].textContent = S.units === 'mi' ? Math.round(km / KM_PER_MI) + ' mi' : Math.round(km) + ' km'; });
  $('unitBtn').textContent = 'Units: ' + (S.units === 'mi' ? 'miles' : 'km');
  $('avTolls').checked = S.avoid.tolls; $('avFerries').checked = S.avoid.ferries; $('avUnpaved').checked = S.avoid.unpaved;
}

document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
$('dirChips').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  S.dir = b.dataset.dir === '' ? null : Number(b.dataset.dir);
  $('dirChips').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
});
$('curvySeg').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  S.curvy = b.dataset.c; store.set('curvy', S.curvy); syncControls();
});
$('dist').addEventListener('input', () => { S.distKm = sliderToKm(Number($('dist').value)); store.set('distKm', S.distKm); syncControls(); });
for (const [id, key] of [['avTolls', 'tolls'], ['avFerries', 'ferries'], ['avUnpaved', 'unpaved']]) {
  $(id).addEventListener('change', () => { S.avoid[key] = $(id).checked; store.set('avoid', S.avoid); });
}
$('go').addEventListener('click', () => {
  if (S.tab === 'loop' && S.loopMode === 'coffee') planCoffee();
  else if (S.tab === 'loop' && S.cands.length && S.cands[0].kind === 'loop') planLoop(3, true); else plan();
});
$('loopUseMe').addEventListener('click', async () => { const p = S.me || await locate(); if (p) setLoopStart(p, 'My location'); });
$('btnLocate').addEventListener('click', async () => {
  const p = await locate(true);
  if (p && S.tab === 'loop' && !S.loopStart) setLoopStart(p, 'My location');
});
$('btnLayers').addEventListener('click', () => { setTiles(tileIdx + 1); toast('Map style: ' + TILES[tileIdx].name, 1500); });
$('unitBtn').addEventListener('click', () => { S.units = S.units === 'km' ? 'mi' : 'km'; store.set('units', S.units); syncControls(); renderResults(); });
$('handle').addEventListener('click', () => $('panel').classList.toggle('collapsed'));
$('btnRide').addEventListener('click', startRide);
$('btnSave').addEventListener('click', saveRoute);
$('btnGpx').addEventListener('click', downloadGpx);
$('btnShare').addEventListener('click', share);
$('btnClear').addEventListener('click', () => { clearRoute(); history.replaceState(null, '', location.pathname); updateGo(); });
L.DomEvent.disableClickPropagation($('panel'));
L.DomEvent.disableScrollPropagation($('panel'));

/* ---------- boot ---------- */
syncControls();
syncLoopMode();
renderStops();
renderSaved();
updateGo();
if (!readHash()) {
  locate(true).then((p) => {
    if (p && !S.loopStart) setLoopStart(p, 'My location');
    else if (!p && !S.loopStart) $('loopStart').textContent = 'Tap the map to choose a start';
    renderStops();
  });
}
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
