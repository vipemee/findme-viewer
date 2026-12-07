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
let sealedMeta = null;   // raw sealed envelope (may carry device info for the title)
let sealedPathUsed = null;          // path of the keystore.sealed currently decrypted
const sealedCache = {};             // storePath -> { mtime, sets } per-device sealed traces
let passphrase = null;   // entered passphrase (kept in memory only)
let sealedMtime = null;  // mtime of the already-decrypted keystore.sealed
let followPosition = true; // auto-recenter on the latest position (disabled if the user moves the map)
let scanData = null;
let activeStore = null;  // path of the selected folder (solo/… or <groupId>/…)
let davConnected = false; // WebDAV session active (the ONLY data source — no local mirror)
let davRoot = 'FindMe';   // remote root folder under the WebDAV account base
let lastDavCreds = null;  // creds of the current session, kept in MEMORY only until pairing succeeds

/* ---------- scan ---------- */

async function refreshScan() {
  if (!davConnected) {
    scanData = { root: '(not connected)', tree: { name: '', path: '.', type: 'dir', children: [] } };
    $('rootPath').textContent = scanData.root;
    renderTree(scanData.tree);
    renderDeviceSelect();
    hideFolders();
    setStatus('Pair this desktop with your phone (🔗) to connect to your Murena workspace and see the trace.', '');
    return;
  }
  const r = await apiFetch('/api/webdav/scan?path=' + encodeURIComponent(davRoot));
  scanData = await r.json();
  $('rootPath').textContent = scanData.root;
  renderTree(scanData.tree);
  renderDeviceSelect();
  // Automatically re-decrypts the sealed trace if keystore.sealed changed
  // (the Android app re-seals it at each published position).
  // Only in murena live mode — in import mode the displayed trace must stay
  // the imported one, not be replaced by the live refresh.
  if (passphrase && appMode === 'murena') {
    const sealed = findFile(scanData.tree, 'keystore.sealed');
    // With a device selected, showStore() re-decrypts that device's own keystore.sealed below.
    if (sealed && sealed.mtime !== sealedMtime && !activeStore) {
      try {
        sealedSets = traceSets(await unsealKeystore(await fetchFile(sealed.path), passphrase));
        sealedMtime = sealed.mtime;
        sealedPathUsed = sealed.path;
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
    // A "store" = folder containing keystore.sealed / pos.bin / a pos/ subfolder
    // (clickable at any depth: one Murena account can have many devices).
    if ((node.children || []).some((c) => c.name === 'keystore.sealed' || c.name === 'pos.bin' || (c.type === 'dir' && c.name === 'pos'))) {
      label.title = 'Click to show this device on the map';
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

/** Device name for the centered title: device model from the sealed envelope when the app
 * publishes it, else the store folder name. */
function deviceTitle(storePath) {
  const d = sealedMeta && sealedMeta.device;
  const model = d && [d.manufacturer, d.model].filter(Boolean).join(' ');
  return model || (storePath.split('/').pop() || storePath);
}

/** Centered title on top of the main window: current device / imported backup. */
function setDevTitle(t) {
  const el = $('devTitle');
  if (!el) return;
  el.textContent = t || '';
  el.hidden = !t;
}

/** All "store" folders (contain keystore.sealed / pos.bin / pos/) anywhere in the tree. */
function collectStores(node, out = []) {
  if (node.type === 'dir') {
    if ((node.children || []).some((c) => c.name === 'keystore.sealed' || c.name === 'pos.bin' || (c.type === 'dir' && c.name === 'pos'))) out.push(node.path);
    for (const c of node.children || []) collectStores(c, out);
  }
  return out;
}

function renderDeviceSelect() {
  const sel = $('deviceSelect');
  if (!sel || !scanData) return;
  const stores = collectStores(scanData.tree);
  sel.innerHTML = stores.map((s) => `<option value="${escHtml(s)}">${escHtml(s)}</option>`).join('');
  if (activeStore && stores.includes(activeStore)) sel.value = activeStore;
}

function selectStore(p) {
  activeStore = p;
  setDevTitle('🔴 ' + deviceTitle(p));
  const sel = $('deviceSelect');
  if (sel && [...sel.options].some((o) => o.value === p)) sel.value = p;
  document.querySelectorAll('.tree .label.active').forEach((e) => e.classList.remove('active'));
  showStore(p);
}

/* ---------- collect + decrypt ---------- */

async function fetchFile(p) {
  const r = await apiFetch('/api/webdav/file?path=' + encodeURIComponent(p));
  if (!r.ok) throw new Error(p + ' → HTTP ' + r.status);
  return new Uint8Array(await r.arrayBuffer());
}

async function fetchJsonFile(p) {
  const r = await apiFetch('/api/webdav/file?path=' + encodeURIComponent(p));
  if (!r.ok) throw new Error(p + ' → HTTP ' + r.status);
  return r.json();
}

async function showStore(storePath) {
  if (!scanData) return;
  const storeNode = findNode(scanData.tree, storePath);
  if (!storeNode) return;
  // One Murena account can have many devices: each store folder has its own
  // keystore.sealed — decrypt (and cache) the one of the selected device.
  const localSealed = findFile(storeNode, 'keystore.sealed');
  if (passphrase && localSealed) {
    let entry = sealedCache[storePath];
    if (!entry || entry.mtime !== localSealed.mtime) {
      try {
        const env = await unsealKeystore(await fetchFile(localSealed.path), passphrase);
        sealedMeta = env;
        entry = { mtime: localSealed.mtime, sets: traceSets(env) };
        sealedCache[storePath] = entry;
      } catch (e) {
        setStatus(`Unlock failed for ${storePath}: ${e.message}`, 'err');
        return;
      }
    }
    sealedSets = entry.sets;
    sealedPathUsed = localSealed.path;
    drawTraceSets(sealedSets);
    setStatus(`Trace ${sealedSets.filtered.length} pt(s) / raw ${sealedSets.raw.length} pt(s) from ${localSealed.path} — device ${storePath}`, 'ok');
    return;
  }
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
let rejectedCauseMap = new Map(); // raw ts -> { ref: kept point it was compared against, distM }
let rawNavPts = [];          // final (non-provisional) raw points — what ← → steps through in raw mode
let provGroups = new Map();  // final raw point ts -> [provisional fixes of the same acquisition cycle]
let rawIdxOf = new Map();    // rawPtsArr point -> its index in rawPtsArr (GeoJSON data-ridx)

function clearTrace() {
  stopReplay();
  rejectedCauseMap.clear();
  activePhase = -1;
  if (phaseLayer && map) { map.removeLayer(phaseLayer); phaseLayer = null; }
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

/** fetch() for the local /api/* proxy: adds the header the server requires (anti-CSRF / DNS rebinding). */
function apiFetch(url, opts = {}) {
  return fetch(url, { ...opts, headers: { 'X-FindMe-Client': '1', ...(opts.headers || {}) } });
}

/** Formats an ISO-8601 UTC timestamp in the browser's local time (handles UTC+1/+2). */
function fmtTs(ts) {
  const d = new Date(ts);
  if (isNaN(d)) return 'invalid time'; // never echo raw input: it can end up in innerHTML / tooltips
  const utc = d.toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
  return d.toLocaleString(undefined, { hour12: false }) + '  (' + utc + ')';
}

/* ---------- keyboard step-through (← →) over the filtered trace ---------- */

function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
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

/** Points navigable with ← → in the current mode (raw mode steps through final points only). */
function currentStepPts() { return viewMode === 'raw' ? rawNavPts : filteredPtsArr; }

/** Coarse fix received while waiting for the refined one (same acquisition cycle). */
function isProvisional(p) { return !!p.f.properties?.provisional; }

/**
 * Groups provisional raw fixes under the final (non-provisional) point that ends their
 * acquisition cycle: each provisional belongs to the NEXT final point in ts order.
 * Trailing provisionals with no final point attach to the last final one.
 */
function buildRawNav() {
  rawNavPts = [];
  provGroups = new Map();
  rawIdxOf = new Map(rawPtsArr.map((p, i) => [p, i]));
  let pending = [];
  for (const p of rawPtsArr) {
    if (isProvisional(p)) { pending.push(p); continue; }
    rawNavPts.push(p);
    if (pending.length) { provGroups.set(p.ts, pending); pending = []; }
  }
  if (pending.length && rawNavPts.length) {
    const last = rawNavPts[rawNavPts.length - 1].ts;
    provGroups.set(last, (provGroups.get(last) || []).concat(pending));
  }
}

/** Is this raw point absent from the filtered trace (discarded by the filter)? */
function isRejected(p) { return viewMode === 'raw' && !filteredTsSet.has(p.ts); }

/**
 * For each rejected raw point, finds the kept (filtered) point the app compared it against
 * when rejecting it — PositionFilter.accept() compares each fix against the last ACCEPTED
 * point — plus the distance between the two. Both arrays are ts-sorted, so one merge walk.
 */
function computeRejectedCauses() {
  rejectedCauseMap.clear();
  if (!rawPtsArr.length || !filteredPtsArr.length) return;
  let j = -1; // last filtered index with ts <= current raw point's ts
  for (const rp of rawPtsArr) {
    if (filteredTsSet.has(rp.ts)) continue;
    while (j + 1 < filteredPtsArr.length && filteredPtsArr[j + 1].ts <= rp.ts) j++;
    const ref = j >= 0 ? filteredPtsArr[j] : null;
    rejectedCauseMap.set(rp.ts, { ref, distM: ref ? haversineM(ref.lat, ref.lon, rp.lat, rp.lon) : null });
  }
}

/**
 * Rejection cause of a raw point, computed on demand if the precomputed map has no
 * entry (the map is cleared on every clearTrace, e.g. on tab switches). Both arrays
 * are ts-sorted, so scan backwards for the last kept point not after this one.
 * ISO-8601 UTC timestamps compare correctly as plain strings.
 */
function rejectionCause(p) {
  const hit = rejectedCauseMap.get(p.ts);
  if (hit) return hit;
  let ref = null;
  for (let k = filteredPtsArr.length - 1; k >= 0; k--) {
    if (filteredPtsArr[k].ts <= p.ts) { ref = filteredPtsArr[k]; break; }
  }
  const cause = { ref, distM: ref ? haversineM(ref.lat, ref.lon, p.lat, p.lon) : null };
  rejectedCauseMap.set(p.ts, cause);
  return cause;
}

/** Highlights a raw point (map click): switches to raw mode, then steps to it.
 *  Clicking a provisional fix steps to the final point of its acquisition cycle. */
function selectRaw(i) {
  if (!rawPtsArr.length) return;
  if (viewMode !== 'raw') setViewMode('raw');
  const p = rawPtsArr[i];
  let target = p;
  if (isProvisional(p)) {
    for (let k = i + 1; k < rawPtsArr.length; k++) {
      if (!isProvisional(rawPtsArr[k])) { target = rawPtsArr[k]; break; }
    }
    if (target === p && rawNavPts.length) target = rawNavPts[rawNavPts.length - 1];
  }
  const ni = rawNavPts.indexOf(target);
  if (ni >= 0) stepTo(ni);
}

/** Map-click navigation: zoom on the clicked point and stop following the latest position. */
function userStepTo(i) { followPosition = false; updateFollowBtn(); stepTo(i); }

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
    .bindTooltip(`${stepIdx + 1}/${pts.length} — ${fmtTs(p.dts || p.ts)}` + (p.f.properties?.accuracy_m ? ` ±${Math.round(p.f.properties.accuracy_m)} m` : '') + (rejected ? ' — REJECTED' : '') + (viewMode === 'raw' && provGroups.get(p.ts)?.length ? ` (+${provGroups.get(p.ts).length} provisional)` : ''), { direction: 'top' });
  setSelCircle(p); // accuracy circle of the selected point
  document.querySelectorAll('.gj-point.active').forEach((e) => e.classList.remove('active'));
  const attr = viewMode === 'raw' ? 'data-ridx' : 'data-idx';
  const ridx = viewMode === 'raw' ? (rawIdxOf.get(p) ?? stepIdx) : stepIdx;
  const el = document.querySelector(`.gj-point[${attr}="${ridx}"]`);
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
  // Motion type published by the app on this very point (properties.movement)
  let phaseLine = '';
  const mv = props.movement;
  if (mv && PHASE_CAT[mv]) {
    const meta = PHASE_CAT[mv];
    phaseLine = `<div class="pt-phase ${meta.cls}">${meta.icon} motion: ${meta.label}</div>`;
  }
  // Motion validation verdict for this point (derived speed / steps / accuracy vs label)
  let checkLine = '';
  {
    const th = motionThresholds();
    const vd = motionVerdict(p, stepIdx > 0 ? pts[stepIdx - 1] : null, th);
    if (vd.v !== 'unknown') {
      checkLine = `<div class="pt-check ${vd.v}">motion check: <b>${vd.v}</b>${vd.why ? ' — ' + escHtml(vd.why) : ''}</div>`;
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
  // Why a rejected raw point was rejected: the kept point it was compared against + distance
  let rejectLine = '';
  if (rejected) {
    const cause = rejectionCause(p);
    if (cause && cause.ref) {
      const r = cause.ref;
      rejectLine = `<div class="pt-reject">⚠ rejected vs kept point <b>${escHtml(fmtTs(r.dts || r.ts))}</b>` +
        (r.f.properties?.accuracy_m ? ` (±${Math.round(r.f.properties.accuracy_m)} m)` : '') +
        ` — distance <b>${cause.distM >= 1000 ? (cause.distM / 1000).toFixed(2) + ' km' : Math.round(cause.distM) + ' m'}</b></div>`;
    } else {
      rejectLine = '<div class="pt-reject">⚠ rejected — no previous kept point to compare against</div>';
    }
  }
  // Provisional fixes of the same acquisition cycle, shown under their final point
  let provLine = '';
  if (viewMode === 'raw' && !isProvisional(p)) {
    const provs = provGroups.get(p.ts) || [];
    if (provs.length) {
      provLine = `<div class="pt-prov"><b>${provs.length} provisional fix${provs.length > 1 ? 'es' : ''} before this final point:</b>` +
        provs.map((q) =>
          `<div class="pt-prov-item">· ${escHtml(fmtTs(q.dts || q.ts))}` +
          (q.f.properties?.accuracy_m ? ` ±${Math.round(q.f.properties.accuracy_m)} m` : '') +
          ` — ${haversineM(q.lat, q.lon, p.lat, p.lon) >= 1000 ? (haversineM(q.lat, q.lon, p.lat, p.lon) / 1000).toFixed(2) + ' km' : Math.round(haversineM(q.lat, q.lon, p.lat, p.lon)) + ' m'} from final` +
          (isRejected(q) ? ' · rejected' : '') + `</div>`).join('') +
        `</div>`;
    }
  }
  host.innerHTML =
    `<div class="pt-head"><b>${viewMode === 'raw' ? 'Raw' : 'Filtered'} point ${stepIdx + 1}/${pts.length}</b>` +
    `<button id="ptRejectedBtn" class="mini ${rejected ? 'rej' : 'ok'}">${rejected ? '⚠ rejected by filter' : '✔ kept in trace'}</button></div>` +
    phaseLine + checkLine + deltaLine + rejectLine + provLine +
    `<table class="pt"><tr><td>latitude</td><td>${coords[1]}</td></tr><tr><td>longitude</td><td>${coords[0]}</td></tr>${rows.join('')}</table>`;
  const b = $('ptRejectedBtn');
  if (b) b.onclick = () => { if (viewMode === 'raw') setRejectedVisible(!rejectedOn); };
}

/** Switches the ← → navigation (and GeoJSON highlight) between the filtered and raw traces. */
function setViewMode(mode) {
  if (mode === 'raw' && !rawNavPts.length) { setStatus(rawPtsArr.length ? 'No final raw points available (only provisional fixes) for this trace' : 'No raw points available for this trace', 'err'); return; }
  viewMode = mode;
  $('modeFiltered')?.classList.toggle('on', mode === 'filtered');
  $('modeRaw')?.classList.toggle('on', mode === 'raw');
  const rt = $('rejectedToggle');
  if (rt) rt.disabled = mode !== 'raw'; // rejected points only make sense in raw mode
  if (mode === 'filtered') setRejectedVisible(false);
  else { setRejectedVisible(rejectedOn); }
  clearPhase(); // an isolated phase layer (raw points) must not survive a mode switch
  syncModeLayers(); // filtered mode shows only the filtered layer, raw mode only the raw one
  updateGjLabels();
  const pts = currentStepPts();
  if (pts.length) stepTo(pts.length - 1);
}

/** Adds/removes the filtered and raw layers on the map according to the current mode. */
function syncModeLayers() {
  if (!map) return;
  const showFiltered = viewMode === 'filtered';
  if (traceLayer) {
    if (showFiltered && !map.hasLayer(traceLayer)) traceLayer.addTo(map);
    if (!showFiltered && map.hasLayer(traceLayer)) map.removeLayer(traceLayer);
  }
  if (rawLayerRef) {
    if (!showFiltered && !map.hasLayer(rawLayerRef)) rawLayerRef.addTo(map);
    if (showFiltered && map.hasLayer(rawLayerRef)) map.removeLayer(rawLayerRef);
  }
  applyRejectedLayer();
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
  rawNavPts = []; provGroups = new Map(); rawIdxOf = new Map();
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
  showFolders(); // a trace is displayed (paired/unlocked) → the folder section is relevant
  filteredPtsArr = toPtsLocal(sets.filtered);
  rawPtsArr = toPtsLocal(sets.raw || []);
  filteredTsSet = new Set(filteredPtsArr.map((p) => p.ts));
  computeRejectedCauses();
  buildRawNav();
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
      .on('click', () => { followPosition = false; updateFollowBtn(); selectRaw(i); })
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
        .on('click', () => userStepTo(i))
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

  traceLayer = filteredLayer;
  rawLayerRef = rawLayer;
  window._rejectedLayer = rejectedLayer;
  // No layer-control checkboxes: the Filtered/Raw mode buttons in the right dock
  // exclusively show the corresponding layer (syncModeLayers).
  syncModeLayers();
  if ($('downloadGeojson')) $('downloadGeojson').disabled = false;
  const navPts = currentStepPts();
  if (navPts.length) stepTo(navPts.length - 1); // ← → cursor starts on the latest point of the current mode
}

/* ---------- unlock ---------- */

async function unlock(passArg) {
  const pass = passArg || ($('passphrase') && $('passphrase').value);
  if (!pass) return;
  if ($('unlockBtn')) $('unlockBtn').disabled = true;
  try {
    // look for keystore.sealed in the whole tree (solo first)
    const sealed = findFile(scanData.tree, 'keystore.sealed');
    if (!sealed) throw new Error('keystore.sealed not found in ' + scanData.root + ' — export it from the Android app (Settings)');
    const bytes = await fetchFile(sealed.path);
    const env = await unsealKeystore(bytes, pass);
    sealedMeta = env; // envelope may carry device info (device model) for the title
    sealedSets = traceSets(env);
    passphrase = pass;   // in memory only: enables auto-update
    sealedMtime = sealed.mtime;
    sealedPathUsed = sealed.path;
    setStatus(`Unlocked ✔ — trace ${sealedSets.filtered.length} pt(s), raw ${sealedSets.raw.length} pt(s) (${sealed.path})`, 'ok');
    drawTraceSets(sealedSets);
    // Desktop (Electron) only: persist the passphrase in the OS keychain so a
    // reload doesn't ask for it again. Web version: window.electronSecret is
    // undefined and the passphrase stays memory-only.
    if (window.electronSecret) {
      try {
        await window.electronSecret.set(pass);
        if ($('forgetSecretBtn')) $('forgetSecretBtn').hidden = false;
        if ($('secretHint')) $('secretHint').hidden = false;
      } catch (e) { /* OS secret unavailable → memory-only */ }
    }
  } catch (e) {
    setStatus('Unlock failed: ' + e.message, 'err');
  } finally {
    if ($('unlockBtn')) $('unlockBtn').disabled = false;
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
  if (appMode === 'import') setDevTitle(backupTitle(name, j));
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
      await importElectronFile(r);
    };
  });
}

/** Imports a file read by the desktop process ({ name, text }). */
async function importElectronFile(r) {
  let j;
  try { j = JSON.parse(r.text); } catch (e) { setStatus('Import failed: not valid JSON (' + e.message + ')', 'err'); return; }
  if (j && j.app?.name === 'FindMe' && j.exportedAt) await importBackupText(r.name, j);
  else await importGeojsonText(r.name, j);
  renderImportHistory();
}

/* Desktop: the backup picker opens a native dialog in the main process, so the
 * renderer never receives (or needs) a local path. The web version keeps the file input. */
if (window.electronStore) {
  $('backupFile').addEventListener('click', async (e) => {
    e.preventDefault(); // suppress the browser file input
    const r = await window.electronStore.pickImport();
    if (r) await importElectronFile(r);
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
    if (mode === 'murena') {
      setDevTitle(activeStore ? '🔴 ' + deviceTitle(activeStore) : '🔴 murena live');
      startLive();
    } else {
      stopLive(); // import mode: everything displayed concerns the imported file only
      if (lastImported && backups[lastImported]) displayBackup(lastImported, roleOf(lastImported));
      else { setDevTitle('📥 import backup'); const gs = $('geojsonSection'); if (gs) gs.hidden = true; analyzePhases(); setStatus('Import mode — load a backup JSON to display it', ''); }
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
 * Phase analysis of the CURRENT trace (raw = final raw points, filtered = kept points only), using the motion type the app publishes on each
 * point (properties.movement: stopped / walking / vehicle — decided on the phone by
 * MovementStateMachine with hysteresis, so phases are already temporally contiguous).
 * Consecutive points with the same motion type form a phase. Reports per-phase Δt and
 * accuracy stats, and compares phase-level median accuracy across motion types.
 */
const PHASE_CAT = {
  vehicle: { icon: '🚗', label: 'vehicle', cls: 'cat-vehicle' },
  walking: { icon: '🚶', label: 'walking', cls: 'cat-walking' },
  stopped: { icon: '🛑', label: 'stopped', cls: 'cat-stopped' },
  unknown: { icon: '❓', label: 'unknown (no movement property)', cls: '' },
};

let lastPhases = [];   // phases of the raw trace (right-dock timeline + phase isolation)
let phaseLayer = null; // map layer isolating the points of the clicked phase
let activePhase = -1;  // index of the isolated phase, -1 = none

/** Walking/vehicle speed thresholds (m/s) from the current backup settings, app defaults otherwise. */
function motionThresholds() {
  const st = backups[$('backupSelect')?.value]?.settings || {};
  return {
    vehicle: Number(st.vehicleSpeedMps) || 3.0,
    walking: Number(st.walkingSpeedMps) || 0.5,
  };
}

/**
 * App-compatible motion validation for one point, using only properties the app already
 * stamps: derived speed between consecutive points (fallback speed_mps), steps delta,
 * accuracy gate, vs the point's movement label and the walking/vehicle thresholds.
 * Returns { v: 'confirmed'|'suspect'|'contradicted'|'unreliable', why }.
 */
function motionVerdict(p, prev, th) {
  const mv = p.f.properties?.movement;
  if (!mv) return { v: 'unknown', why: 'no movement property' };
  const acc = p.f.properties?.accuracy_m ?? null;
  const prevAcc = prev ? (prev.f.properties?.accuracy_m ?? null) : null;
  const s = typeof p.f.properties?.steps === 'number' ? p.f.properties.steps : null;
  // Step counter is independent of GPS accuracy — decisive checks first
  if (mv === 'stopped' && s != null && s > 0) return { v: 'contradicted', why: `stopped but ${s} step(s) recorded` };
  let v = null;
  if (prev && prev.t && p.t > prev.t) v = haversineM(prev.lat, prev.lon, p.lat, p.lon) / ((p.t - prev.t) / 1000);
  if (v == null && p.f.properties?.speed_mps != null) v = p.f.properties.speed_mps;
  if (v == null) return { v: 'unreliable', why: 'no speed available' };
  if (mv === 'walking' && s != null && s > 0 && v < th.vehicle) return { v: 'confirmed', why: `${s} step(s) corroborate walking` };
  // Accuracy gate: if the accuracy circles overlap, the derived speed is meaningless
  if (prev && acc != null && prevAcc != null) {
    const d = haversineM(prev.lat, prev.lon, p.lat, p.lon);
    if (d < acc + prevAcc) return { v: 'unreliable', why: `accuracy circles overlap (±${Math.round(acc)}+${Math.round(prevAcc)} m > ${Math.round(d)} m)` };
  }
  const kmh = (v * 3.6).toFixed(1);
  switch (mv) {
    case 'stopped':
      return v < th.walking ? { v: 'confirmed' } : { v: 'suspect', why: `stopped but moving at ${kmh} km/h` };
    case 'walking':
      if (v >= th.vehicle) return { v: 'contradicted', why: `walking but ${kmh} km/h ≥ vehicle threshold` };
      return v >= th.walking ? { v: 'confirmed' } : { v: 'suspect', why: `low speed ${kmh} km/h, no steps` };
    case 'vehicle':
      if (v >= th.vehicle) return { v: 'confirmed' };
      return { v: 'suspect', why: `vehicle but only ${kmh} km/h` };
    default:
      return { v: 'unknown', why: 'unknown label ' + mv };
  }
}

function analyzePhases() {
  const host = $('phasesView');
  if (!host) return;
  // Phase analysis follows the selected trace: raw mode → final raw points (provisional
  // fixes excluded); filtered mode → the kept (filtered) points only.
  const pts = viewMode === 'raw' ? (rawNavPts.length ? rawNavPts : rawPtsArr) : filteredPtsArr;
  const traceLabel = viewMode === 'raw' ? 'raw trace (final points, provisional excluded)' : 'filtered trace (kept points only)';
  if (!pts || pts.length < 3) {
    host.innerHTML = `<h2>🧭 Phase analysis — ${traceLabel}</h2><p class="hint">Needs at least 3 points in the ${viewMode} trace — unlock the sealed trace or import a backup containing a trace.</p>`;
    return;
  }

  // Per-point metrics + motion type as published by the app on each point. Points with
  // no movement property (old traces) inherit the motion of the previous phase.
  let prevCat = null;
  const th = motionThresholds();
  const rows = pts.map((p, i) => {
    let dt = 0, speed = 0;
    if (i > 0) {
      const q = pts[i - 1];
      dt = (p.t - q.t) / 1000;
      speed = dt > 0 ? haversineM(q.lat, q.lon, p.lat, p.lon) / dt : 0;
    }
    const mv = p.f.properties?.movement;
    const cat = PHASE_CAT[mv] ? mv : (prevCat || 'unknown');
    prevCat = cat;
    const verdict = motionVerdict(p, i > 0 ? pts[i - 1] : null, th);
    return { p, i, dt, speed, acc: p.f.properties?.accuracy_m ?? null, cat, verdict };
  });

  // Segment into contiguous phases of equal motion type — no merging heuristics needed:
  // the app's state machine already keeps phases temporally contiguous.
  const phases = [];
  for (const r of rows) {
    const last = phases[phases.length - 1];
    if (last && last.cat === r.cat) last.rows.push(r);
    else phases.push({ cat: r.cat, rows: [r] });
  }

  // Tag phases with their time range.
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

  // Per-phase medians of accuracy / speed / sampling interval, aggregated per motion type.
  const catStats = {}; // cat -> { acc: [phase medians], speed: [...], si: [...] }
  const catPush = (cat, stA, stS, stI) => {
    const c = (catStats[cat] = catStats[cat] || { acc: [], speed: [], si: [] });
    if (stA) c.acc.push(stA.median);
    if (stS) c.speed.push(stS.median);
    if (stI) c.si.push(stI.median);
  };
  const steps = phases.map((ph, n) => {
    const dts = ph.rows.slice(1).map((r) => r.dt);
    const accs = ph.rows.map((r) => r.acc);
    const speeds = ph.rows.slice(1).map((r) => r.speed);
    const sis = ph.rows.map((r) => r.p.f.properties?.sampling_interval_ms).filter((v) => typeof v === 'number' && v > 0).map((v) => v / 1000);
    const dur = ph.rows.length > 1 ? (ph.rows[ph.rows.length - 1].p.t - ph.rows[0].p.t) / 1000 : 0;
    const stD = statsOf(dts), stA = statsOf(accs), stS = statsOf(speeds), stI = statsOf(sis);
    catPush(ph.cat, stA, stS, stI);
    const t0 = ph.rows[0].p.t, t1 = ph.rows[ph.rows.length - 1].p.t;
    const ev = evTimes.filter((t) => t >= t0 && t <= t1).length;
    const meta = PHASE_CAT[ph.cat] || { icon: '❓', label: escHtml(ph.cat), cls: '' };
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
        ${(() => { const vs = ph.rows.map((r) => r.verdict.v); const c = vs.filter((x) => x === 'confirmed').length, s = vs.filter((x) => x === 'suspect').length, x = vs.filter((x) => x === 'contradicted').length; return `<span>motion check: <b>${c}/${ph.rows.length} confirmed</b>${s ? `, ${s} suspect` : ''}${x ? `, ${x} contradicted` : ''}</span>`; })()}
        ${distTxt}
      </div>
    </div>`;
  }).join('');

  const catRows = ['vehicle', 'walking', 'stopped', 'unknown'].filter((cat) => phases.some((ph) => ph.cat === cat)).map((cat) => {
    const s = catStats[cat] || { acc: [], speed: [], si: [] };
    const mA = statsOf(s.acc), mS = statsOf(s.speed), mI = statsOf(s.si);
    const meta = PHASE_CAT[cat];
    return `<tr class="${meta.cls}"><td>${meta.icon} ${meta.label}</td><td>${s.acc.length}</td>` +
      `<td>${mA ? mA.median.toFixed(1) + ' m' : '—'}</td>` +
      `<td>${mS ? (mS.median * 3.6).toFixed(1) + ' km/h' : '—'}</td>` +
      `<td>${mI ? mI.median.toFixed(0) + ' s' : '—'}</td></tr>`;
  }).join('');
  const withAcc = Object.entries(catStats).filter(([, v]) => v.acc.length);
  const corr = withAcc.length >= 2
    ? (() => { const s = withAcc.map(([c, v]) => [PHASE_CAT[c].label, statsOf(v.acc).median]).sort((a, b) => a[1] - b[1]); return `Best median accuracy: <b>${s[0][0]}</b> (${s[0][1].toFixed(1)} m) — worst: <b>${s[s.length - 1][0]}</b> (${s[s.length - 1][1].toFixed(1)} m).`; })()
    : 'Not enough phases to correlate motion type and accuracy.';

  host.innerHTML = `
    <h2>🧭 Phase analysis — ${traceLabel}</h2>
    <p class="hint">${pts.length} point(s) of the ${viewMode} trace → ${phases.length} phase(s), chronological. Motion type read from each point's <code>movement</code> property published by the app (stopped / walking / vehicle, decided on the phone with hysteresis); points without it inherit the previous phase's motion; consecutive points with the same motion type form a phase.</p>
    <div class="card"><h3>Medians per motion type (median of phase medians)</h3>
      <table class="cmp"><tr><th>Motion type</th><th>Phases</th><th>median accuracy</th><th>median speed</th><th>median sampling interval (s)</th></tr>${catRows}</table>
      <p>${corr}</p>
    </div>
    <div class="timeline">${steps}</div>`;
  // Clicking a phase in the full view isolates it on the map (same as the right-dock timeline)
  host.querySelectorAll('.phase-step').forEach((el, n) => {
    el.style.cursor = 'pointer';
    el.title = 'Click to isolate this phase on the map';
    el.onclick = () => togglePhase(n);
  });
  renderPhaseTimeline();
}

/**
 * Mini phase timeline in the right dock (below the point info). Clicking a phase
 * isolates its points on the map (togglePhase); clicking it again restores the trace.
 */
function renderPhaseTimeline() {
  const host = $('phaseTimeline');
  if (!host) return;
  if (!lastPhases.length) { host.innerHTML = ''; return; }
  host.innerHTML = '<h3>🧭 Phases <span class="hint">(click to isolate on map)</span></h3>' + lastPhases.map((ph, n) => {
    const meta = PHASE_CAT[ph.cat] || { icon: '❓', label: escHtml(ph.cat), cls: '' };
    const t0 = new Date(ph.t0).toLocaleTimeString(undefined, { hour12: false });
    const t1 = new Date(ph.t1).toLocaleTimeString(undefined, { hour12: false });
    return `<div class="phase-mini ${meta.cls}${activePhase === n ? ' active' : ''}" data-phase="${n}">` +
      `<span class="phase-icon">${meta.icon}</span> <b>#${n + 1} ${meta.label}</b>` +
      `<span class="phase-meta">${ph.rows.length} pts · ${t0}→${t1}</span></div>`;
  }).join('');
  host.querySelectorAll('.phase-mini').forEach((el) => { el.onclick = () => togglePhase(+el.dataset.phase); });
  // Highlight the matching step in the full Phases view as well
  document.querySelectorAll('.phase-step').forEach((el, i) => el.classList.toggle('active', i === activePhase));
}

/** Isolates the points of phase n on the map (hides the mode layers); click again to clear. */
function togglePhase(n) {
  if (!map || activePhase === n) { clearPhase(); return; }
  const ph = lastPhases[n];
  if (!ph) return;
  activePhase = n;
  if (phaseLayer) { map.removeLayer(phaseLayer); phaseLayer = null; }
  phaseLayer = L.layerGroup();
  const latlngs = ph.rows.map((r) => [r.p.lat, r.p.lon]);
  L.polyline(latlngs, { color: '#7c3aed', weight: 5, opacity: 0.85 }).addTo(phaseLayer);
  ph.rows.forEach((r) => {
    L.circleMarker([r.p.lat, r.p.lon], { radius: 6, color: '#7c3aed', fillOpacity: 0.9 })
      .bindTooltip(fmtTs(r.p.dts || r.p.ts), { direction: 'top' })
      .addTo(phaseLayer);
  });
  // Show ONLY this phase's points: hide the current mode layers while it is active.
  if (traceLayer && map.hasLayer(traceLayer)) map.removeLayer(traceLayer);
  if (rawLayerRef && map.hasLayer(rawLayerRef)) map.removeLayer(rawLayerRef);
  if (window._rejectedLayer && map.hasLayer(window._rejectedLayer)) map.removeLayer(window._rejectedLayer);
  phaseLayer.addTo(map);
  map.fitBounds(phaseLayer.getBounds().pad(0.2));
  renderPhaseTimeline();
  renderPhasesView();
  setStatus(`Phase #${n + 1} — only its ${ph.rows.length} point(s) shown on the map (click again to restore)`, 'ok');
}

/** Clears the phase isolation and restores the layers of the current mode. */
function clearPhase() {
  activePhase = -1;
  if (phaseLayer && map) { map.removeLayer(phaseLayer); phaseLayer = null; }
  syncModeLayers();
  renderPhaseTimeline();
  renderPhasesView();
}

/** Phases page: full analysis, or only the selected phase (stats + its points table). */
function renderPhasesView() {
  if (activePhase >= 0 && lastPhases[activePhase]) showPhaseDetail(activePhase);
  else analyzePhases();
}

/** Renders the Phases page for a single phase: its stats + a table of all its points. */
function showPhaseDetail(n) {
  const host = $('phasesView');
  if (!host) return;
  const ph = lastPhases[n];
  if (!ph) { analyzePhases(); return; }
  const meta = PHASE_CAT[ph.cat] || { icon: '❓', label: escHtml(ph.cat), cls: '' };
  const dts = ph.rows.slice(1).map((r) => r.dt);
  const accs = ph.rows.map((r) => r.acc);
  const speeds = ph.rows.slice(1).map((r) => r.speed);
  const sis = ph.rows.map((r) => r.p.f.properties?.sampling_interval_ms).filter((v) => typeof v === 'number' && v > 0).map((v) => v / 1000);
  const dur = ph.rows.length > 1 ? (ph.rows[ph.rows.length - 1].p.t - ph.rows[0].p.t) / 1000 : 0;
  let dist = 0;
  for (let k = 1; k < ph.rows.length; k++) dist += haversineM(ph.rows[k - 1].p.lat, ph.rows[k - 1].p.lon, ph.rows[k].p.lat, ph.rows[k].p.lon);
  const stD = statsOf(dts), stA = statsOf(accs), stS = statsOf(speeds), stI = statsOf(sis);
  const period = `${new Date(ph.t0).toLocaleString(undefined, { hour12: false })} → ${new Date(ph.t1).toLocaleTimeString(undefined, { hour12: false })}`;
  const ptRows = ph.rows.map((r) =>
    `<tr><td style="white-space:nowrap">${escHtml(fmtTs(r.p.dts || r.p.ts))}</td>` +
    `<td>${r.acc != null ? Math.round(r.acc) + ' m' : '—'}</td>` +
    `<td>${r.i > 0 ? (r.speed * 3.6).toFixed(1) + ' km/h' : '—'}</td>` +
    `<td>${r.i > 0 ? r.dt.toFixed(0) + ' s' : '—'}</td>` +
    `<td>${r.p.f.properties?.sampling_interval_ms != null ? (r.p.f.properties.sampling_interval_ms / 1000) + ' s' : '—'}</td>` +
    `<td class="pt-check ${r.verdict.v}">${r.verdict.v}${r.verdict.why ? ' (' + escHtml(r.verdict.why) + ')' : ''}</td>` +
    `<td>${r.p.lat.toFixed(5)}, ${r.p.lon.toFixed(5)}</td></tr>`).join('');
  host.innerHTML = `
    <h2>🧭 Phase #${n + 1} — <span class="${meta.cls}">${meta.icon} ${meta.label}</span></h2>
    <p><button id="phaseResetBtn" class="mini">↺ Reset — show all phases</button></p>
    <div class="card"><h3>Phase stats</h3><div class="kv">
      ${kv('Period', period)}
      ${kv('Points', String(ph.rows.length))}
      ${kv('Duration', fmtSec(dur))}
      ${kv('Distance', dist >= 1000 ? (dist / 1000).toFixed(2) + ' km' : Math.round(dist) + ' m')}
      ${kv('Δt mean/med/sd', fmtStat(stD, 's'))}
      ${kv('accuracy mean/med/sd', fmtStat(stA, 'm'))}
      ${kv('speed median', stS ? (stS.median * 3.6).toFixed(1) + ' km/h' : '—')}
      ${kv('sampling interval median', stI ? stI.median.toFixed(0) + ' s' : '—')}
      ${(() => { const vs = ph.rows.map((r) => r.verdict); const c = vs.filter((v) => v.v === 'confirmed').length, s = vs.filter((v) => v.v === 'suspect').length, x = vs.filter((v) => v.v === 'contradicted').length, u = vs.filter((v) => v.v === 'unreliable').length; const bad = vs.filter((v) => v.v === 'contradicted' || v.v === 'suspect').map((v) => v.why).filter(Boolean); return kv('motion check', `${c}/${ph.rows.length} confirmed${s ? `, ${s} suspect` : ''}${x ? `, ${x} contradicted` : ''}${u ? `, ${u} unreliable` : ''}` + (bad.length ? ' — ' + bad.slice(0, 3).join('; ') : '')); })()}
    </div></div>
    <div class="card"><h3>Points of this phase (${ph.rows.length})</h3>
      <div class="ev-scroll"><table class="cmp">
        <tr><th>datetime</th><th>accuracy</th><th>speed</th><th>Δt</th><th>sampling interval</th><th>motion check</th><th>lat, lon</th></tr>${ptRows}
      </table></div>
    </div>`;
  const rb = $('phaseResetBtn');
  if (rb) rb.onclick = () => clearPhase();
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
  // Chronological event log (date + type + detail) — lets you check that wake-ups and
  // the adaptive motion rate were applied as expected.
  const EV_ICON = { alarm_wake: '⏰', significant_motion: '🌀', movement_state: '🔁', recording: '⏺', refresh: '🔄' };
  // What each event type triggers on the phone (see app: SyncScheduler / receivers).
  // For GPS-triggering events, precision comes from the associated raw points:
  // a point right AFTER the event = the cycle ran; a point just BEFORE and none after
  // = debounced (app logs "significant_motion debounced" when < motion_cycle_min_interval_ms).
  const EV_TRIGGERS = {
    alarm_wake: 'GPS refresh — full cycle',
    manual_refresh: 'GPS refresh — full cycle (on demand)',
    significant_motion: 'GPS refresh — motion cycle (unless debounced)',
    movement_state: 'no GPS — motion label / interval update only',
    recording_on: 'recording only — no GPS',
    recording_off: 'recording only — no GPS',
    recording_gap: 'info only — no trigger',
    pairing_completed: 'info only — no trigger',
    heartbeat: 'no GPS fix — re-publish of the kept position only',
  };
  const trigFor = (t, et, pts) => {
    if (t === 'significant_motion' && et > 0) {
      const after = pts.filter((p) => p.t > et);
      if (after.length) return 'motion cycle ran — GPS point recorded after the event';
      const before = pts.filter((p) => p.t <= et).pop();
      if (before) return `debounced — a cycle ran ${Math.round((et - before.t) / 1000)} s before, no GPS point after`;
      return 'no GPS point recorded (debounced or fix failed)';
    }
    if ((t === 'alarm_wake' || t === 'manual_refresh') && et > 0) {
      return pts.some((p) => p.t > et) ? 'GPS refresh — point recorded after the event' : 'no GPS point recorded after the event';
    }
    return EV_TRIGGERS[t] || Object.entries(EV_TRIGGERS).find(([k]) => t.includes(k))?.[1] || '—';
  };
  // Raw trace points of the backup, to associate events with the points they relate to
  const rawPts = (j.traceRaw || [])
    .map((f) => ({ t: Date.parse(f.properties?.timestamp || '') || 0, ts: f.properties?.timestamp || '', acc: f.properties?.accuracy_m, mv: f.properties?.movement }))
    .filter((p) => p.t > 0)
    .sort((a, b) => a.t - b.t);
  const assocPts = (t) => rawPts.filter((p) => p.t >= t - 60000 && p.t <= t + 300000); // -1 min … +5 min
  const fmtPt = (p) => `${new Date(p.t).toLocaleTimeString(undefined, { hour12: false })}` +
    (p.acc != null ? ` ±${Math.round(p.acc)}m` : '') + (p.mv ? ` ${PHASE_CAT[p.mv]?.icon || ''}` : '');
  const evRows = (j.events || [])
    .slice()
    .sort((x, y) => String(x.ts || x.timestamp || '').localeCompare(String(y.ts || y.timestamp || '')))
    .map((e) => {
      const t = e.type || e.event || 'unknown';
      const icon = Object.entries(EV_ICON).find(([k]) => t.includes(k))?.[1] || '•';
      const et = Date.parse(e.ts || e.timestamp || '') || 0;
      const pts = et > 0 ? assocPts(et) : [];
      const ptsTxt = pts.length
        ? `${pts.length} pt(s): ` + pts.slice(0, 3).map(fmtPt).join(' · ') + (pts.length > 3 ? ' …' : '')
        : (rawPts.length ? '—' : 'no trace in backup');
      return `<tr><td style="white-space:nowrap">${escHtml(fmtTs(e.ts || e.timestamp || ''))}</td>` +
        `<td>${icon} <b>${escHtml(t)}</b></td><td>${escHtml(trigFor(t, et, pts))}</td><td>${escHtml(e.detail || '')}</td>` +
        `<td>${escHtml(ptsTxt)}</td></tr>`;
    })
    .join('');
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
    <div class="card"><h3>Events — date &amp; type (${a.eventCount})</h3>
      <div class="ev-scroll"><table class="cmp">
        <tr><th>Date</th><th>Type</th><th>Triggers</th><th>Detail</th><th>Associated point(s)</th></tr>
        ${evRows || '<tr><td colspan="5">No events in this backup — enable the "events" category in the app export.</td></tr>'}
      </table></div>
    </div>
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

/** Centered top title for an imported backup: json file name + device name. */
function backupTitle(name, j) {
  const d = j?.device || {};
  const dev = [d.manufacturer, d.model].filter(Boolean).join(' ') || (d.model || '');
  return `📥 ${name}` + (dev ? ` — ${dev}` : '');
}

/** Displays one imported backup: analysis page + its trace on the map (if any). */
function displayBackup(name, role) {
  if (!backups[name]) return;
  if (appMode === 'import') setDevTitle(backupTitle(name, backups[name]));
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
  const s = $('unlockStatus') || $('davStatus'); // unlockStatus was removed from the page
  if (!s) return;
  s.textContent = msg;
  s.className = 'status ' + (cls || '');
}

$('unlockBtn') && ($('unlockBtn').onclick = () => unlock());
$('refreshBtn').onclick = refreshScan;
$('backupFile').onchange = (e) => { const f = e.target.files[0]; if (f) importBackup(f); };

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
$('deviceSelect').onchange = (e) => { if (e.target.value) selectStore(e.target.value); };

/* ---------- WebDAV connection (step 1 of the pairing modal) ---------- */

async function doDavConnect(creds) {
  const st = $('davStatus');
  const modalSt = $('pairModalStatus');
  const say = (msg) => { if (st) st.textContent = msg; if (modalSt) modalSt.textContent = msg; };
  say('Connecting…');
  try {
    const server = (creds && creds.server) || ($('davServer') && $('davServer').value.trim()) || 'https://murena.io';
    const login = (creds && creds.login) || ($('davEmail') && $('davEmail').value.trim());
    const password = (creds && creds.password) || ($('davPassword') && $('davPassword').value);
    if (!login || !password) throw new Error('e-mail and app password required');
    const r = await apiFetch('/api/webdav/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ server, login, password }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    davConnected = true;
    davRoot = ((creds && creds.root) || ($('davRoot') && $('davRoot').value.trim()) || 'FindMe').replace(/^\/+|\/+$/g, '');
    if ($('davPassword')) $('davPassword').value = ''; // don't keep it in the DOM
    $('davDisconnectBtn').hidden = false;
    setDevTitle('🌐 ' + login + ' — ' + davRoot);
    say('Connected ✔ — ' + j.base);
    // Persist credentials at CONNECT time (not only after pairing): Electron → OS
    // keychain via safeStorage; plain browser → sessionStorage (survives refresh,
    // cleared when the tab closes). Otherwise a refresh loses the connection.
    lastDavCreds = { server, login, password, root: davRoot };
    const credJson = JSON.stringify(lastDavCreds);
    if (window.electronWebdav) window.electronWebdav.set(credJson).catch(() => {});
    else { try { sessionStorage.setItem('findme.dav', credJson); } catch (e) {} }
    await refreshScan();
    // Folders are NOT displayed yet: only after the pairing completes (renderDoneStep)
    return true;
  } catch (e) {
    say('Connection failed: ' + e.message);
    return false;
  }
}

function showFolders() { const f = $('foldersSection'); if (f) f.hidden = false; }
function hideFolders() { const f = $('foldersSection'); if (f) f.hidden = true; }

/* ---------- pairing modal: step-by-step centered window ----------
 * Steps: 1/ connect to Murena → 2/ connection check (auto) → 3/ QR code (the
 * 6-digit code appears only behind "use the code instead") → 4/ waiting with an
 * animated icon + why we are waiting → success / failure. On cancel or failure the
 * Folders section stays hidden and no FindMe folder is pulled. */

let pairing = null; // { id, code, passphrase, path, phase, published, done, tries, pollTimer }

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const utf8 = (s) => new TextEncoder().encode(s);

async function davFileText(p) {
  const r = await apiFetch('/api/webdav/file?path=' + encodeURIComponent(p));
  if (!r.ok) throw new Error(p + ' → HTTP ' + r.status);
  return r.text();
}
async function davPutFile(p, text) {
  const r = await apiFetch('/api/webdav/file?path=' + encodeURIComponent(p), { method: 'PUT', body: text });
  if (!r.ok) throw new Error('PUT ' + p + ' → HTTP ' + r.status);
}
async function davDeleteFile(p) {
  const r = await apiFetch('/api/webdav/file?path=' + encodeURIComponent(p), { method: 'DELETE' });
  if (!r.ok) throw new Error('DELETE ' + p + ' → HTTP ' + r.status);
}

/** sha256 of the phone identity pub, grouped hex — the "safety number" to compare with the app. */
async function pairingFingerprint(pubB64) {
  const digest = await crypto.subtle.digest('SHA-256', unb64(pubB64));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').replace(/(.{4})/g, '$1 ').trim();
}

function openPairModal() {
  $('pairModal').hidden = false;
  $('pairModalClose').hidden = true;
  $('pairModalCancel').hidden = false;
  setModalBusy(false);
  if (davConnected) startPairSession();
  else renderConnectStep();
}

/** Cancelled → stop polling, delete the pairing file, hide the Folders section AND
 *  log out of Murena (we stay connected only until Cancel or successful pairing), so
 *  reopening "Pair this desktop" starts fresh from step 1 (connect).
 *  Closed after success/failure → just close. */
async function closePairModal(cancelled) {
  if (pairing) { if (pairing.pollTimer) clearInterval(pairing.pollTimer); await cancelPairing(true); }
  $('pairModal').hidden = true;
  if (cancelled) {
    if (!sealedSets) hideFolders(); // canceled before pairing → no folders
    try { await apiFetch('/api/webdav/logout'); } catch (e) {}
    davConnected = false;
    $('davDisconnectBtn').hidden = true;
    $('davStatus').textContent = 'Disconnected.';
  }
}

function renderConnectStep() {
  $('pairModalBody').innerHTML = `
    <p class="pair-step-title">1/ Connect to your Murena account</p>
    <p class="hint">Murena e-mail + <b>app password</b> (Murena → Settings → Security). Used only to
    reach your own workspace over TLS; stored in the OS keychain on this desktop.</p>
    <input type="text" id="davEmail" placeholder="Murena e-mail" autocomplete="off">
    <input type="password" id="davPassword" placeholder="WebDAV app password" autocomplete="off">
    <details><summary class="hint">Advanced (server, root folder)</summary>
      <input type="text" id="davServer" placeholder="https://murena.io" autocomplete="off">
      <input type="text" id="davRoot" placeholder="Remote root folder (default: FindMe)" autocomplete="off">
    </details>
    <p><button id="pairConnectBtn" class="primary">Connect</button></p>
    <span id="pairModalStatus" class="status"></span>`;
  $('pairConnectBtn').onclick = async () => {
    // Capture the fields BEFORE renderCheckStep() replaces the modal body
    const creds = {
      login: ($('davEmail') && $('davEmail').value || '').trim(),
      password: ($('davPassword') && $('davPassword').value) || '',
      server: ($('davServer') && $('davServer').value.trim()) || '',
      root: ($('davRoot') && $('davRoot').value.trim()) || '',
    };
    $('pairConnectBtn').disabled = true; // no clicks while checking
    renderCheckStep();
    const ok = await doDavConnect(creds);
    if (ok) startPairSession(); // 3/ QR code
    else { renderConnectStep(); const s = $('pairModalStatus'); if (s) s.textContent = $('davStatus').textContent; }
  };
}

/** Disables every modal action button except Cancel while a step is busy. */
function setModalBusy(busy) {
  document.querySelectorAll('#pairModal .modal-actions button').forEach((b) => {
    if (b.id !== 'pairModalCancel') b.disabled = busy;
  });
}

function renderCheckStep() {
  setModalBusy(true);
  $('pairModalBody').innerHTML =
    `<p class="pair-step-title">2/ Checking the connection…</p>
     <p><span class="spinner"></span><span class="pair-wait-text">Contacting Murena and reading your workspace…</span></p>`;
}

function startPairSession() {
  if (pairing && pairing.pollTimer) clearInterval(pairing.pollTimer); // never two pollers
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  // 6-digit code from the CSPRNG (uniform enough: 2^32 mod 900000 bias is negligible here).
  const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  pairing = { id, code, passphrase: null, path: `${davRoot}/pairing/${id}.json`, phase: 'wait-key', published: false, done: false, tries: 0, pollTimer: null };
  // Remove any stale keystore.sealed.viewer from an older pairing, so the wait-seal
  // poll below cannot pick it up (it would fail with the new session's passphrase).
  if (scanData) {
    const stale = findFile(scanData.tree, 'keystore.sealed.viewer');
    if (stale) davDeleteFile(stale.path).catch(() => {});
  }
  renderQrStep();
}

function renderQrStep() {
  setModalBusy(false); // the connection check is over: buttons usable again
  $('pairModalBody').innerHTML = `
    <p class="pair-step-title">3/ Scan this QR code with the FindMe app</p>
    <p class="hint">On your phone: <b>FindMe → Settings → “Pair a desktop app…”</b> → scan the code.
    If the app is not connected to Murena yet, it will guide you to connect or create an account.</p>
    <div id="pairQr" style="text-align:center"></div>
    <p style="text-align:center"><button id="pairShowCode" class="mini">use the 6-digit code instead</button></p>
    <p class="pair-code" id="pairCode" hidden></p>
    <input type="text" id="phonePubInput" placeholder="Phone pairing key — only if the app shows one" autocomplete="off">
    <p class="hint" id="phoneFingerprint"></p>
    <p><span class="spinner"></span><span class="pair-wait-text">Waiting for your phone…</span></p>
    <span id="pairModalStatus" class="status"></span>`;
  if (typeof qrcode === 'function') {
    const qr = qrcode(0, 'M');
    qr.addData('findme-pair://' + pairing.id + '?code=' + pairing.code);
    qr.make();
    $('pairQr').innerHTML = qr.createImgTag(4, 8);
  }
  $('pairShowCode').onclick = () => {
    $('pairCode').hidden = false;
    $('pairCode').textContent = pairing.code;
    $('pairShowCode').hidden = true;
  };
  // No "Continue": polling starts immediately, the Cancel button is always available
  pairing.pollTimer = setInterval(pollPairing, 3000);
}

function setWaitText(html) {
  const el = document.querySelector('#pairModalBody .pair-wait-text');
  if (el) el.innerHTML = html;
}

function renderDoneStep() {
  setModalBusy(false);
  $('pairModalCancel').hidden = true;
  $('pairModalClose').hidden = false;
  $('pairModalClose').disabled = false;
  showFolders();
  // Pairing succeeded → NOW persist the WebDAV credentials in the OS keychain,
  // so the next launch can reconnect automatically.
  if (window.electronWebdav && lastDavCreds) {
    window.electronWebdav.set(JSON.stringify(lastDavCreds)).catch(() => {});
  }
  $('pairModalBody').innerHTML =
    `<p class="pair-step-title">✔ Paired!</p>
     <p class="pair-wait-text">Your phone handed a fresh key to this desktop — the trace is now unlocked
     here (key stored in the OS keychain). Compare the fingerprint shown by the app with the one shown
     during pairing.</p>`;
}

function renderFailedStep(msg) {
  if (pairing) cancelPairing(true);
  hideFolders(); // failed → don't pull or display the FindMe folders
  setModalBusy(false);
  $('pairModalCancel').hidden = true;
  $('pairModalClose').hidden = false;
  $('pairModalClose').disabled = false;
  $('pairModalBody').innerHTML =
    `<p class="pair-step-title">✖ Pairing failed</p>
     <p class="pair-wait-text">${escHtml(msg)}</p>
     <p><button id="pairRetryBtn">Retry</button></p>`;
  $('pairRetryBtn').onclick = () => { if (davConnected) startPairSession(); else renderConnectStep(); };
}

/** Cancels pairing: stops polling and deletes the pairing file if it was published. */
async function cancelPairing(silent) {
  if (!pairing) return;
  clearInterval(pairing.pollTimer);
  if (pairing.published) { try { await davDeleteFile(pairing.path); } catch (e) { /* best effort */ } }
  pairing = null;
}

/** Phase 'wait-key': poll for the phone's public key (no timeout — the user may still
 *  be creating the Murena account on the phone). Phase 'wait-seal': poll for
 *  keystore.sealed.viewer (10 min timeout → failure step). */
async function pollPairing() {
  if (!pairing || pairing.done) return;
  pairing.tries++;
  try {
    if (pairing.phase === 'wait-key') {
      let phonePub = (($('phonePubInput') && $('phonePubInput').value) || '').trim(); // manual paste works
      if (!phonePub) {
        try {
          const j = JSON.parse(await davFileText(`${davRoot}/pairing/phone-pub.json`));
          phonePub = (j.pub || '').trim();
        } catch (e) { return; } // not published yet — keep waiting
      }
      await publishPairingFile(phonePub);
      return;
    }
    if (pairing.tries > 200) {
      clearInterval(pairing.pollTimer);
      renderFailedStep('The phone did not complete the pairing after 10 minutes.');
      return;
    }
    if (!pairing.viewerSealedPath) {
      // The phone publishes keystore.sealed.VIEWER only (keystore.sealed itself is no
      // longer published): locate the viewer copy directly, or derive it from any
      // store folder (one containing pos.bin / a pos/ subfolder).
      const viewerSealed = scanData && findFile(scanData.tree, 'keystore.sealed.viewer');
      if (viewerSealed) pairing.viewerSealedPath = viewerSealed.path;
      else {
        const pos = scanData && findFile(scanData.tree, 'pos.bin');
        if (pos) pairing.viewerSealedPath = pos.path.slice(0, -'pos.bin'.length) + 'keystore.sealed.viewer';
        else return; // no device yet — keep waiting
      }
    }
    const r = await apiFetch('/api/webdav/file?path=' + encodeURIComponent(pairing.viewerSealedPath));
    if (r.status === 404) return; // phone has not published yet — keep waiting
    if (!r.ok) return; // transient — keep waiting
    pairing.done = true;
    clearInterval(pairing.pollTimer);
    const bytes = new Uint8Array(await r.arrayBuffer());
    const env = await unsealKeystore(bytes, pairing.passphrase);
    sealedMeta = env;
    sealedSets = traceSets(env);
    passphrase = pairing.passphrase;
    sealedPathUsed = pairing.viewerSealedPath;
    drawTraceSets(sealedSets);
    if (window.electronSecret) { try { await window.electronSecret.set(pairing.passphrase); if ($('forgetSecretBtn')) $('forgetSecretBtn').hidden = false; } catch (e) {} }
    try { await davDeleteFile(pairing.path); } catch (e) { /* the phone already deletes it */ }
    renderDoneStep();
    setStatus('Paired with the FindMe app ✔ — trace unlocked', 'ok');
  } catch (e) {
    if (/HTTP/.test(e.message)) return; // network hiccup: keep polling
    clearInterval(pairing.pollTimer);
    renderFailedStep(e.message);
  }
}

/** Encrypts the fresh passphrase for the phone's public key and publishes the pairing file. */
async function publishPairingFile(phonePub) {
  const fp = $('phoneFingerprint');
  if (fp) fp.textContent = 'Phone fingerprint: ' + (await pairingFingerprint(phonePub)) + ' — compare with the app';
  const passphrase = b64(crypto.getRandomValues(new Uint8Array(32))); // fresh viewer passphrase
  const kp = X25519.generateKeyPair();
  const shared = X25519.sharedKey(kp.privateKey, unb64(phonePub));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const iter = 600000;
  // key = PBKDF2-HMAC-SHA256(shared || code6, salt, iter) — same bytes as the app's PBEKeySpec(ISO-8859-1)
  const keyMat = await crypto.subtle.importKey('raw', new Uint8Array([...shared, ...utf8(pairing.code)]), 'PBKDF2', false, ['deriveKey']);
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter },
    keyMat, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const payload = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, utf8(passphrase));
  const file = {
    v: 1, id: pairing.id, createdAt: Date.now(), ttlSec: 600, iter,
    viewerPub: b64(kp.publicKey), salt: b64(salt), nonce: b64(nonce), payload: b64(payload),
  };
  await davPutFile(pairing.path, JSON.stringify(file));
  pairing.passphrase = passphrase;
  pairing.published = true;
  pairing.phase = 'wait-seal';
  pairing.tries = 0;
  setWaitText('Pairing request sent — waiting for the phone to confirm (enter the 6-digit code there if it asks)…');
}

$('pairBtn').onclick = openPairModal;
$('pairModalCancel').onclick = () => closePairModal(true);
$('pairModalClose').onclick = () => closePairModal(false);
// Esc and a click on the dimmed backdrop dismiss the dialog (Cancel while in progress, Close after).
function dismissPairModal() {
  if ($('pairModal').hidden) return;
  if ($('pairModalClose').hidden) closePairModal(true); else closePairModal(false);
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') dismissPairModal(); });
$('pairModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) dismissPairModal(); });

$('davDisconnectBtn').onclick = async () => {
  await cancelPairing(true); // stop any pending pairing poll
  await apiFetch('/api/webdav/logout');
  davConnected = false;
  lastDavCreds = null;
  $('davDisconnectBtn').hidden = true;
  setDevTitle('🔴 murena live');
  $('davStatus').textContent = 'Disconnected.';
  hideFolders();
  await refreshScan();
};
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

/** Desktop boot: if the OS keychain holds a saved passphrase, sign in automatically;
 * if it holds saved WebDAV credentials, reconnect to the remote workspace automatically. */
async function boot() {
  await refreshScan();
  if (window.electronStore) renderImportHistory();
  if (window.electronSecret) {
    try {
      const r = await window.electronSecret.get();
      if (r && r.available && r.value) {
        if ($('forgetSecretBtn')) $('forgetSecretBtn').hidden = false;
        await unlock(r.value); // auto sign-in from the OS keychain
      }
    } catch (e) { /* fall back to pairing */ }
  }
  if (window.electronWebdav) {
    try {
      const r = await window.electronWebdav.get();
      if (r && r.available && r.value) {
        const c = JSON.parse(r.value);
        if (c && c.login && c.password) {
          await doDavConnect(c); // silent auto-connect from the OS keychain
        }
      }
    } catch (e) { /* manual connect */ }
  } else {
    // Browser fallback: sessionStorage survives a refresh of the same tab.
    try {
      const s = sessionStorage.getItem('findme.dav');
      if (s) {
        const c = JSON.parse(s);
        if (c && c.login && c.password) await doDavConnect(c);
      }
    } catch (e) { /* manual connect */ }
  }
}

$('forgetSecretBtn').onclick = async () => {
  if (window.electronSecret) await window.electronSecret.clear();
  passphrase = null; // stop auto-redecrypt; the trace stays displayed until reload
  if ($('passphrase')) $('passphrase').value = '';
  $('forgetSecretBtn').hidden = true;
  setStatus('Saved account forgotten — the passphrase was removed from the OS keychain.', 'ok');
};

boot();
// Note: startLive() is called by setupTabs() → show('murena'); no separate timer needed here.
