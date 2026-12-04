/**
 * FindMe Viewer — UI logic.
 * Scans the local server API, decrypts (if unlocked) the MLS blobs
 * in pos/ and hist/, and displays the trace + current position on an OSM map.
 */
import { unsealKeystore, traceSets } from './decrypt.js';

const $ = (id) => document.getElementById(id);
const map = L.map('map').setView([48.8566, 2.3522], 5);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
}).addTo(map);

// ← → step through the trace points (see the keydown handler below), so Leaflet's
// own keyboard panning must not fight it: it would animate the map away from the point.
map.keyboard.disable();

// When the user pans/zooms the map they take over: no more auto-recentering.
map.on('dragstart zoomstart', () => { followPosition = false; updateFollowBtn(); });
function updateFollowBtn() {
  const b = $('followBtn');
  if (b) b.classList.toggle('on', followPosition);
}

let traceLayer = null;   // polyline + marqueurs
let sealedSets = null;   // {filtered, raw} decrypted from keystore.sealed
let passphrase = null;   // entered passphrase (kept in memory only)
let sealedMtime = null;  // mtime of the already-decrypted keystore.sealed
let followPosition = true; // auto-recenter on the latest position (disabled if the user moves the map)
let scanData = null;
let activeStore = null;  // path of the selected folder (solo/… or <groupId>/…)

/* ---------- scan ---------- */

async function refreshScan() {
  const r = await fetch('/api/scan');
  scanData = await r.json();
  $('rootPath').textContent = scanData.root;
  renderTree(scanData.tree);
  // Automatically re-decrypts the sealed trace if keystore.sealed changed
  // (the Android app re-seals it at each published position).
  // Only in murena live mode — in import mode the displayed trace must stay
  // the imported one, not be replaced by the live refresh.
  if (passphrase && appMode === 'murena') {
    const sealed = findFile(scanData.tree, 'keystore.sealed');
    if (sealed && sealed.mtime !== sealedMtime) {
      try {
        sealedSets = traceSets(await unsealKeystore(await fetchFile(sealed.path), passphrase));
        sealedMtime = sealed.mtime;
        drawTraceSets(sealedSets);
        setStatus(`Unlocked ✔ — trace ${sealedSets.filtered.length} pt(s), raw ${sealedSets.raw.length} pt(s) (updated ${fmtTs(sealedMtime)})`, 'ok');
      } catch (e) { setStatus('Unlock failed: ' + e.message, 'err'); }
    }
  }
  if (activeStore && appMode === 'murena') await showStore(activeStore);
}

function renderTree(node) {
  const el = $('tree');
  el.innerHTML = '';
  el.appendChild(treeNode(node, 0));
}

function treeNode(node, depth) {
  const ul = document.createElement('ul');
  const li = document.createElement('li');
  const label = document.createElement('span');
  label.className = 'label';
  if (node.type === 'dir') {
    label.textContent = '📁 ' + node.name;
    li.className = 'dir';
    // A "store" = folder containing pos.bin or a pos/ subfolder + hist/
    if (depth === 1) {
      label.title = 'Click to show this folder on the map';
      label.onclick = () => selectStore(node.path);
    }
  } else {
    li.className = 'file';
    label.textContent = '📄 ' + node.name;
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = ` ${(node.size / 1024).toFixed(1)} KB · ${fmtTs(node.mtime)}`;
    label.appendChild(meta);
    if (node.name === 'keystore.sealed') label.insertAdjacentHTML('beforeend', '<span class="badge sealed">sealed</span>');
    else if (/\.bin$/.test(node.name)) label.insertAdjacentHTML('beforeend', '<span class="badge enc">MLS</span>');
    if (typeof node.points === 'number') label.insertAdjacentHTML('beforeend', `<span class="badge">${node.points} pts</span>`);
  }
  li.appendChild(label);
  if (node.children && node.children.length) {
    for (const c of node.children) li.appendChild(treeNode(c, depth + 1));
  }
  ul.appendChild(li);
  return ul;
}

function selectStore(p) {
  activeStore = p;
  document.querySelectorAll('.tree .label.active').forEach((e) => e.classList.remove('active'));
  showStore(p);
}

/* ---------- collect + decrypt ---------- */

async function fetchFile(p) {
  const r = await fetch('/api/file?path=' + encodeURIComponent(p));
  if (!r.ok) throw new Error(p + ' → HTTP ' + r.status);
  return new Uint8Array(await r.arrayBuffer());
}

async function fetchJsonFile(p) {
  const r = await fetch('/api/file?path=' + encodeURIComponent(p));
  if (!r.ok) throw new Error(p + ' → HTTP ' + r.status);
  return r.json();
}

async function showStore(storePath) {
  if (!scanData) return;
  const storeNode = findNode(scanData.tree, storePath);
  if (!storeNode) return;
  if (!sealedSets) {
    setStatus('Folder ' + storePath + ': MLS-encrypted blobs — sign in with your Murena password to read the trace.', 'err');
    return;
  }
  drawTraceSets(sealedSets);
  setStatus(`Trace ${sealedSets.filtered.length} pt(s) / raw ${sealedSets.raw.length} pt(s) from the sealed trace — folder ${storePath}`, 'ok');
}

function findNode(node, p) {
  if (node.path === p) return node;
  for (const c of node.children || []) {
    const r = findNode(c, p);
    if (r) return r;
  }
  return null;
}

/* ---------- map ---------- */

let rawLayerRef = null; // raw-measurements layer of the dual view
let stepPts = [];        // points currently browsable with ← → (filtered or raw, per viewMode)
let stepIdx = -1;
let stepMarker = null;   // map marker of the point selected with ← →
let viewMode = 'filtered';   // 'filtered' | 'raw' — which trace ← → navigates
let rejectedOn = true;       // rejected layer visibility (only meaningful in raw mode)
let filteredPtsArr = [];     // filtered points, sorted by ts (navigation order)
let rawPtsArr = [];          // raw points, sorted by ts (navigation order in raw mode)
let filteredTsSet = new Set(); // timestamps present in the filtered trace

function clearTrace() {
  stopReplay();
  if (traceLayer) { map.removeLayer(traceLayer); traceLayer = null; }
  if (rawLayerRef) { map.removeLayer(rawLayerRef); rawLayerRef = null; }
  if (window._rejectedLayer) { map.removeLayer(window._rejectedLayer); window._rejectedLayer = null; }
  if (stepMarker) { map.removeLayer(stepMarker); stepMarker = null; }
  if (selCircle) { map.removeLayer(selCircle); selCircle = null; }
  if (window._traceLayerControl) { map.removeControl(window._traceLayerControl); window._traceLayerControl = null; }
}

/* ---------- trace replay ---------- */

let replay = null; // { pts:[{lat,lon,t}], marker, raf, playing, idx, playStartWall, playStartTrace }

function stopReplay() {
  if (replay?.raf) cancelAnimationFrame(replay.raf);
  if (replay?.marker) { map.removeLayer(replay.marker); }
  replay = null;
  const pb = $('playBtn');
  if (pb) pb.textContent = '▶';
}

function startReplay(pts) {
  stopReplay();
  if (!pts.length) return;
  $('replayBar').hidden = false;
  const seek = $('seek');
  seek.max = String(pts.length - 1);
  seek.value = '0';
  const marker = L.circleMarker([pts[0].lat, pts[0].lon], { radius: 8, color: '#ef4444', fillColor: '#ef4444', fillOpacity: 1 });
  marker.addTo(map);
  replay = { pts, marker, raf: null, playing: false, pos: 0 };
  updateReplayLabel();
  $('playBtn').onclick = togglePlay;
  seek.oninput = () => { if (replay) { replay.pos = parseFloat(seek.value); updateReplayLabel(); drawReplayMarker(); } };
  $('speed').onchange = () => {};
}

