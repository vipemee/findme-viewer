// Bundled by scripts/bench-trace.cjs and run inside a hidden Electron window (real Leaflet, real DOM/SVG).
// Synthetic data only: a fictitious 30-day commute around (10.0, 10.0). No real position anywhere.
import { sortByTime, numberPoints, drawnPoints, findGaps, simplifyIndices } from '../src/trace-display.mjs';
import { addHopTrace, hopArc } from '../src/trace-render.mjs';

const L = window.L;
const STYLE = { arc: '#2e8b57', stroke: '#1d6b42', pad: '#5fae7a' };

/** The drawing code as it was before this change (src/main.js at 3c306a8), for the "before" timing. */
function legacyAddHopTrace(layer, pts) {
  const n = pts.length, BUCKETS = 6, samples = n > 3000 ? 4 : 10;
  const buckets = new Map();
  for (let i = 1; i < n; i++) {
    const age = Math.min(BUCKETS - 1, Math.floor(((i - 1) / Math.max(1, n - 1)) * BUCKETS));
    const key = '|' + age;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(hopArc([pts[i - 1].lat, pts[i - 1].lon], [pts[i].lat, pts[i].lon], samples));
  }
  buckets.forEach((lines, key) => {
    const b = +key.split('|')[1];
    L.polyline(lines, { color: STYLE.arc, weight: 3, dashArray: '2 7', lineCap: 'round', opacity: 0.3 + 0.7 * (b / (BUCKETS - 1)), interactive: false }).addTo(layer);
  });
  const radius = n > 5000 ? 3 : 5;
  pts.forEach((p, i) => {
    const fade = n > 1 ? i / (n - 1) : 1;
    L.circleMarker([p.lat, p.lon], { radius, color: STYLE.stroke, weight: 1, fillColor: STYLE.pad, fillOpacity: 0.35 + 0.65 * fade, opacity: 0.4 + 0.6 * fade })
      .bindTooltip('x ' + p.ts, { direction: 'top', offset: [0, -6] }).addTo(layer);
  });
}

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

function synthetic(days = 30, perDay = 900) {
  const r = rng(42);
  const feats = [];
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  const home = [10.0, 10.0], work = [10.06, 10.09];
  const push = (t, lat, lon, props = {}) => feats.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] }, properties: { timestamp: new Date(t).toISOString(), accuracy_m: 6 + r() * 10, provider: 'gps', ...props } });
  for (let d = 0; d < days; d++) {
    const day = t0 + d * 86400000;
    const trip = (startMs, a, b, pts) => { for (let i = 0; i < pts; i++) { const u = i / pts; const w = Math.sin(u * 9) * 0.004; push(startMs + i * 5000, a[0] + (b[0] - a[0]) * u + w, a[1] + (b[1] - a[1]) * u - w * 0.5, { movement: 'vehicle' }); } };
    const stay = (from, to, c, pts) => { for (let i = 0; i < pts; i++) push(from + (to - from) * i / pts, c[0] + (r() - 0.5) * 1e-4, c[1] + (r() - 0.5) * 1e-4, { movement: 'stopped' }); };
    stay(day, day + 8 * 3600000, home, 120);
    trip(day + 8 * 3600000, home, work, 180);
    stay(day + 8.25 * 3600000, day + 17 * 3600000, work, 300);
    trip(day + 17 * 3600000, work, home, 120);
    stay(day + 17.25 * 3600000, day + 24 * 3600000, home, 120);
  }
  // field problems: a train ride without data (a 20 min hole), some non-GPS 50 m fixes, some out-of-order points
  for (let k = 0; k < 40; k++) { const i = 500 + k * 650; const f = feats[i]; if (!f) break; push(Date.parse(f.properties.timestamp) + 1000, f.geometry.coordinates[1] + 0.0004, f.geometry.coordinates[0], { provider: 'network', accuracy_m: 50 }); }
  feats.splice(Math.floor(feats.length * 0.3), 240);
  for (let k = 0; k < 53; k++) { const i = 300 + k * 480; if (i + 1 >= feats.length) break; const tmp = feats[i]; feats[i] = feats[i + 1]; feats[i + 1] = tmp; }
  return feats;
}

function toPts(feats) {
  const pts = sortByTime(feats.map((f) => {
    const raw = f.properties.timestamp;
    return { f, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1], ts: raw, dts: raw, t: Date.parse(raw) || 0 };
  }));
  return numberPoints(pts);
}

const now = () => performance.now();
const settle = () => { document.getElementById('map').getBoundingClientRect(); document.body.offsetHeight; };
function timed(label, fn, out) { const a = now(); const v = fn(); settle(); out[label] = Math.round((now() - a) * 10) / 10; return v; }

window.runBench = async function (sizeLabel, days) {
  const out = { size: sizeLabel };
  const feats = synthetic(days);
  out.points = feats.length;
  const pts = timed('parse+sort+number ms', () => toPts(feats), out);
  const drawn = timed('classify+gaps ms', () => { const d = drawnPoints(pts, false); out.gaps = findGaps(d).length; out.drawn = d.length; return d; }, out);
  timed('simplify 10 m ms (once)', () => simplifyIndices(drawn, 10).length, out);
  const mapDiv = document.getElementById('map');
  const center = [10.03, 10.045];

  // BEFORE: every point and every hop, once
  let map = L.map(mapDiv, { zoomAnimation: false, fadeAnimation: false }).setView(center, 11);
  let layer = L.layerGroup();
  timed('BEFORE build all ms', () => legacyAddHopTrace(layer, pts), out);
  timed('BEFORE add to map ms', () => layer.addTo(map), out);
  out['BEFORE DOM nodes'] = mapDiv.querySelectorAll('*').length;
  timed('BEFORE pan ms', () => map.panBy([300, 200], { animate: false }), out);
  timed('BEFORE zoom 16 ms', () => map.setView(center, 16, { animate: false }), out);
  map.remove();

  // AFTER
  map = L.map(mapDiv, { zoomAnimation: false, fadeAnimation: false }).setView(center, 11);
  layer = L.layerGroup();
  let h;
  timed('AFTER build ms', () => { h = addHopTrace(L, map, layer, drawn, { style: STYLE, label: (p) => '#' + p.num, motionColors: null }); }, out);
  timed('AFTER add to map zoom 11 ms', () => { layer.addTo(map); }, out);
  await new Promise((r) => setTimeout(r, 200)); // the debounced render
  settle();
  out['AFTER zoom 11 stats'] = h.stats();
  out['AFTER DOM nodes z11'] = mapDiv.querySelectorAll('*').length;
  out['AFTER re-render z11 ms'] = (() => { const a = now(); h.update(); settle(); return Math.round((now() - a) * 10) / 10; })();
  timed('AFTER zoom 16 (move + render) ms', () => { map.setView(center, 16, { animate: false }); h.update(); }, out);
  out['AFTER zoom 16 stats'] = h.stats();
  out['AFTER DOM nodes z16'] = mapDiv.querySelectorAll('*').length;
  timed('AFTER zoom 8 ms', () => { map.setView(center, 8, { animate: false }); h.update(); }, out);
  out['AFTER zoom 8 stats'] = h.stats();
  map.remove();
  return out;
};