function togglePlay() {
  if (!replay) return;
  replay.playing = !replay.playing;
  $('playBtn').textContent = replay.playing ? '⏸' : '▶';
  if (replay.playing) {
    if (replay.pos >= replay.pts.length - 1) replay.pos = 0; // boucle : on recommence
    replay.wallStart = performance.now();
    replay.traceStart = replay.pts[Math.floor(replay.pos)].t;
    const step = () => {
      if (!replay || !replay.playing) return;
      const speed = parseFloat($('speed').value);
      const t = replay.traceStart + (performance.now() - replay.wallStart) * speed;
      const pts = replay.pts;
      let i = 0;
      while (i < pts.length - 1 && pts[i + 1].t < t) i++;
      if (i >= pts.length - 1) { // end of the trace: pause on the last point
        replay.pos = pts.length - 1;
        replay.playing = false;
        $('playBtn').textContent = '▶';
        updateReplayLabel(); drawReplayMarker();
        return;
      }
      const a = pts[i], b = pts[i + 1];
      const f = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 0;
      replay.pos = i + f;
      $('seek').value = String(Math.floor(replay.pos));
      updateReplayLabel(); drawReplayMarker();
      replay.raf = requestAnimationFrame(step);
    };
    replay.raf = requestAnimationFrame(step);
  }
}

function drawReplayMarker() {
  if (!replay) return;
  const pts = replay.pts;
  const i = Math.min(pts.length - 1, Math.floor(replay.pos));
  const j = Math.min(pts.length - 1, i + 1);
  const f = replay.pos - i;
  const lat = pts[i].lat + (pts[j].lat - pts[i].lat) * f;
  const lon = pts[i].lon + (pts[j].lon - pts[i].lon) * f;
  replay.marker.setLatLng([lat, lon]);
}

function updateReplayLabel() {
  if (!replay) return;
  const pts = replay.pts;
  const i = Math.min(pts.length - 1, Math.floor(replay.pos));
  $('replayTime').textContent = pts[i].ts ? fmtTs(pts[i].dts || pts[i].ts) : '';
}

/** Formats an ISO-8601 UTC timestamp in the browser's local time (handles UTC+1/+2). */
function fmtTs(ts) {
  const d = new Date(ts);
  if (isNaN(d)) return ts;
  const utc = d.toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
  return d.toLocaleString(undefined, { hour12: false }) + '  (' + utc + ')';
}

/* ---------- keyboard step-through (← →) over the filtered trace ---------- */

function escHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function toPtsLocal(features) {
  return (features || [])
    .filter((f) => f.geometry && f.geometry.type === 'Point' && Array.isArray(f.geometry.coordinates))
    // dts = displayed datetime: a kept (reused) point shows the replaced fix's datetime
    // (replaced_timestamp) instead of its own stale timestamp.
    .map((f) => ({ f, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1], ts: f.properties?.timestamp || '', dts: f.properties?.replaced_timestamp || f.properties?.timestamp || '', t: Date.parse(f.properties?.timestamp || '') || 0 }))
    .sort((a, b) => a.ts.localeCompare(b.ts));
}

/** Accuracy circle of the point selected by click / ← → (trace mode). */
let selCircle = null;

function setSelCircle(p) {
  if (selCircle) { map.removeLayer(selCircle); selCircle = null; }
  const acc = p.f.properties?.accuracy_m;
  if (acc && acc > 0) {
    selCircle = L.circle([p.lat, p.lon], { radius: acc, color: '#f59e0b', opacity: 0.6, fillOpacity: 0.08 }).addTo(map);
  }
}

/** Renders the GeoJSON text view: filtered + raw traces as per-point blocks (highlightable).
 * Blocks are emitted in navigation order (sorted by ts) so data-idx/data-ridx match ← → steps. */
function renderGeojsonBrowsable(fPts, rPts) {
  const el = $('geojsonRaw');
  const sec = $('geojsonSection');
  if (!el || !sec) return;
  sec.hidden = false;
  const fBlocks = (fPts || []).map((p, i) =>
    `<span class="gj-point" data-idx="${i}">${escHtml(JSON.stringify(p.f, null, 2))}</span>`);
  const rBlocks = (rPts || []).map((p, i) =>
    `<span class="gj-point raw-pt" data-ridx="${i}">${escHtml(JSON.stringify(p.f, null, 2))}</span>`);
  el.innerHTML =
    `<span class="gj-label f-label"></span>\n` +
    `{\n  "type": "FeatureCollection",\n  "features": [\n${fBlocks.join(',\n')}\n  ]\n}\n\n` +
    `<span class="gj-label r-label"></span>\n` +
    `[\n${rBlocks.join(',\n')}\n]`;
  updateGjLabels();
}

/** Updates the GeoJSON section labels to show which section ← → currently steps through. */
function updateGjLabels() {
  const fl = document.querySelector('.gj-label.f-label');
  const rl = document.querySelector('.gj-label.r-label');
  if (fl) fl.textContent = `// filtered trace — ${filteredPtsArr.length} pt(s)` + (viewMode === 'filtered' ? ' — ← → steps here (click a map point to jump here)' : '');
  if (rl) rl.textContent = `// raw measurements — ${rawPtsArr.length} pt(s) (includes rejected points)` + (viewMode === 'raw' ? ' — ← → steps here' : '');
}

/** Points navigable with ← → in the current mode. */
function currentStepPts() { return viewMode === 'raw' ? rawPtsArr : filteredPtsArr; }

/** Is this raw point absent from the filtered trace (discarded by the filter)? */
function isRejected(p) { return viewMode === 'raw' && !filteredTsSet.has(p.ts); }

/** Highlights a raw point (map click): switches to raw mode, then steps to it. */
function selectRaw(i) {
  if (!rawPtsArr.length) return;
  if (viewMode !== 'raw') setViewMode('raw');
  stepTo(i);
}

/** Moves the ← → cursor to point i of the CURRENT mode: map marker + GeoJSON highlight + right dock. */
function stepTo(i) {
  const pts = currentStepPts();
  if (!pts.length || !map) return;
  stepIdx = Math.max(0, Math.min(pts.length - 1, i));
  const p = pts[stepIdx];
  const rejected = isRejected(p);
  if (stepMarker) { map.removeLayer(stepMarker); stepMarker = null; }
  stepMarker = L.circleMarker([p.lat, p.lon], { radius: 9, color: rejected ? '#dc2626' : '#f59e0b', weight: 3, fillColor: rejected ? '#dc2626' : '#f59e0b', fillOpacity: 0.9 })
    .addTo(map)
    .bindTooltip(`${stepIdx + 1}/${pts.length} — ${fmtTs(p.dts || p.ts)}` + (p.f.properties?.accuracy_m ? ` ±${Math.round(p.f.properties.accuracy_m)} m` : '') + (rejected ? ' — REJECTED' : ''), { direction: 'top' });
  setSelCircle(p); // accuracy circle of the selected point
  document.querySelectorAll('.gj-point.active').forEach((e) => e.classList.remove('active'));
  const attr = viewMode === 'raw' ? 'data-ridx' : 'data-idx';
  const el = document.querySelector(`.gj-point[${attr}="${stepIdx}"]`);
  if (el) {
    el.classList.add('active');
    el.scrollIntoView({ block: 'center' });
  }
  renderPointInfo(p, rejected);
  setStatus(`Point ${stepIdx + 1}/${pts.length} (${viewMode}) — ${fmtTs(p.dts || p.ts)}` + (p.f.properties?.accuracy_m ? `, accuracy ±${Math.round(p.f.properties.accuracy_m)} m` : '') + (rejected ? ' — rejected by the filter' : ''), rejected ? 'err' : 'ok');
  // Focus the point so the accuracy circle is fully visible: fit the circle's bounds
  // when there is one, otherwise center on the point at a street-level zoom.
  if (selCircle) map.flyToBounds(selCircle.getBounds().pad(0.2), { maxZoom: 18 });
  else map.setView([p.lat, p.lon], Math.max(map.getZoom(), 15));
}

/** Fills the right dock with every field of the highlighted GeoJSON feature. */
function renderPointInfo(p, rejected) {
  const host = $('pointInfo');
  if (!host) return;
  if (!p) { host.innerHTML = '<p class="hint">No point selected yet — use ← → or click a map point.</p>'; return; }
  const f = p.f || {};
  const props = f.properties || {};
  const coords = Array.isArray(f.geometry?.coordinates) ? f.geometry.coordinates : [];
  const isTs = (k, v) => /timestamp|time|date/i.test(k) && typeof v === 'string' && !isNaN(Date.parse(v));
  const rows = Object.entries(props).map(([k, v]) =>
    `<tr><td>${escHtml(k)}</td><td>${isTs(k, v) ? escHtml(fmtTs(v)) : escHtml(typeof v === 'object' ? JSON.stringify(v) : String(v))}</td></tr>`);
  if (!rows.length) rows.push('<tr><td colspan="2" class="hint">(no properties)</td></tr>');
  const pts = currentStepPts();
  let phaseLine = '';
  if (p.t && lastPhases.length) {
    const idx = lastPhases.findIndex((ph) => p.t >= ph.t0 && p.t <= ph.t1);
    if (idx >= 0) {
      const meta = PHASE_CAT[lastPhases[idx].cat] || { icon: '❓', label: lastPhases[idx].cat };
      phaseLine = `<div class="pt-phase ${meta.cls}">${meta.icon} phase #${idx + 1} — ${meta.label}</div>`;
    }
  }
  // Delta time to previous / next point (handles first, last, and single point)
  let deltaLine = '';
  if (pts.length > 1 && p.t) {
    const parts = [];
    if (stepIdx > 0) {
      const prev = pts[stepIdx - 1];
      if (prev.t) parts.push(`← prev: <b>${fmtSec((p.t - prev.t) / 1000)}</b>`);
    } else {
      parts.push('← prev: <b>—</b> (first point)');
    }
    if (stepIdx < pts.length - 1) {
      const next = pts[stepIdx + 1];
      if (next.t) parts.push(`next →: <b>${fmtSec((next.t - p.t) / 1000)}</b>`);
    } else {
      parts.push('next →: <b>—</b> (last point)');
    }
    deltaLine = `<div class="pt-delta">${parts.join(' &nbsp;·&nbsp; ')}</div>`;
  } else if (pts.length === 1) {
    deltaLine = '<div class="pt-delta">single point — no prev/next</div>';
  }
  host.innerHTML =
    `<div class="pt-head"><b>${viewMode === 'raw' ? 'Raw' : 'Filtered'} point ${stepIdx + 1}/${pts.length}</b>` +
    `<button id="ptRejectedBtn" class="mini ${rejected ? 'rej' : 'ok'}">${rejected ? '⚠ rejected by filter' : '✔ kept in trace'}</button></div>` +
    phaseLine + deltaLine +
    `<table class="pt"><tr><td>latitude</td><td>${coords[1]}</td></tr><tr><td>longitude</td><td>${coords[0]}</td></tr>${rows.join('')}</table>`;
  const b = $('ptRejectedBtn');
  if (b) b.onclick = () => { if (viewMode === 'raw') setRejectedVisible(!rejectedOn); };
}

/** Switches the ← → navigation (and GeoJSON highlight) between the filtered and raw traces. */
function setViewMode(mode) {
  if (mode === 'raw' && !rawPtsArr.length) { setStatus('No raw points available for this trace', 'err'); return; }
  viewMode = mode;
  $('modeFiltered')?.classList.toggle('on', mode === 'filtered');
  $('modeRaw')?.classList.toggle('on', mode === 'raw');
  const rt = $('rejectedToggle');
  if (rt) rt.disabled = mode !== 'raw'; // rejected points only make sense in raw mode
  if (mode === 'filtered') setRejectedVisible(false);
  else { setRejectedVisible(rejectedOn); }
  updateGjLabels();
  const pts = currentStepPts();
  if (pts.length) stepTo(pts.length - 1);
}

/** Shows/hides the rejected-points layer (raw points absent from the filtered trace). */
function setRejectedVisible(v) {
  rejectedOn = v;
  const rt = $('rejectedToggle');
  if (rt) { rt.classList.toggle('on', v); rt.disabled = viewMode !== 'raw'; }
  applyRejectedLayer();
}

function applyRejectedLayer() {
  const layer = window._rejectedLayer;
  if (!layer || !map) return;
  if (viewMode === 'raw' && rejectedOn) { if (!map.hasLayer(layer)) layer.addTo(map); }
  else if (map.hasLayer(layer)) map.removeLayer(layer);
}

/**
 * Downloads the DECRYPTED trace as a local .geojson file (purely local: Blob + object URL,
 * nothing is sent anywhere). Filtered features first, then raw-only points flagged
 * with "rejected_by_filter": true so no decrypted point is lost.
 */
function downloadGeojson() {
  if (!filteredPtsArr.length && !rawPtsArr.length) { setStatus('Nothing to download — unlock or import a trace first', 'err'); return; }
  const feats = filteredPtsArr.map((p) => p.f);
  const rawOnly = rawPtsArr
    .filter((p) => !filteredTsSet.has(p.ts))
    .map((p) => ({ ...p.f, properties: { ...(p.f.properties || {}), rejected_by_filter: true } }));
  const fc = { type: 'FeatureCollection', exportedAt: new Date().toISOString(), features: [...feats, ...rawOnly] };
  const blob = new Blob([JSON.stringify(fc, null, 2)], { type: 'application/geo+json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'findme-trace-decrypted.geojson';
  a.click();
  URL.revokeObjectURL(a.href);
  setStatus(`Downloaded findme-trace-decrypted.geojson — ${feats.length} filtered + ${rawOnly.length} raw-only point(s), decrypted locally`, 'ok');
}

document.addEventListener('keydown', (e) => {
  if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT' || e.target.isContentEditable)) return;
  if (e.key === 'ArrowRight') { stepTo(stepIdx + 1); e.preventDefault(); }
  else if (e.key === 'ArrowLeft') { stepTo(stepIdx - 1); e.preventDefault(); }
});

function drawFeatures(features) {
  clearTrace();
  filteredPtsArr = toPtsLocal(features);
  rawPtsArr = []; // plain GeoJSON import has no raw section
  filteredTsSet = new Set(filteredPtsArr.map((p) => p.ts));
  stepPts = filteredPtsArr;
  renderGeojsonBrowsable(filteredPtsArr, []);
  if (viewMode !== 'filtered') setViewMode('filtered'); // raw mode is impossible without raw points
  if ($('downloadGeojson')) $('downloadGeojson').disabled = !filteredPtsArr.length;
  analyzePhases();
  const pts = stepPts;
  if (!pts.length) return;
  startReplay(pts);

  traceLayer = L.layerGroup();
  const latlngs = pts.map((p) => [p.lat, p.lon]);
  L.polyline(latlngs, { color: '#3b82f6', weight: 4, opacity: 0.8 }).addTo(traceLayer);
  for (const p of pts) {
    L.circleMarker([p.lat, p.lon], { radius: 4, color: '#1d4ed8', fillOpacity: 0.9 })
      .bindTooltip(p.ts ? fmtTs(p.ts) : '', { direction: 'top', offset: [0, -6] })
      .addTo(traceLayer);
  }
  const last = pts[pts.length - 1];
  const acc = last.f.properties?.accuracy_m;
  const marker = L.marker([last.lat, last.lon]).addTo(traceLayer);
  marker.bindPopup(`<b>Current position</b><br>${fmtTs(last.dts || last.ts)}` + (acc ? `<br>accuracy ±${Math.round(acc)} m` : ''));
  if (acc) L.circle([last.lat, last.lon], { radius: acc, color: '#3b82f6', opacity: 0.3, fillOpacity: 0.05 }).addTo(traceLayer);
  traceLayer.addTo(map);
  if (followPosition) {
    // Recenter on the current position at each new display, without changing the zoom
    // if the user is already zoomed in enough.
    const zoom = Math.max(map.getZoom(), 14);
    map.setView([last.lat, last.lon], zoom);
  } else {
    map.fitBounds(L.polyline(latlngs).getBounds().pad(0.2));
  }
}

/**
 * Draws BOTH histories from the sealed trace:
 *  - filtered (blue): the displayed trace, PositionPolicy applied in the app;
 *  - raw (orange): every measured point, unfiltered.
 * A Leaflet layer control (top right) toggles each. The GeoJSON text view shows both.
 */
let lastRawFeatures = []; // raw features of the current view (for click → GeoJSON highlight)

function drawTraceSets(sets) {
  clearTrace();
  filteredPtsArr = toPtsLocal(sets.filtered);
  rawPtsArr = toPtsLocal(sets.raw || []);
  filteredTsSet = new Set(filteredPtsArr.map((p) => p.ts));
  stepPts = currentStepPts();
  lastRawFeatures = sets.raw || [];
  renderGeojsonBrowsable(filteredPtsArr, rawPtsArr);
  analyzePhases();
  const filteredPts = filteredPtsArr;
  const rawPts = rawPtsArr;
  const filteredTs = filteredTsSet;

  // Raw layer (drawn under the filtered one); click → highlight in the GeoJSON view.
  const rawLayer = L.layerGroup();
  rawPts.forEach((p, i) => {
    L.circleMarker([p.lat, p.lon], { radius: 3, color: '#d97706', fillOpacity: 0.7 })
      .bindTooltip(`raw ${fmtTs(p.ts)}` + (p.f.properties?.accuracy_m ? ` ±${Math.round(p.f.properties.accuracy_m)} m` : ''), { direction: 'top', offset: [0, -6] })
      .on('click', () => selectRaw(i))
      .addTo(rawLayer);
  });

  // Rejected layer: raw points NOT in the filtered trace (discarded by the accuracy filter).
  const rejectedLayer = L.layerGroup();
  rawPts.forEach((p) => {
    if (!filteredTs.has(p.ts)) {
      L.circleMarker([p.lat, p.lon], { radius: 4, color: '#dc2626', fillOpacity: 0.8 })
        .bindTooltip(`rejected ${fmtTs(p.ts)}` + (p.f.properties?.accuracy_m ? ` ±${Math.round(p.f.properties.accuracy_m)} m` : ''), { direction: 'top', offset: [0, -6] })
        .addTo(rejectedLayer);
    }
  });

  // Filtered layer: polyline + markers + current position; click → ← → cursor + GeoJSON highlight.
  const filteredLayer = L.layerGroup();
  if (filteredPts.length) {
    const latlngs = filteredPts.map((p) => [p.lat, p.lon]);
    L.polyline(latlngs, { color: '#3b82f6', weight: 4, opacity: 0.8 }).addTo(filteredLayer);
    filteredPts.forEach((p, i) => {
      L.circleMarker([p.lat, p.lon], { radius: 4, color: '#1d4ed8', fillOpacity: 0.9 })
        .bindTooltip((p.ts ? fmtTs(p.dts || p.ts) : '') + (p.f.properties?.accuracy_m ? ` ±${Math.round(p.f.properties.accuracy_m)} m` : ''), { direction: 'top', offset: [0, -6] })
        .on('click', () => stepTo(i))
        .addTo(filteredLayer);
    });
    const last = filteredPts[filteredPts.length - 1];
    const acc = last.f.properties?.accuracy_m;
    const marker = L.marker([last.lat, last.lon]).addTo(filteredLayer);
    marker.bindPopup(`<b>Current position</b><br>${fmtTs(last.dts || last.ts)}` + (acc ? `<br>accuracy ±${Math.round(acc)} m` : ''));
    if (acc) L.circle([last.lat, last.lon], { radius: acc, color: '#3b82f6', opacity: 0.3, fillOpacity: 0.05 }).addTo(filteredLayer);
    if (followPosition) {
      const zoom = Math.max(map.getZoom(), 14);
      map.setView([last.lat, last.lon], zoom);
    } else {
      const all = [...latlngs, ...rawPts.map((p) => [p.lat, p.lon])];
      map.fitBounds(L.polyline(all).getBounds().pad(0.2));
    }
  }

  window._traceLayerControl = L.control.layers(null, {
    'Trace (filtered)': filteredLayer,
    'Raw measurements': rawLayer,
  }, { collapsed: false }).addTo(map);
  filteredLayer.addTo(map);
  rawLayer.addTo(map);
  traceLayer = filteredLayer;
  rawLayerRef = rawLayer;
  window._rejectedLayer = rejectedLayer;
  applyRejectedLayer(); // rejected layer only visible in raw mode (via the right dock toggle)
  if ($('downloadGeojson')) $('downloadGeojson').disabled = false;
  const navPts = currentStepPts();
  if (navPts.length) stepTo(navPts.length - 1); // ← → cursor starts on the latest point of the current mode
}

/* ---------- unlock ---------- */

async function unlock() {
  const pass = $('passphrase').value;
  if (!pass) return;
  $('unlockBtn').disabled = true;
  try {
    // look for keystore.sealed in the whole tree (solo first)
    const sealed = findFile(scanData.tree, 'keystore.sealed');
    if (!sealed) throw new Error('keystore.sealed not found in ' + scanData.root + ' — export it from the Android app (Settings)');
    const bytes = await fetchFile(sealed.path);
    sealedSets = traceSets(await unsealKeystore(bytes, pass));
    passphrase = pass;   // in memory only: enables auto-update
    sealedMtime = sealed.mtime;
    setStatus(`Unlocked ✔ — trace ${sealedSets.filtered.length} pt(s), raw ${sealedSets.raw.length} pt(s) (${sealed.path})`, 'ok');
    drawTraceSets(sealedSets);
    // Desktop (Electron) only: persist the passphrase in the OS keychain so a
    // reload doesn't ask for it again. Web version: window.electronSecret is
    // undefined and the passphrase stays memory-only.
    if (window.electronSecret) {
      try {
        await window.electronSecret.set(pass);
        $('forgetSecretBtn').hidden = false;
        $('secretHint').hidden = false;
      } catch (e) { /* OS secret unavailable → memory-only */ }
    }
  } catch (e) {
    setStatus('Unlock failed: ' + e.message, 'err');
  } finally {
    $('unlockBtn').disabled = false;
  }
}

function findFile(node, name) {
  if (node.type === 'file' && node.name === name) return node;
  for (const c of node.children || []) {
    const r = findFile(c, name);
    if (r) return r;
  }
  return null;
}

/* ---------- import plaintext GeoJSON ---------- */

async function importGeojsonText(name, j) {
  const features = j.type === 'FeatureCollection' ? j.features : j.type === 'Feature' ? [j] : [];
  drawFeatures(features);
  setStatus(`${features.length} point(s) imported from ${name}`, 'ok');
}

/**
 * Imports a diagnostic backup exported by the Android app (findme-backup-*.json,
 * share sheet): renders device, settings, location providers, events and log tail.
 */
async function importBackupText(name, j) {
  if (!j || j.app?.name !== 'FindMe' || !j.exportedAt) {
    setStatus('Backup import failed: not a FindMe backup (missing app.name/exportedAt)', 'err');
    return;
  }
  const events = j.events || [];
  backups[name] = j;
  // Cap stored backups to avoid unbounded memory growth (freeze after many imports)
  const keys = Object.keys(backups);
  if (keys.length > 20) {
    for (const k of keys.slice(0, keys.length - 20)) delete backups[k];
  }
  lastImported = name;
  // Update mode badge with the imported file name
  const badge = $('modeBadge');
  if (badge && appMode === 'import') { badge.textContent = `📥 ${name}`; badge.classList.add('import'); }
  refreshBackupSelectors();
  renderAnalysis(name);
  if (Object.keys(backups).length >= 2) renderCompare();
  // If the backup contains a trace (opt-in category in the app), display it on the map.
  const filtered = j.traceFiltered || [];
  const raw = j.traceRaw || [];
  if (filtered.length || raw.length) {
    drawTraceSets({ filtered, raw });
    setStatus(`Backup imported: ${name} — trace displayed (${filtered.length} filtered / ${raw.length} raw pts), ${events.length} events`, 'ok');
  } else {
    setStatus(`Backup imported: ${name} (${j.app.version}, ${events.length} events) — no trace in this export`, 'ok');
  }
}

async function importBackup(file) {
  const text = await file.text();
  let j;
  try { j = JSON.parse(text); } catch (e) {
    setStatus('Backup import failed: not valid JSON (' + e.message + ')', 'err');
    return;
  }
  await importBackupText(file.name, j);
}

/* ---------- import history (Electron desktop only) ----------
 * Supplied file paths are recorded in userData/import-history.json so past
 * imports can be recalled with one click (the file is re-read by the main
 * process). The web version has no access to local paths: section stays hidden. */

async function noteImport(file) {
  if (!window.electronStore) return;
  try {
    const p = window.electronStore.pathForFile(file);
    if (p) { await window.electronStore.historyAdd(p); renderImportHistory(); }
  } catch (e) { /* ignore */ }
}

async function renderImportHistory() {
  const host = $('importHistory'), sec = $('historySection');
  if (!host || !sec || !window.electronStore) return;
  const h = await window.electronStore.historyList();
  sec.hidden = !h.length;
  host.innerHTML = h.length
    ? h.map((p) => `<button class="hist-item" data-path="${escHtml(p)}" title="${escHtml(p)}">${escHtml(p)}</button>`).join('')
    : '<p class="hint">none yet</p>';
  host.querySelectorAll('.hist-item').forEach((b) => {
    b.onclick = async () => {
      const r = await window.electronStore.readImport(b.dataset.path);
      if (!r) { setStatus('Cannot read ' + b.dataset.path + ' — moved or deleted?', 'err'); return; }
      let j;
      try { j = JSON.parse(r.text); } catch (e) { setStatus('Import failed: not valid JSON (' + e.message + ')', 'err'); return; }
      if (j && j.app?.name === 'FindMe' && j.exportedAt) await importBackupText(r.name, j);
      else await importGeojsonText(r.name, j);
    };
  });
}

/* ---------- sidebar toggle: Murena live vs Import backup ---------- */

let appMode = 'murena';   // 'murena' (live refresh on) | 'import' (live refresh stopped)
let liveTimer = null;     // 30 s auto-refresh, only while in murena mode
let lastImported = null;  // name of the last imported backup

function startLive() {
  if (liveTimer) return;
  refreshScan();
  liveTimer = setInterval(refreshScan, 30000);
}

function stopLive() {
  if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
}

function setupTabs() {
  const ti = $('tabImport'); const tm = $('tabMurena');
  const vi = $('viewImport'); const vm = $('viewMurena');
  if (!ti || !tm || !vi || !vm) return;
  const show = (mode) => {
    // Immediately clear the existing trace so the map feels responsive
    // while the new mode's data is being prepared.
    clearTrace();
    appMode = mode;
    ti.classList.toggle('on', mode === 'import');
    tm.classList.toggle('on', mode === 'murena');
    vi.hidden = mode !== 'import';
    vm.hidden = mode !== 'murena';
    // Mode badge in the right dock: murena live or the imported file name
    const badge = $('modeBadge');
    if (badge) {
      if (mode === 'murena') {
        badge.textContent = '🔴 murena live';
        badge.classList.remove('import');
      } else {
        badge.textContent = lastImported ? `📥 ${lastImported}` : '📥 import backup';
        badge.classList.add('import');
      }
    }
    // In murena live mode, only the trace is available — hide the backup
    // analysis tab (it requires an imported backup with logs/events).
    const anaTab = $('viewAnalysis');
    if (anaTab) anaTab.style.display = mode === 'murena' ? 'none' : '';
    if (mode === 'murena') startLive();
    else {
      stopLive(); // import mode: everything displayed concerns the imported file only
      if (lastImported && backups[lastImported]) displayBackup(lastImported, roleOf(lastImported));
      else { const gs = $('geojsonSection'); if (gs) gs.hidden = true; analyzePhases(); setStatus('Import mode — load a backup JSON to display it', ''); }
    }
  };
  ti.onclick = () => show('import');
  tm.onclick = () => show('murena');
  show('murena');
}

/* ---------- phase analysis of the raw trace (right dock) ---------- */

function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function statsOf(arr) {
  const a = arr.filter((v) => typeof v === 'number' && isFinite(v));
  if (!a.length) return null;
  const mean = a.reduce((s, v) => s + v, 0) / a.length;
  const s = [...a].sort((x, y) => x - y);
  const median = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  const sd = Math.sqrt(a.reduce((s, v) => s + (v - mean) ** 2, 0) / a.length);
  return { mean, median, sd };
}

const fmtSec = (s) => (s >= 60 ? `${Math.floor(s / 60)} min ${Math.round(s % 60)} s` : `${Math.round(s)} s`);
const fmtStat = (st, unit) => (st ? `${st.mean.toFixed(1)} / ${st.median.toFixed(1)} / ${st.sd.toFixed(1)} ${unit}` : '—');

/**
 * Detects phases in the raw trace: each point is categorized (vehicle / walking / stopped)
 * from its Δt vs the app's interval settings, sanity-checked by speed; consecutive points
 * of the same category form a phase, short phases are merged into their longest neighbor
 * so phases stay temporally contiguous. Reports per-phase Δt and accuracy stats, and
 * compares phase-level median accuracy across categories.
 */
const PHASE_CAT = {
  vehicle: { icon: '🚗', label: 'vehicle', cls: 'cat-vehicle' },
  walking: { icon: '🚶', label: 'walking', cls: 'cat-walking' },
  stopped: { icon: '🛑', label: 'stopped', cls: 'cat-stopped' },
};

let lastPhases = []; // phases of the raw trace (for the point-info panel)

function analyzePhases() {
  const host = $('phasesView');
  if (!host) return;
  const pts = rawPtsArr;
  if (!pts || pts.length < 3) {
    host.innerHTML = '<h2>🧭 Phase analysis</h2><p class="hint">Needs at least 3 raw points — unlock the sealed trace or import a backup containing a raw trace.</p>';
    return;
  }

  // Interval settings from the currently selected backup (fallback defaults).
  const st = backups[$('backupSelect')?.value]?.settings || {};
  const intervals = [
    { cat: 'vehicle', dt: Number(st.intervalVehicle) || 60 },
    { cat: 'walking', dt: Number(st.intervalWalking) || 120 },
    { cat: 'stopped', dt: Number(st.intervalStopped) || 300 },
  ];

  // Per-point metrics + category.
  const rows = pts.map((p, i) => {
    let dt = 0, speed = 0;
    if (i > 0) {
      const q = pts[i - 1];
      dt = (p.t - q.t) / 1000;
      speed = dt > 0 ? haversineM(q.lat, q.lon, p.lat, p.lon) / dt : 0;
    }
    let cat = 'stopped';
    if (dt > 0) {
      let best = intervals[0], bd = Infinity;
      for (const iv of intervals) { const d = Math.abs(dt - iv.dt); if (d < bd) { bd = d; best = iv; } }
      cat = best.cat;
      if (speed > 8) cat = 'vehicle';           // > ~29 km/h: definitely vehicle
      else if (speed < 0.4) cat = 'stopped';     // ~no movement: stopped
      else if (cat === 'stopped') cat = 'walking';
    }
    return { p, i, dt, speed, acc: p.f.properties?.accuracy_m ?? null, cat };
  });

  // Segment into contiguous phases of equal category.
  let phases = [];
  for (const r of rows) {
    const last = phases[phases.length - 1];
    if (last && last.cat === r.cat) last.rows.push(r);
    else phases.push({ cat: r.cat, rows: [r] });
  }
  // Merge phases shorter than 3 points into the longest neighbor (keeps continuity),
  // then combine adjacent phases of the same category — repeat until stable so we
  // never end up with two same-category phases next to each other.
  let changed = true;
  while (changed && phases.length > 1) {
    changed = false;
    for (let k = 0; k < phases.length; k++) {
      if (phases[k].rows.length < 3) {
        const prev = phases[k - 1], next = phases[k + 1];
        const t = !prev ? next : !next ? prev : (prev.rows.length >= next.rows.length ? prev : next);
        t.rows = t === prev ? [...prev.rows, ...phases[k].rows] : [...phases[k].rows, ...next.rows];
        phases.splice(k, 1);
        changed = true;
        break;
      }
    }
    for (let k = 1; k < phases.length; k++) {
      if (phases[k].cat === phases[k - 1].cat) {
        phases[k - 1].rows.push(...phases[k].rows);
        phases.splice(k, 1);
        changed = true;
        break;
      }
    }
  }

  // Tag phases with their time range and keep them for the point-info panel.
  for (const ph of phases) {
    ph.t0 = ph.rows[0].p.t;
    ph.t1 = ph.rows[ph.rows.length - 1].p.t;
  }
  lastPhases = phases;

  // Events falling inside each phase (if the backup supplied timestamps).
  const evBackup = backups[$('backupSelect')?.value];
  const evTimes = (evBackup?.events || [])
    .map((e) => Date.parse(e.t || e.timestamp || e.time || e.date || '') || 0)
    .filter((t) => t > 0);

  const catPhaseAcc = { vehicle: [], walking: [], stopped: [] };
  const steps = phases.map((ph, n) => {
    const dts = ph.rows.slice(1).map((r) => r.dt);
    const accs = ph.rows.map((r) => r.acc);
    const dur = ph.rows.length > 1 ? (ph.rows[ph.rows.length - 1].p.t - ph.rows[0].p.t) / 1000 : 0;
    const stD = statsOf(dts), stA = statsOf(accs);
    if (stA) catPhaseAcc[ph.cat]?.push(stA.median);
    const t0 = ph.rows[0].p.t, t1 = ph.rows[ph.rows.length - 1].p.t;
    const ev = evTimes.filter((t) => t >= t0 && t <= t1).length;
    const meta = PHASE_CAT[ph.cat] || { icon: '❓', label: ph.cat, cls: '' };
    const period = `${new Date(t0).toLocaleString(undefined, { hour12: false })} → ${new Date(t1).toLocaleTimeString(undefined, { hour12: false })}`;
    // Total distance + mean speed for moving phases (vehicle / walking).
    let distTxt = '';
    if (ph.cat === 'vehicle' || ph.cat === 'walking') {
      let dist = 0;
      for (let k = 1; k < ph.rows.length; k++) {
        const a = ph.rows[k - 1].p, b = ph.rows[k].p;
        dist += haversineM(a.lat, a.lon, b.lat, b.lon);
      }
      const meanSpeed = dur > 0 ? dist / dur : 0;
      distTxt = `<span>distance: <b>${dist >= 1000 ? (dist / 1000).toFixed(2) + ' km' : Math.round(dist) + ' m'}</b> · mean speed: <b>${(meanSpeed * 3.6).toFixed(1)} km/h</b> (${meanSpeed.toFixed(1)} m/s)</span>`;
    }
    return `<div class="phase-step ${meta.cls}">
      <div class="phase-head"><span class="phase-icon">${meta.icon}</span>
        <b>#${n + 1} ${meta.label}</b>
        <span class="phase-meta">${ph.rows.length} pts · ${fmtSec(dur)} · ${period}${ev ? ` · ⚡${ev} event(s)` : ''}</span>
      </div>
      <div class="phase-stats">
        <span>Δt mean/med/sd: <b>${fmtStat(stD, 's')}</b></span>
        <span>accuracy mean/med/sd: <b>${fmtStat(stA, 'm')}</b></span>
        ${distTxt}
      </div>
    </div>`;
  }).join('');

  const catRows = ['vehicle', 'walking', 'stopped'].map((cat) => {
    const stA = statsOf(catPhaseAcc[cat]);
    const meta = PHASE_CAT[cat];
    return `<tr class="${meta.cls}"><td>${meta.icon} ${meta.label}</td><td>${catPhaseAcc[cat].length}</td><td>${stA ? stA.median.toFixed(1) + ' m' : '—'}</td><td>${stA ? stA.mean.toFixed(1) + ' m' : '—'}</td></tr>`;
  }).join('');
  const withAcc = Object.entries(catPhaseAcc).filter(([, v]) => v.length);
  const corr = withAcc.length >= 2
    ? (() => { const s = withAcc.map(([c, v]) => [PHASE_CAT[c].label, statsOf(v).median]).sort((a, b) => a[1] - b[1]); return `Best accuracy: <b>${s[0][0]}</b> (${s[0][1].toFixed(1)} m) — worst: <b>${s[s.length - 1][0]}</b> (${s[s.length - 1][1].toFixed(1)} m).`; })()
    : 'Not enough phases to correlate category and accuracy.';

  host.innerHTML = `
    <h2>🧭 Phase analysis — raw trace</h2>
    <p class="hint">${pts.length} raw points → ${phases.length} phase(s), chronological. Category from Δt vs the app's interval settings (vehicle ${intervals[0].dt}s · walking ${intervals[1].dt}s · stopped ${intervals[2].dt}s${st.intervalVehicle ? '' : ', defaults — import a backup for the real values'}), sanity-checked by speed; short phases merged into neighbours so phases stay temporally contiguous.</p>
    <div class="card"><h3>Phase-level median accuracy per category</h3>
      <table class="cmp"><tr><th>Category</th><th>Phases</th><th>Median of phase medians</th><th>Mean of phase medians</th></tr>${catRows}</table>
      <p>${corr}</p>
    </div>
    <div class="timeline">${steps}</div>`;
}

/* ---------- backup analysis & comparison ---------- */

const backups = {}; // file name -> parsed backup JSON

/** Derives metrics from a backup that explain FindMe's observed behavior. */
function analyzeBackup(j) {
  const log = j.diagnosticLog || '';
  const lines = log.split('\n');
  const fix = { count: 0, sumMs: 0, maxMs: 0, sumAcc: 0, accCount: 0, byProvider: {} };
  const reused = { count: 0, sumAge: 0, maxAge: 0 };
  let offline = 0, daemon = 0, errors = 0;
  for (const ln of lines) {
    let m = ln.match(/fresh (?:fused )?fix in (\d+) ms, provider=(\w+), accuracy=(-?[\d.]+) m/);
    if (m) {
      const ms = +m[1], prov = m[2], acc = +m[3];
      fix.count++; fix.sumMs += ms; fix.maxMs = Math.max(fix.maxMs, ms);
      if (acc >= 0) { fix.sumAcc += acc; fix.accCount++; }
      fix.byProvider[prov] = (fix.byProvider[prov] || 0) + 1;
      continue;
    }
    m = ln.match(/reused (?:fused )?last known \(age (\d+) s\)|fallback to last known \(age (\d+) s\)/);
    if (m) {
      const age = +(m[1] || m[2]);
      reused.count++; reused.sumAge += age; reused.maxAge = Math.max(reused.maxAge, age);
      continue;
    }
    if (/cycle error \(position queued\)/.test(ln)) offline++;
    if (/daemon: position published/.test(ln)) daemon++;
    if (/error|erreur/i.test(ln)) errors++;
  }
  const events = j.events || [];
  const evByType = {};
  for (const e of events) {
    const t = e.type || e.event || 'unknown';
    evByType[t] = (evByType[t] || 0) + 1;
  }
  const sensorNames = (j.sensors?.names || []).map(s => String(s).toLowerCase());
  const hasAccel = sensorNames.some(s => s.includes('accelerometer') || s.includes('acceleration'));
  const providers = (j.locationProviders || []);
  const gpsOn = providers.some(p => /gps/.test(p.name) && p.enabled);
  const netOn = providers.some(p => /network/.test(p.name) && p.enabled);
  return {
    app: j.app, exportedAt: j.exportedAt, device: j.device || {}, settings: j.settings || {},
    fix, reused, offline, daemon, errors, evByType, eventCount: events.length,
    sensorCount: j.sensors?.count ?? 0, hasAccel, gpsOn, netOn,
  };
}

function fmtMs(x) { return x >= 1000 ? (x / 1000).toFixed(1) + ' s' : Math.round(x) + ' ms'; }

/** Human-readable analysis: what the backup implies for FindMe results. */
/** Switches the main area between Map / Backup analysis / Compare views. */
function showView(v) {
  const mapWrap = $('mapWrap'), rv = $('reportView'), pv = $('phasesView'), cv = $('compareView');
  const bMap = $('viewMap'), bAna = $('viewAnalysis'), bPh = $('viewPhases');
  if (!mapWrap || !rv || !cv) return;
  mapWrap.hidden = v !== 'map';
  rv.hidden = v !== 'analysis';
  if (pv) pv.hidden = v !== 'phases';
  cv.hidden = v !== 'compare';
  bMap && bMap.classList.toggle('on', v === 'map');
  bAna && bAna.classList.toggle('on', v === 'analysis');
  bPh && bPh.classList.toggle('on', v === 'phases');
  if (v === 'map' && map) setTimeout(() => map.invalidateSize(), 50);
}

function setupViewTabs() {
  $('viewMap') && ($('viewMap').onclick = () => showView('map'));
  $('viewAnalysis') && ($('viewAnalysis').onclick = () => showView('analysis'));
  $('viewPhases') && ($('viewPhases').onclick = () => showView('phases'));
}

const kv = (k, v) => `<div><b>${escHtml(k)}</b></div><div>${escHtml(String(v))}</div>`;

function renderAnalysis(name) {
  const j = backups[name];
  const rv = $('reportView');
  if (!j || !rv) return;
  const a = analyzeBackup(j);
  const avgFix = a.fix.count ? a.fix.sumMs / a.fix.count : 0;
  const avgAcc = a.fix.accCount ? a.fix.sumAcc / a.fix.accCount : 0;
  const avgReuse = a.reused.count ? a.reused.sumAge / a.reused.count : 0;
  const reusePct = (a.fix.count + a.reused.count) ? Math.round(100 * a.reused.count / (a.fix.count + a.reused.count)) : 0;
  const implications = [];
  if (avgFix > 5000) implications.push(`Slow fixes (avg ${fmtMs(avgFix)}): the map updates late after each refresh.`);
  if (reusePct > 30) implications.push(`${reusePct}% of positions are reused last-known (avg age ${Math.round(avgReuse)} s): markers can lag behind the real position.`);
  if (avgAcc > 100) implications.push(`Low accuracy (avg ±${Math.round(avgAcc)} m): wide uncertainty circles, noisy trace.`);
  if (!a.gpsOn && a.netOn) implications.push('GPS off: network-only fixes → accuracy of several km at cold start.');
  if (!a.hasAccel) implications.push('No accelerometer: movement detection falls back to GPS speed only → coarser adaptive intervals.');
  if (a.offline > 0) implications.push(`${a.offline} offline cycle(s): positions were queued locally and sent later (possible gaps).`);
  if (a.daemon > 0) implications.push(`${a.daemon} daemon publish(es): recording worked with the app closed.`);
  if (a.errors > 0) implications.push(`${a.errors} error line(s) in the log.`);
  if (a.settings.recordingActive === false) implications.push('Recording was OFF at export time.');
  const provStr = Object.entries(a.fix.byProvider).map(([p, c]) => `${p}: ${c}`).join(', ') || 'none';
  rv.innerHTML = `
    <h2>📋 Backup analysis — ${escHtml(name)}</h2>
    <div class="card"><h3>Device &amp; app</h3><div class="kv">
      ${kv('App', `${a.app?.name || 'FindMe'} ${a.app?.version || '?'} (build ${a.app?.versionCode ?? '?'})`)}
      ${kv('Exported at', a.exportedAt)}
      ${kv('Phone', `${a.device.manufacturer || '?'} ${a.device.model || '?'} — Android ${a.device.android || '?'} (API ${a.device.sdkInt ?? '?'})`)}
      ${kv('Performance', `${a.device.totalRamMb ?? '?'} MB RAM · ${a.device.cores ?? '?'} cores · ${a.sensorCount} sensors · accelerometer ${a.hasAccel ? 'yes' : 'NO'}`)}
      ${kv('Location providers', `GPS ${a.gpsOn ? 'on' : 'OFF'} · network ${a.netOn ? 'on' : 'OFF'}`)}
    </div></div>
    <div class="card"><h3>Measured positions (from the diagnostic log)</h3><div class="kv">
      ${kv('Fresh fixes', `${a.fix.count} — avg latency ${fmtMs(avgFix)} (max ${fmtMs(a.fix.maxMs)}), avg accuracy ±${Math.round(avgAcc)} m`)}
      ${kv('Fix providers', provStr)}
      ${kv('Reused last-known', `${a.reused.count} (avg age ${Math.round(avgReuse)} s, max ${a.reused.maxAge} s)`)}
      ${kv('Offline cycles / daemon / errors', `${a.offline} / ${a.daemon} / ${a.errors}`)}
      ${kv('Events', `${a.eventCount} (${Object.entries(a.evByType).map(([t, c]) => `${t}×${c}`).join(', ') || 'none'})`)}
    </div></div>
    <div class="card"><h3>App settings at export</h3><div class="kv">
      ${kv('Retention', `${a.settings.retentionDays} days`)}
      ${kv('Refresh intervals', `vehicle ${a.settings.intervalVehicle} · walking ${a.settings.intervalWalking} · stopped ${a.settings.intervalStopped}`)}
      ${kv('Recording active', a.settings.recordingActive)}
    </div></div>
    <div class="card implications"><h3>→ What this means for FindMe results</h3><ul>
      ${implications.length ? implications.map(s => `<li>${escHtml(s)}</li>`).join('') : '<li>Nothing abnormal detected.</li>'}
    </ul></div>`;
  showView('analysis');
}

function refreshBackupSelectors() {
  const names = Object.keys(backups);
  for (const id of ['backupSelect', 'refSelect']) {
    const sel = $(id);
    if (!sel) continue;
    sel.innerHTML = names.map(n => `<option>${escHtml(n)}</option>`).join('');
  }
  if (names.length >= 2 && $('refSelect')) $('refSelect').value = names[0]; // first import = reference (dev phone)
  if (names.length && $('backupSelect')) $('backupSelect').value = names[names.length - 1];
}

/** Role of an imported backup in the compare setup: 'reference' or 'compared'. */
function roleOf(name) {
  return name && $('refSelect') && name === $('refSelect').value ? 'reference' : 'compared';
}

/** Displays one imported backup: analysis page + its trace on the map (if any). */
function displayBackup(name, role) {
  if (!backups[name]) return;
  if ($('backupSelect')) $('backupSelect').value = name;
  renderAnalysis(name); // switches to the analysis page
  const j = backups[name];
  const filtered = j.traceFiltered || [], raw = j.traceRaw || [];
  if (filtered.length || raw.length) drawTraceSets({ filtered, raw });
  else clearTrace(); // no trace in this export: map simply stays empty, no crash
  const badge = $('roleBadge');
  if (badge) badge.textContent = `displaying: ${role || roleOf(name)} — ${name}`;
  setStatus(`Displaying ${role || roleOf(name)}: ${name}${filtered.length || raw.length ? ` (trace ${filtered.length}/${raw.length} pts)` : ' (no trace in this export)'}`, 'ok');
}

/** Side-by-side HTML comparison of a backup vs the reference phone (dev phone). */
function renderCompare() {
  const refName = $('refSelect')?.value;
  const cmpName = $('backupSelect')?.value;
  const host = $('compareTable');
  if (!host || !refName || !cmpName || !backups[refName] || !backups[cmpName]) return;
  const r = analyzeBackup(backups[refName]);
  const c = analyzeBackup(backups[cmpName]);
  const avgFix = a => a.fix.count ? a.fix.sumMs / a.fix.count : 0;
  const avgAcc = a => a.fix.accCount ? Math.round(a.fix.sumAcc / a.fix.accCount) : 0;
  const row = (label, rv, cv) => {
    const diff = String(rv) !== String(cv);
    return `<tr><td>${escHtml(label)}</td><td class="${diff ? 'diff' : ''}">${escHtml(String(rv))}</td><td class="${diff ? 'diff' : ''}">${escHtml(String(cv))}</td></tr>`;
  };
  host.innerHTML = `
    <h2>⚖️ Compare: ${escHtml(refName)} (reference) vs ${escHtml(cmpName)}</h2>
    <p class="hint">Cells highlighted in yellow differ between the two phones — these are the likely causes of different FindMe behavior.</p>
    <table class="cmp">
      <tr><th>Metric</th><th>Reference (${escHtml(refName)})</th><th>Compared (${escHtml(cmpName)})</th></tr>
      ${row('App version', r.app?.version, c.app?.version)}
      ${row('Device', `${r.device.manufacturer} ${r.device.model}`, `${c.device.manufacturer} ${c.device.model}`)}
      ${row('Android / API', `${r.device.android}/${r.device.sdkInt}`, `${c.device.android}/${c.device.sdkInt}`)}
      ${row('RAM (MB)', r.device.totalRamMb, c.device.totalRamMb)}
      ${row('CPU cores', r.device.cores, c.device.cores)}
      ${row('Sensors', r.sensorCount, c.sensorCount)}
      ${row('Accelerometer', r.hasAccel, c.hasAccel)}
      ${row('GPS provider on', r.gpsOn, c.gpsOn)}
      ${row('Fresh fixes', r.fix.count, c.fix.count)}
      ${row('Avg fix latency', fmtMs(avgFix(r)), fmtMs(avgFix(c)))}
      ${row('Avg accuracy (m)', avgAcc(r), avgAcc(c))}
      ${row('Reused last-known', r.reused.count, c.reused.count)}
      ${row('Offline cycles', r.offline, c.offline)}
      ${row('Daemon publishes', r.daemon, c.daemon)}
      ${row('Log errors', r.errors, c.errors)}
      ${row('Events', r.eventCount, c.eventCount)}
      ${row('Retention (days)', r.settings.retentionDays, c.settings.retentionDays)}
      ${row('Intervals vehicle/walk/stop', `${r.settings.intervalVehicle}/${r.settings.intervalWalking}/${r.settings.intervalStopped}`, `${c.settings.intervalVehicle}/${c.settings.intervalWalking}/${c.settings.intervalStopped}`)}
    </table>`;
}

/* ---------- misc ---------- */

function setStatus(msg, cls) {
  const s = $('unlockStatus');
  s.textContent = msg;
  s.className = 'status ' + (cls || '');
}

$('unlockBtn').onclick = unlock;
$('refreshBtn').onclick = refreshScan;
$('backupFile').onchange = (e) => { const f = e.target.files[0]; if (f) { noteImport(f); importBackup(f); } };

/* ---------- advanced menu: compare phones ---------- */

$('advCompareBtn').onclick = () => {
  $('comparePickers').hidden = false;
  showView('compare');
  if (Object.keys(backups).length < 2) {
    const ct = $('compareTable');
    if (ct) ct.innerHTML = '<p class="hint">Choose the 2 backup JSON files above (reference = dev phone, compared = other phone).</p>';
  }
};

async function loadCompareFile(input) {
  const f = input.files && input.files[0];
  if (!f) return;
  noteImport(f);
  await importBackup(f);
  if (Object.keys(backups).length >= 2) { refreshBackupSelectors(); renderCompare(); }
}
$('refFile').onchange = (e) => loadCompareFile(e.target);
$('cmpFile').onchange = (e) => loadCompareFile(e.target);
$('viewRefBtn').onclick = () => displayBackup($('refSelect').value, 'reference');
$('viewCmpBtn').onclick = () => displayBackup($('backupSelect').value, 'compared');
setupTabs();
setupViewTabs();
$('backupSelect').onchange = () => { renderAnalysis($('backupSelect').value); renderCompare(); analyzePhases(); };
$('refSelect').onchange = () => renderCompare();
$('followBtn').onclick = () => { followPosition = true; updateFollowBtn(); if (sealedSets && appMode === 'murena') drawTraceSets(sealedSets); };

/* ---------- right dock: trace mode + rejected toggle ---------- */

$('modeFiltered').onclick = () => setViewMode('filtered');
$('modeRaw').onclick = () => setViewMode('raw');
$('rejectedToggle').onclick = () => setRejectedVisible(!rejectedOn);
$('downloadGeojson').onclick = downloadGeojson;

/* ---------- collapsible left/right docks ---------- */

function toggleDock(cls) {
  document.body.classList.toggle(cls);
  setTimeout(() => map.invalidateSize(), 60); // let the map use the freed space
}
$('leftCollapse').onclick = () => toggleDock('left-collapsed');
$('leftTab').onclick = () => toggleDock('left-collapsed');
$('rightCollapse').onclick = () => toggleDock('right-collapsed');
$('rightTab').onclick = () => toggleDock('right-collapsed');

/** Desktop boot: if the OS keychain holds a saved passphrase, sign in automatically. */
async function boot() {
  await refreshScan();
  if (window.electronStore) renderImportHistory();
  if (window.electronSecret) {
    try {
      const r = await window.electronSecret.get();
      if (r && r.available && r.value) {
        $('passphrase').value = r.value;
        $('forgetSecretBtn').hidden = false;
        $('secretHint').hidden = false;
        await unlock(); // auto sign-in from the OS keychain
      }
    } catch (e) { /* fall back to manual sign-in */ }
  }
}

$('forgetSecretBtn').onclick = async () => {
  if (window.electronSecret) await window.electronSecret.clear();
  passphrase = null; // stop auto-redecrypt; the trace stays displayed until reload
  $('passphrase').value = '';
  $('forgetSecretBtn').hidden = true;
  setStatus('Saved account forgotten — the passphrase was removed from the OS keychain.', 'ok');
};

boot();
// Note: startLive() is called by setupTabs() → show('murena'); no separate timer needed here.
