/**
 * HopMap Viewer — UI logic.
 * Reads the user's HopMap/ folder on their Murena workspace (WebDAV, through the local proxy in
 * server.js), opens keystore.sealed.viewer with the passphrase received at pairing (protocol v2,
 * src/pairing.mjs), and displays the trace on an OSM map. Backups exported by the app can also
 * be imported and analysed locally.
 */
import { unsealKeystore, traceSets } from './decrypt.js';
import {
  KIND_REQUEST, KIND_STATUS, WATCH_FILE, STATUS_FILE, LEASE_MS, MIN_WRITE_GAP_MS, POLL_WATCHING_MS, POLL_IDLE_MS,
  sealWatchFile, openWatchFile, buildRequest, newLease, leaseStart, leaseWritten, leaseStop, leaseTick, leaseView, answerFor, pickStatus, watchFix,
} from './watch-request.mjs';
import { fmtClock, fmtSpan } from './clock-text.mjs';
import { evaluateStatus } from './status-report.mjs';
import * as Pair from './pairing.mjs';
import { lastFixIso } from './last-fix.mjs';
import { sortByTime, numberPoints, pointClass, drawnPoints, currentPosition } from './trace-display.mjs';
import { deltaFilesFor, deltaFeatures, combineSets, freshnessWarning, NO_RAW_MESSAGE } from './trace-merge.mjs';
import { addHopTrace as addHopTraceR } from './trace-render.mjs';
import { accuracyByCategory } from './phase-accuracy.mjs';
import { t, setLocale, pickLocale } from './i18n/index.mjs';
import { isCertainlyUnpaired } from './unpair.mjs';

setLocale(pickLocale(typeof navigator !== 'undefined' ? navigator.languages : []));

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

/* The phone app writes everything under this folder of the account (HopMap/solo/<deviceId>/,
 * HopMap/pairing/). Fixed: the phone hard-codes it, so a custom root could only break pairing. */
const DAV_ROOT = 'HopMap';
const SEALED_NAME = Pair.VIEWER_SEALED_NAME; // keystore.sealed.viewer, sealed by the phone for this desktop

let traceLayer = null;   // polyline + markers
let sealedSets = null;   // {filtered, raw} decrypted from keystore.sealed.viewer
let sealedMeta = null;   // decrypted envelope (exportedAt, device info for the title)
const sealedCache = {};  // sealed file path -> { mtime, env, sets } (or { mtime, error })
/* Paired state: the viewer passphrase P (base64url) received from the phone, and the path of the
 * keystore.sealed.viewer it opens. Desktop: kept in the OS keychain; web version: memory only. */
let paired = null;       // { passphrase, sealedPath } | null: the most recently paired phone
/* One key per phone (several phones can share a Murena account): the pairing of a device folder is
 * found by the folder of its keystore.sealed.viewer. `paired` is the latest one (opens first). */
let pairings = [];       // [{ passphrase, sealedPath }]
const pairingFor = (storePath) => pairings.find((x) => dirOf(x.sealedPath) === storePath) || null;
async function savePairings() {
  if (!window.electronSecret) return;
  try { await window.electronSecret.set(JSON.stringify({ v: 3, pairings })); } catch (e) { /* keychain unavailable: memory only */ }
}
let followPosition = true; // auto-recenter on the latest position (disabled if the user moves the map)
let scanData = null;
let activeStore = null;  // folder of the selected device (HopMap/solo/<deviceId>)
let davConnected = false; // WebDAV session active (the ONLY data source — no local mirror)
let lastDavCreds = null;  // creds of the current session, memory only (desktop: also OS keychain)

const dirOf = (p) => p.slice(0, p.lastIndexOf('/'));

/* ---------- scan ---------- */

async function refreshScan() {
  if (!davConnected) {
    scanData = { root: '(not connected)', tree: { name: '', path: '.', type: 'dir', children: [] } };
    $('rootPath').textContent = scanData.root;
    renderTree(scanData.tree);
    renderDeviceSelect();
    hideFolders();
    updatePairHint();
    if (!paired) setStatus('', ''); // the empty-state card on the map says what to do
    return;
  }
  let j;
  try {
    const r = await apiFetch('/api/webdav/scan?path=' + encodeURIComponent(DAV_ROOT));
    j = await r.json().catch(() => ({}));
    if (r.status === 404) j = { root: DAV_ROOT, tree: { name: DAV_ROOT, path: DAV_ROOT, type: 'dir', children: [] } };
    else if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
  } catch (e) {
    setStatus(`Cannot read your workspace (${e.message}). Retrying at the next refresh.`, 'err');
    return;
  }
  scanData = j;
  $('rootPath').textContent = scanData.root;
  renderTree(scanData.tree);
  renderDeviceSelect();
  updatePairHint();
  // Only in murena live mode: in import mode the displayed trace stays the imported one.
  if (appMode !== 'murena' || !paired) return;
  if (!activeStore) activeStore = paired.sealedPath ? dirOf(paired.sealedPath) : null;
  if (activeStore) await showStore(activeStore);
  await refreshOverlays();
}

/** Makes a clickable non-button element reachable by keyboard (Tab, Enter / Space) and announced as a button. */
function makeActionable(el) {
  el.tabIndex = 0;
  el.setAttribute('role', 'button');
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.click(); }
  });
}

function renderTree(node) {
  const el = $('tree');
  el.innerHTML = '';
  el.appendChild(treeNode(node, 0));
}

/** A "store" = one device's folder: it holds keystore.sealed.viewer and/or pos.bin / pos/. */
function isStore(node) {
  return node.type === 'dir' && (node.children || []).some((c) =>
    c.name === SEALED_NAME || c.name === 'pos.bin' || (c.type === 'dir' && c.name === 'pos'));
}

function treeNode(node, depth) {
  const ul = document.createElement('ul');
  const li = document.createElement('li');
  const label = document.createElement('span');
  label.className = 'label';
  if (node.type === 'dir') {
    label.textContent = '📁 ' + node.name;
    li.className = 'dir';
    if (isStore(node)) {
      label.title = 'Click to show this device on the map';
      label.onclick = () => selectStore(node.path);
      makeActionable(label);
    }
  } else {
    li.className = 'file';
    label.textContent = '📄 ' + node.name;
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = ` ${(node.size / 1024).toFixed(1)} KB · ${fmtTs(node.mtime)}`;
    label.appendChild(meta);
    if (node.name === SEALED_NAME) label.insertAdjacentHTML('beforeend', '<span class="badge sealed">sealed for this desktop</span>');
    else if (/\.bin$/.test(node.name)) label.insertAdjacentHTML('beforeend', '<span class="badge enc">MLS</span>');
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

/** All store folders anywhere in the tree. */
function collectStores(node, out = []) {
  if (node.type === 'dir') {
    if (isStore(node)) out.push(node.path);
    for (const c of node.children || []) collectStores(c, out);
  }
  return out;
}

/** Every keystore.sealed.viewer in the tree: [{ path, mtime, ... }]. */
function collectSealed(node, out = []) {
  if (node.type === 'file' && node.name === SEALED_NAME) out.push(node);
  for (const c of node.children || []) collectSealed(c, out);
  return out;
}

function renderDeviceSelect() {
  const sel = $('deviceSelect');
  if (!sel || !scanData) return;
  const stores = collectStores(scanData.tree);
  sel.innerHTML = stores.map((s) => `<option value="${escHtml(s)}">${escHtml(s)}${pairingFor(s) ? '  ✔ paired' : '  (not paired)'}</option>`).join('');
  if (activeStore && stores.includes(activeStore)) sel.value = activeStore;
}

function selectStore(p) {
  activeStore = p;
  hiddenDevices.delete(p); // selecting a phone shows it
  setDevTitle('🐸 ' + deviceTitle(p));
  const sel = $('deviceSelect');
  if (sel && [...sel.options].some((o) => o.value === p)) sel.value = p;
  showStore(p).then(refreshOverlays);
}

/* ---------- collect + decrypt ---------- */

async function fetchFile(p) {
  const r = await apiFetch('/api/webdav/file?path=' + encodeURIComponent(p));
  if (!r.ok) throw new Error(p + ' → HTTP ' + r.status);
  return new Uint8Array(await r.arrayBuffer());
}

const deltaCache = {}; // viewer-delta file path -> { features } | { bad: true } (names are immutable: a name is a cache key)

/** Downloads + unseals the not-yet-cached deltas of this base (V-F8); a missing or failed one is simply retried later. */
async function loadDeltas(files, baseId, passphrase) {
  const todo = files.filter((f) => !deltaCache[f.path]);
  for (let i = 0; i < todo.length; i += 4) {
    await Promise.all(todo.slice(i, i + 4).map(async (f) => {
      try {
        const env = await unsealKeystore(await fetchFile(f.path), passphrase);
        const feats = deltaFeatures(env, baseId);
        deltaCache[f.path] = feats ? { features: feats, exportedAt: env.exportedAt } : { bad: true };
      } catch (e) {
        // network error / file not yet complete: retry at the next refresh. A real decrypt/format error is final.
        if (!/HTTP|fetch|network/i.test(e.message)) deltaCache[f.path] = { bad: true };
      }
    }));
  }
  return files.map((f) => deltaCache[f.path]).filter((d) => d && d.features);
}

/** Opens a keystore.sealed.viewer with the paired passphrase (cached by mtime) and merges its viewer-delta/ files. */
async function openSealed(file, passphrase, storeNode) {
  let entry = sealedCache[file.path];
  if (entry && entry.mtime === file.mtime && entry.passphrase === passphrase) {
    if (entry.error) throw entry.error;
  } else {
    try {
      const env = await unsealKeystore(await fetchFile(file.path), passphrase);
      entry = { mtime: file.mtime, passphrase, env, baseSets: traceSets(env), sets: null, deltaSig: null, deltas: [] };
      entry.sets = entry.baseSets;
      sealedCache[file.path] = entry;
    } catch (e) {
      // Don't re-run PBKDF2 on the same file until it changes (network errors are retried).
      if (!/HTTP/.test(e.message)) sealedCache[file.path] = { mtime: file.mtime, passphrase, error: e };
      throw e;
    }
  }
  // Deltas of this base (absent while the phone setting is off: then nothing changes).
  const baseId = entry.env.baseId;
  const files = deltaFilesFor(storeNode, baseId);
  if (files.length || entry.deltaSig) {
    const sig = files.map((f) => f.path + '|' + f.mtime).join(',');
    if (sig !== entry.deltaSig) {
      try {
        entry.deltas = await loadDeltas(files, baseId, passphrase);
        entry.deltaSig = sig;
        entry.sets = combineSets(entry.baseSets, entry.deltas.map((d) => d.features));
      } catch (e) { /* keep the base as is */ }
    }
  }
  return entry;
}

/** Freshness of the viewer copy: the phone uploads only when something is new, so an old copy is not "phone dead". */
function snapshotText(entry, file, hasStatus = false) {
  const env = entry.env;
  const at = env && env.exportedAt ? fmtTs(env.exportedAt) : fmtTs(file.mtime);
  const baseT = new Date(env && env.exportedAt ? env.exportedAt : file.mtime).getTime();
  const deltaT = Math.max(-Infinity, ...entry.deltas.map((d) => Date.parse(d.exportedAt || '')).filter(Number.isFinite));
  const fromDelta = Number.isFinite(deltaT) && deltaT > baseT;
  const last = fromDelta ? deltaT : baseT;
  const declared = env && Number.isFinite(env.uploadIntervalMs) ? env.uploadIntervalMs : null;
  return `trace as of ${fromDelta ? fmtTs(last) : at}` + (hasStatus ? '' : freshnessWarning({
    lastUpdateMs: last, nowMs: Date.now(), hasBaseId: env && env.baseId != null, fromDelta, declaredIntervalMs: declared }));
}

async function showStore(storePath) {
  if (!scanData) return;
  const storeNode = findNode(scanData.tree, storePath);
  if (!storeNode) return;
  const file = findFile(storeNode, SEALED_NAME);
  if (!paired) {
    setStatus('This desktop is not paired yet: pair it with your phone (🔗) to read the trace.', 'err');
    return;
  }
  const pr = pairingFor(storePath);
  updateDeviceButtons();
  if (!pr) {
    // Another phone of the account that this desktop is not paired with: don't leave the previous phone's trace on screen.
    if (activeStore === storePath) { clearTrace(); sealedSets = null; sealedMeta = null; setDevTitle('🐸 ' + deviceTitle(storePath)); }
    setStatus(`${storePath} is a phone this desktop is not paired with. Use “Pair another phone” (🔗) to add it.`, 'err');
    return;
  }
  if (!file) {
    // The phone deletes keystore.sealed.viewer when it unpairs. Forget it here only if that is certain
    // (folder listed, file not listed, and a direct request answers 404); otherwise say so and retry later.
    const certain = await isCertainlyUnpaired({
      storeListed: true, sealedListed: false,
      probe: async () => (await apiFetch('/api/webdav/file?path=' + encodeURIComponent(storePath + '/' + SEALED_NAME))).status,
    });
    if (certain) { await forgetPhone(storePath, t('unpair.autoForgotten')); return; }
    setStatus(t('unpair.unconfirmed'), 'err');
    return;
  }
  let entry;
  setMapBusy(true);
  try {
    if (!statusCache.has(storePath)) await pollStatus(storePath);
    entry = await openSealed(file, pr.passphrase, storeNode);
  } catch (e) {
    const netErr = /HTTP/.test(e.message);
    setStatus(netErr
        ? `Cannot read the trace of ${storePath}: ${e.message}. Retrying at the next refresh.`
        : 'The saved key no longer opens this phone\'s trace (it was probably paired with another desktop). Use Advanced > "Forget this phone", then pair again (🔗). Not retrying until the file changes.', 'err');
    return;
  } finally { setMapBusy(false); }
  if (activeStore !== storePath || appMode !== 'murena') return; // the user moved on meanwhile
  const changed = sealedSets !== entry.sets;
  sealedMeta = entry.env;
  sealedSets = entry.sets;
  lastNewsMs = newsTimeOf(entry, file);
  deviceInfo.set(storePath, { env: entry.env });
  if (changed || !traceLayer) drawTraceSets(sealedSets); // redraw also after a mode switch cleared the map
  setDevTitle('🐸 ' + deviceTitle(storePath));
  setStatus(`Trace ${sealedSets.filtered.length} pt(s) / ${sealedSets.noRaw ? 'raw stays on the phone' : 'raw ' + sealedSets.raw.length + ' pt(s)'} — ${snapshotText(entry, file, !!statusOf(storePath))}`, 'ok');
  renderStatusBox();
}


/* ---------- several phones at once ----------
 * The selected phone (activeStore) has the full detail: ← → stepping, raw/filtered, phases. Every other
 * paired phone is drawn as an extra layer (its filtered trace, in its own animal and colour). A phone
 * can be hidden from the Phones list; hiding is a view setting, nothing is forgotten. */

const hiddenDevices = new Set();   // device folders hidden on the map
const deviceInfo = new Map();      // folder -> { env } of every phone whose trace was opened
const overlays = new Map();        // folder -> { layer, sets, pts } for the phones other than the selected one

function baseLabel(dir) {
  const d = deviceInfo.get(dir)?.env?.device;
  const model = d && [d.manufacturer, d.model].filter(Boolean).join(' ');
  return model || dir.split('/').pop() || dir;
}

/** Name of a phone; two phones of the same model get the start of their folder id appended. */
function deviceLabel(dir) {
  const b = baseLabel(dir);
  const dup = pairings.some((x) => dirOf(x.sealedPath) !== dir && baseLabel(dirOf(x.sealedPath)) === b);
  return dup ? b + ' · ' + (dir.split('/').pop() || '').slice(0, 4) : b;
}

const mainHidden = () => appMode === 'murena' && !!activeStore && hiddenDevices.has(activeStore);

function removeOverlay(dir) {
  const o = overlays.get(dir);
  if (o && map.hasLayer(o.layer)) map.removeLayer(o.layer);
  overlays.delete(dir);
}
function clearOverlays() { for (const d of [...overlays.keys()]) removeOverlay(d); }

function drawOverlay(dir, sets) {
  const old = overlays.get(dir);
  if (old && map.hasLayer(old.layer)) map.removeLayer(old.layer);
  const pts = toPtsLocal(applyRange(sets).filtered, rangeNumbers(sets.filtered));
  const layer = L.layerGroup();
  if (pts.length) {
    const st = deviceStyle(dir);
    addHopTrace(layer, pts, null, st);
    const cur = currentPosition(pts, showAllPts);
    const last = cur.point;
    L.marker([last.lat, last.lon], { icon: frogIcon(st), keyboard: false })
      .bindPopup(currentMarkerHtml(cur, escHtml(deviceLabel(dir))))
      .addTo(layer);
  }
  overlays.set(dir, { layer, sets, pts });
  if (appMode === 'murena' && !hiddenDevices.has(dir)) layer.addTo(map);
}

function redrawOverlays() { for (const [dir, o] of [...overlays]) drawOverlay(dir, o.sets); }

/** Opens (cached by mtime) and draws the trace of every paired phone except the selected one. */
async function refreshOverlays() {
  if (appMode !== 'murena' || !scanData) return;
  const dirs = new Set(pairings.map((x) => dirOf(x.sealedPath)));
  for (const d of [...overlays.keys()]) if (!dirs.has(d) || d === activeStore) removeOverlay(d);
  for (const pr of pairings) {
    const dir = dirOf(pr.sealedPath);
    if (dir === activeStore) continue;
    const node = findNode(scanData.tree, dir);
    const file = node && findFile(node, SEALED_NAME);
    if (!file) { removeOverlay(dir); continue; }
    try {
      const entry = await openSealed(file, pr.passphrase, node);
      if (appMode !== 'murena' || dir === activeStore) continue; // the user moved on meanwhile
      deviceInfo.set(dir, { env: entry.env });
      if (!overlays.has(dir) || overlays.get(dir).sets !== entry.sets) drawOverlay(dir, entry.sets);
    } catch (e) { /* this phone's key no longer opens its copy: it is simply not drawn; selecting it explains why */ }
  }
  applyVisibility();
}

/** Shows/hides every phone's layers according to hiddenDevices, then redraws the Phones list. */
function applyVisibility() {
  for (const [dir, o] of overlays) {
    const show = appMode === 'murena' && !hiddenDevices.has(dir);
    if (show && !map.hasLayer(o.layer)) o.layer.addTo(map);
    if (!show && map.hasLayer(o.layer)) map.removeLayer(o.layer);
  }
  syncModeLayers();
  for (const l of [stepMarker, selCircle]) {
    if (!l) continue;
    if (mainHidden() && map.hasLayer(l)) map.removeLayer(l);
    else if (!mainHidden() && !map.hasLayer(l)) l.addTo(map);
  }
  renderDeviceList();
}

function setDeviceVisible(dir, on) {
  if (on) hiddenDevices.delete(dir); else hiddenDevices.add(dir);
  applyVisibility();
}

function renderDeviceList() {
  const sec = $('devicesSection'), host = $('deviceList');
  if (!sec || !host) return;
  sec.hidden = !pairings.length;
  const when = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString(undefined, { hour12: false, dateStyle: 'short', timeStyle: 'short' }); };
  host.innerHTML = pairings.map((x) => dirOf(x.sealedPath)).sort().map((dir) => {
    const st = deviceStyle(dir);
    const env = deviceInfo.get(dir)?.env;
    const hidden = hiddenDevices.has(dir);
    const main = dir === activeStore;
    const label = deviceLabel(dir);
    const sub = [main ? 'selected' : '', st.name, env && env.exportedAt ? 'as of ' + when(env.exportedAt) : ''].filter(Boolean).join(' · ');
    return `<li class="dev-row${hidden ? ' off' : ''}${main ? ' main' : ''}" data-dir="${escHtml(dir)}">
      <button class="dev-eye" aria-pressed="${!hidden}" title="${hidden ? 'Show' : 'Hide'} on the map" aria-label="${hidden ? 'Show' : 'Hide'} ${escHtml(label)} on the map">${hidden ? '🙈' : '👁'}</button>
      <button class="dev-pick" title="Select this phone: details, ← → stepping, phases">${frogSvg(st, 30, 27)}<span class="dev-txt"><b>${escHtml(label)}</b><small>${escHtml(sub)}</small></span></button>
    </li>`;
  }).join('');
}

$('deviceList').onclick = (e) => {
  const li = e.target.closest('.dev-row');
  if (!li) return;
  const dir = li.dataset.dir;
  if (e.target.closest('.dev-eye')) setDeviceVisible(dir, hiddenDevices.has(dir));
  else if (e.target.closest('.dev-pick')) selectStore(dir);
};

/** "Loading" overlay on the map while the sealed trace is fetched and decrypted. */
function setMapBusy(on) {
  const el = $('mapBusy');
  if (el) el.hidden = !on;
}

$('fitBtn').onclick = () => {
  const b = L.latLngBounds([]);
  const add = (pts) => { for (const p of pts) b.extend([p.lat, p.lon]); };
  if (!mainHidden()) add(viewMode === 'raw' && rawPtsArr.length ? rawPtsArr : filteredPtsArr);
  for (const [dir, o] of overlays) if (!hiddenDevices.has(dir)) add(o.pts);
  if (b.isValid()) map.fitBounds(b.pad(0.2));
};

function findNode(node, p) {
  if (node.path === p) return node;
  for (const c of node.children || []) {
    const r = findNode(c, p);
    if (r) return r;
  }
  return null;
}

/* ---------- map ---------- */

let noRawOnPhone = false; // the displayed sealed trace has no raw section (phone build F9-3 and later)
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

/* ---------- hop design: lily pads, dashed arcs, frog marker (hopmap/HOPMAP-ICON-CONCEPT.html) ---------- */

/* One look per phone: a different animal silhouette AND colour, so two phones are told apart even
 * without relying on colour (colour-blind users, small markers). Assigned by the phone's rank in the
 * sorted list of paired folders (stable while the set of paired phones does not change). */
const DEVICE_STYLES = [
  { kind: 'frog',     name: 'Frog',      fill: '#3cb371', stroke: '#1d6b42', arc: '#2e8b57', pad: '#5fae7a' },
  { kind: 'toad',     name: 'Toad',      fill: '#d99a2b', stroke: '#8a5a07', arc: '#b9770e', pad: '#e3b95f' },
  { kind: 'tadpole',  name: 'Tadpole',   fill: '#4a90c2', stroke: '#1f5f8b', arc: '#2b6a96', pad: '#82b6da' },
  { kind: 'treefrog', name: 'Tree frog', fill: '#b565d9', stroke: '#6d2f8c', arc: '#8e44ad', pad: '#cb96e2' },
];
const REPLAY_STYLE = { kind: 'frog', fill: '#f2b705', stroke: '#a87b00' };

/** A phone keeps its animal for good: the index is stored with its pairing (keychain) when it is paired. */
function deviceStyle(dir) {
  const pr = pairings.find((x) => dirOf(x.sealedPath) === dir);
  return DEVICE_STYLES[(pr && Number.isInteger(pr.style) ? pr.style : 0) % DEVICE_STYLES.length];
}

/** Gives every pairing without an animal the first free one (older saved pairings get theirs here). */
function assignStyles(list) {
  const used = new Set(list.filter((x) => Number.isInteger(x.style)).map((x) => x.style % DEVICE_STYLES.length));
  for (const x of list) {
    if (Number.isInteger(x.style)) continue;
    let i = 0;
    while (used.has(i) && used.size < DEVICE_STYLES.length) i++;
    x.style = i % DEVICE_STYLES.length;
    used.add(x.style);
  }
}

/** Inner SVG of one animal, drawn in a -18 -14 36 32 box. */
function frogShapes(kind, f, st) {
  const eye = (x, y, r, pr) => `<circle cx="${x}" cy="${y}" r="${r}" fill="#fff"/><circle cx="${x}" cy="${y}" r="${pr}" fill="#111"/>`;
  if (kind === 'toad') {
    return `<ellipse cx="0" cy="5" rx="16" ry="9" fill="${f}" stroke="${st}" stroke-width="2"/>
      <circle cx="-9" cy="-2" r="4.5" fill="${f}" stroke="${st}" stroke-width="2"/><circle cx="9" cy="-2" r="4.5" fill="${f}" stroke="${st}" stroke-width="2"/>
      ${eye(-9, -3, 2, 1)}${eye(9, -3, 2, 1)}
      <circle cx="-5" cy="6" r="1.8" fill="${st}" opacity=".55"/><circle cx="4" cy="8" r="1.8" fill="${st}" opacity=".55"/><circle cx="-11" cy="9" r="1.5" fill="${st}" opacity=".55"/><circle cx="10" cy="5" r="1.5" fill="${st}" opacity=".55"/>`;
  }
  if (kind === 'tadpole') {
    return `<path d="M2 4 Q6 -3 9 4 T 15 4" fill="none" stroke="${st}" stroke-width="4.5" stroke-linecap="round"/>
      <path d="M2 4 Q6 -3 9 4 T 15 4" fill="none" stroke="${f}" stroke-width="2" stroke-linecap="round"/>
      <circle cx="-6" cy="3" r="10" fill="${f}" stroke="${st}" stroke-width="2"/>
      ${eye(-10, -1, 2.8, 1.2)}${eye(-2, -1, 2.8, 1.2)}`;
  }
  if (kind === 'treefrog') {
    return `<ellipse cx="0" cy="5" rx="11" ry="8" fill="${f}" stroke="${st}" stroke-width="2"/>
      <circle cx="-6" cy="-5" r="6" fill="${f}" stroke="${st}" stroke-width="2"/><circle cx="6" cy="-5" r="6" fill="${f}" stroke="${st}" stroke-width="2"/>
      ${eye(-6, -5, 3.2, 1.7)}${eye(6, -5, 3.2, 1.7)}
      <circle cx="-13" cy="12" r="2.6" fill="#fff" fill-opacity=".85" stroke="${st}" stroke-width="1.4"/><circle cx="13" cy="12" r="2.6" fill="#fff" fill-opacity=".85" stroke="${st}" stroke-width="1.4"/>
      <circle cx="-7" cy="14.5" r="2.2" fill="#fff" fill-opacity=".85" stroke="${st}" stroke-width="1.4"/><circle cx="7" cy="14.5" r="2.2" fill="#fff" fill-opacity=".85" stroke="${st}" stroke-width="1.4"/>`;
  }
  return `<ellipse cx="0" cy="4" rx="14" ry="9" fill="${f}" stroke="${st}" stroke-width="2"/>
    <circle cx="-7" cy="-6" r="5" fill="${f}" stroke="${st}" stroke-width="2"/><circle cx="7" cy="-6" r="5" fill="${f}" stroke="${st}" stroke-width="2"/>
    ${eye(-7, -7, 2, 1)}${eye(7, -7, 2, 1)}`;
}

/** Inline SVG of a device's animal (sidebar list, map marker). */
function frogSvg(style, w = 36, h = 32) {
  return `<svg width="${w}" height="${h}" viewBox="-18 -14 36 32" aria-hidden="true">${frogShapes(style.kind, style.fill, style.stroke)}</svg>`;
}

/** The map marker (Leaflet divIcon) for one device style. */
function frogIcon(style = DEVICE_STYLES[0]) {
  return L.divIcon({ className: 'frog-icon', html: frogSvg(style), iconSize: [36, 32], iconAnchor: [18, 24], popupAnchor: [0, -22] });
}

function setFrogHop(marker, on) {
  const el = marker && marker.getElement && marker.getElement();
  if (el) el.classList.toggle('hop', !!on);
}

/** Arc colours when "Colour hops by motion" is on (text-safe colours are not needed here: these are lines). */
const MOTION_COLORS = { stopped: '#c98a0b', walking: '#2e8b57', vehicle: '#2b6a96' };
let colorByMotion = false;

/** V-F3: show the non-GPS (network, fused) and coarse (accuracy above 100 m) points too; hidden by default. */
let showAllPts = false;

/** Tooltip of a pad: its number in the time-sorted trace (same as the phone), time, accuracy, why it looks different. */
function padLabel(p) {
  const props = p.f.properties || {};
  const c = pointClass(p);
  return '#' + p.num + (p.ts ? ' ' + fmtTs(p.dts || p.ts) : '') + (props.accuracy_m ? ` ±${Math.round(props.accuracy_m)} m` : '') +
    (c.nonGps ? ` (${props.provider}, not GPS)` : '') + (c.coarse ? ' (coarse)' : '');
}

/** Draws pts (sorted, numbered) on a layer: hidden points are left out, gaps are not joined, big traces are simplified. */
function addHopTrace(layer, pts, onPadClick, style = DEVICE_STYLES[0], byMotion = false) {
  return addHopTraceR(L, map, layer, drawnPoints(pts, showAllPts), {
    style, byMotion, motionColors: MOTION_COLORS, onPadClick, label: padLabel,
  });
}

/** Popup of the current position: the latest usable point, never a newer coarse one (F8-4). */
function currentMarkerHtml(cur, title) {
  const p = cur.point;
  const acc = p.f.properties?.accuracy_m;
  const ni = cur.newerIgnored;
  return `<b>${title}</b> #${p.num}<br>${seenHtml(p)}` + (acc ? `<br>accuracy ±${Math.round(acc)} m` : '') +
    (ni ? `<br><i>A newer, less precise fix (#${ni.num}, ${fmtTs(ni.dts || ni.ts)}${ni.f.properties?.accuracy_m ? `, ±${Math.round(ni.f.properties.accuracy_m)} m` : ''}) is not shown.</i>` : '');
}

/** First-run state: until a trace is shown, a card on the map says what to do. */
function updateEmptyState() {
  const el = $('emptyState');
  if (el) el.hidden = !(appMode === 'murena' && !traceLayer && !paired);
}

function clearTrace() {
  lastSets = null;
  stopReplay();
  rejectedCauseMap.clear();
  activePhase = -1;
  if (phaseLayer && map) { map.removeLayer(phaseLayer); phaseLayer = null; }
  if (traceLayer) { map.removeLayer(traceLayer); traceLayer = null; }
  if (rawLayerRef) { map.removeLayer(rawLayerRef); rawLayerRef = null; }
  if (window._rejectedLayer) { map.removeLayer(window._rejectedLayer); window._rejectedLayer = null; }
  removeWatchMarker();
  currentFrog = null;
  if (stepMarker) { map.removeLayer(stepMarker); stepMarker = null; }
  if (selCircle) { map.removeLayer(selCircle); selCircle = null; }
  if (window._traceLayerControl) { map.removeControl(window._traceLayerControl); window._traceLayerControl = null; }
  updateEmptyState();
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
  const marker = L.marker([pts[0].lat, pts[0].lon], { icon: frogIcon(REPLAY_STYLE), keyboard: false, zIndexOffset: 500 });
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
  setFrogHop(replay.marker, replay.playing);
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
        setFrogHop(replay.marker, false);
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

/** Token of the local API: from the Electron preload (IPC), else from the page (web version). */
const API_TOKEN = window.hopmapApiToken || (document.querySelector('meta[name="hopmap-token"]') || {}).content || '';

/** fetch() for the local /api/* proxy: adds the headers the server requires (anti-CSRF / DNS rebinding / other local processes). */
function apiFetch(url, opts = {}) {
  return fetch(url, { ...opts, headers: { 'X-HopMap-Client': '1', 'X-HopMap-Token': API_TOKEN, ...(opts.headers || {}) } });
}

/** Formats an ISO-8601 UTC timestamp in the browser's local time (handles UTC+1/+2). */
function fmtTs(ts) {
  const d = new Date(ts);
  if (isNaN(d)) return 'invalid time'; // never echo raw input: it can end up in innerHTML / tooltips
  const utc = d.toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
  return d.toLocaleString(undefined, { hour12: false }) + '  (' + utc + ')';
}

/* ---------- keyboard step-through (← →) over the filtered trace ---------- */

/** Popup lines: last seen + (when the phone sent last_fix_ts) position measured. */
function seenHtml(p) {
  return 'last seen ' + fmtTs(p.dts || p.ts) + (p.fix ? '<br>position measured ' + fmtTs(p.fix) : '');
}

function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function toPtsLocal(features, numOf) {
  // numOf (optional Map feature -> number): keeps the numbers of the whole trace when only a date range is shown (V-F6)
  const pts = sortByTime((features || [])
    .filter((f) => f.geometry && f.geometry.type === 'Point' && Array.isArray(f.geometry.coordinates))
    // dts = displayed datetime: a kept (reused) point shows the replaced fix's datetime
    // (replaced_timestamp) instead of its own stale timestamp.
    .map((f) => {
      // timestamp is ISO-8601 text, but tolerate epoch milliseconds (number) too.
      const raw = f.properties?.timestamp;
      const t = typeof raw === 'number' ? raw : (Date.parse(raw || '') || 0);
      const ts = typeof raw === 'number' ? new Date(raw).toISOString() : String(raw || '');
      const dts = f.properties?.replaced_timestamp || ts;
      // fix = time of the last real GPS fix (heartbeat last_fix_ts), '' on older phones.
      return { f, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1], ts, dts, t, fix: lastFixIso(f.properties) };
    }));
  numberPoints(pts); // 1-based, by time (V-F2, V-F6): the same numbers as the phone
  if (numOf) pts.forEach((p) => { if (numOf.has(p.f)) p.num = numOf.get(p.f); });
  return pts;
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
    .bindTooltip(`#${p.num} —${fmtTs(p.dts || p.ts)}` + (p.f.properties?.accuracy_m ? ` ±${Math.round(p.f.properties.accuracy_m)} m` : '') + (rejected ? ' — REJECTED' : '') + (viewMode === 'raw' && provGroups.get(p.ts)?.length ? ` (+${provGroups.get(p.ts).length} provisional)` : ''), { direction: 'top' });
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
  setStatus(`Point #${p.num} (${stepIdx + 1}/${pts.length}, ${viewMode}) — ${fmtTs(p.dts || p.ts)}` + (p.f.properties?.accuracy_m ? `, accuracy ±${Math.round(p.f.properties.accuracy_m)} m` : '') + (rejected ? ' — rejected by the filter' : ''), rejected ? 'err' : 'ok');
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
  if (p.num) rows.unshift(`<tr><td>number</td><td>#${p.num} (by time, 1-based)</td></tr>`);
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

/** The Raw button explains itself when the phone keeps its raw measurements. */
function updateRawButton() {
  const b = $('modeRaw');
  if (!b) return;
  b.title = noRawOnPhone ? NO_RAW_MESSAGE : '';
  b.style.opacity = noRawOnPhone ? '0.6' : '';
}

/** Switches the ← → navigation (and GeoJSON highlight) between the filtered and raw traces. */
function setViewMode(mode) {
  if (mode === 'raw' && !rawNavPts.length) { setStatus(noRawOnPhone ? NO_RAW_MESSAGE : rawPtsArr.length ? 'No final raw points available (only provisional fixes) for this trace' : 'No raw points available for this trace', 'err'); return; }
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
  const shown = !mainHidden(); // the selected phone can be hidden from the Phones list
  if (traceLayer) {
    if (showFiltered && shown && !map.hasLayer(traceLayer)) traceLayer.addTo(map);
    if ((!showFiltered || !shown) && map.hasLayer(traceLayer)) map.removeLayer(traceLayer);
  }
  if (rawLayerRef) {
    if (!showFiltered && shown && !map.hasLayer(rawLayerRef)) rawLayerRef.addTo(map);
    if ((showFiltered || !shown) && map.hasLayer(rawLayerRef)) map.removeLayer(rawLayerRef);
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
  if (viewMode === 'raw' && rejectedOn && !mainHidden()) { if (!map.hasLayer(layer)) layer.addTo(map); }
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
  a.download = 'hopmap-trace-decrypted.geojson';
  a.click();
  URL.revokeObjectURL(a.href);
  setStatus(`Downloaded hopmap-trace-decrypted.geojson — ${feats.length} filtered + ${rawOnly.length} raw-only point(s), decrypted locally`, 'ok');
}

document.addEventListener('keydown', (e) => {
  if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT' || e.target.isContentEditable)) return;
  if (e.key === 'ArrowRight') { stepTo(stepIdx + 1); e.preventDefault(); }
  else if (e.key === 'ArrowLeft') { stepTo(stepIdx - 1); e.preventDefault(); }
});

function drawFeatures(features) {
  clearTrace();
  filteredPtsArr = toPtsLocal(features);
  noRawOnPhone = false; updateRawButton();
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
  addHopTrace(traceLayer, pts, null, DEVICE_STYLES[0], colorByMotion);
  const cur = currentPosition(pts, showAllPts);
  const last = cur.point;
  const acc = last.f.properties?.accuracy_m;
  const marker = L.marker([last.lat, last.lon], { icon: frogIcon(), keyboard: false }).addTo(traceLayer);
  marker.bindPopup(currentMarkerHtml(cur, 'Current position'));
  if (acc) L.circle([last.lat, last.lon], { radius: acc, color: '#2e8b57', opacity: 0.35, fillOpacity: 0.06 }).addTo(traceLayer);
  traceLayer.addTo(map);
  updateEmptyState();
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

/* Date range (time filter over the displayed trace): null = open end. Applies to the sealed trace and
 * imported backups (drawTraceSets); a plain GeoJSON import is always shown whole. */
let rangeFrom = null, rangeTo = null;
let lastSets = null;      // unfiltered sets of the current display, to redraw when the range changes

function ptTime(f) {
  const raw = f.properties?.timestamp;
  return typeof raw === 'number' ? raw : Date.parse(raw || '');
}

function applyRange(sets) {
  if (rangeFrom == null && rangeTo == null) return sets;
  const keep = (f) => {
    const t = ptTime(f);
    return Number.isFinite(t) && (rangeFrom == null || t >= rangeFrom) && (rangeTo == null || t <= rangeTo);
  };
  return { filtered: sets.filtered.filter(keep), raw: (sets.raw || []).filter(keep) };
}

/** Point numbers of the WHOLE trace (feature -> number) when a date range hides part of it, else null (V-F6). */
function rangeNumbers(allFeatures) {
  if (rangeFrom == null && rangeTo == null) return null;
  return new Map(toPtsLocal(allFeatures).map((p) => [p.f, p.num]));
}

const toLocalInput = (ms) => {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000);
  return d.toISOString().slice(0, 16);
};

function lastTraceTime() {
  const f = lastSets && lastSets.filtered;
  const t = f && f.length ? Math.max(...f.map(ptTime).filter(Number.isFinite)) : NaN;
  return Number.isFinite(t) ? t : null;
}

function setRange(from, to) {
  rangeFrom = from; rangeTo = to;
  $('rangeFrom').value = from == null ? '' : toLocalInput(from);
  $('rangeTo').value = to == null ? '' : toLocalInput(to);
  const span = from != null && to == null && lastTraceTime() != null ? lastTraceTime() - from : null;
  $('range1h').classList.toggle('on', span === 3600000);
  $('range24h').classList.toggle('on', span === 86400000);
  $('rangeAll').classList.toggle('on', from == null && to == null);
  if (lastSets) {
    followPosition = false; updateFollowBtn(); // show the whole selected range, not the last point
    drawTraceSets(lastSets);
  }
  redrawOverlays();
}

$('rangeFrom').onchange = () => { const v = $('rangeFrom').value; setRange(v ? new Date(v).getTime() : null, rangeTo); };
$('rangeTo').onchange = () => { const v = $('rangeTo').value; setRange(rangeFrom, v ? new Date(v).getTime() : null); };
$('range1h').onclick = () => { const t = lastTraceTime(); if (t != null) setRange(t - 3600000, null); };
$('range24h').onclick = () => { const t = lastTraceTime(); if (t != null) setRange(t - 86400000, null); };
$('rangeAll').onclick = () => setRange(null, null);

function drawTraceSets(allSets) {
  const sets = applyRange(allSets);
  const ri = $('rangeInfo');
  if (ri) {
    const active = rangeFrom != null || rangeTo != null;
    ri.hidden = !active;
    if (active) ri.textContent = `${sets.filtered.length} of ${allSets.filtered.length} trace point(s) in this range` +
      (sets.filtered.length ? '' : ': nothing here, widen the range or press All');
  }
  clearTrace();       // also drops lastSets (Forget / mode switch must not keep a trace around)
  lastSets = allSets;
  noRawOnPhone = !!allSets.noRaw;
  updateRawButton();
  showFolders(); // a trace is displayed (paired/unlocked) → the folder section is relevant
  filteredPtsArr = toPtsLocal(sets.filtered, rangeNumbers(allSets.filtered));
  rawPtsArr = toPtsLocal(sets.raw || [], rangeNumbers(allSets.raw || []));
  filteredTsSet = new Set(filteredPtsArr.map((p) => p.ts));
  computeRejectedCauses();
  buildRawNav();
  if (noRawOnPhone && viewMode !== 'filtered') setViewMode('filtered'); // no raw to show: back to the filtered view
stepPts = currentStepPts();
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
    const st = appMode === 'murena' && activeStore ? deviceStyle(activeStore) : DEVICE_STYLES[0];
    addHopTrace(filteredLayer, filteredPts, (p) => userStepTo(filteredPtsArr.indexOf(p)), st, colorByMotion);
    const cur = currentPosition(filteredPts, showAllPts);
    const last = cur.point;
    const acc = last.f.properties?.accuracy_m;
    const marker = L.marker([last.lat, last.lon], { icon: frogIcon(st), keyboard: false }).addTo(filteredLayer);
    marker.bindPopup(currentMarkerHtml(cur, 'Current position'));
    currentFrog = marker;
    if (acc) L.circle([last.lat, last.lon], { radius: acc, color: st.arc, opacity: 0.35, fillOpacity: 0.06 }).addTo(filteredLayer);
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
  updateEmptyState();
  const navPts = currentStepPts();
  if (navPts.length) stepTo(navPts.length - 1); // ← → cursor starts on the latest point of the current mode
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
  const features = j && j.type === 'FeatureCollection' && Array.isArray(j.features) ? j.features
    : j && j.type === 'Feature' ? [j] : [];
  drawFeatures(features);
  setStatus(`${features.length} point(s) imported from ${name}`, features.length ? 'ok' : 'err');
}

/** A backup exported by the app: HopMap, or FindMe (the app's name before 2026-12-07). */
function isAppBackup(j) {
  return !!(j && (j.app?.name === 'HopMap' || j.app?.name === 'FindMe') && j.exportedAt);
}

/**
 * Imports a diagnostic backup exported by the Android app (hopmap-backup-*.json, or
 * findme-backup-*.json from the old app, via the share sheet): renders device, settings,
 * location providers, events and log tail.
 */
async function importBackupText(name, j) {
  if (!isAppBackup(j)) {
    setStatus('Backup import failed: not a HopMap (or FindMe) backup (missing app.name/exportedAt)', 'err');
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
  if (isAppBackup(j)) await importBackupText(file.name, j);
  else await importGeojsonText(file.name, j); // plaintext GeoJSON trace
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
  if (isAppBackup(j)) await importBackupText(r.name, j);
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
    clearOverlays();
    appMode = mode;
    ti.classList.toggle('on', mode === 'import');
    tm.classList.toggle('on', mode === 'murena');
    vi.hidden = mode !== 'import';
    vm.hidden = mode !== 'murena';
    // Mode badge in the right dock: murena live or the imported file name
    const badge = $('modeBadge');
    if (badge) {
      if (mode === 'murena') {
        badge.textContent = '🐸 murena live';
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
      setDevTitle(activeStore ? '🐸 ' + deviceTitle(activeStore) : '🐸 murena live');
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

  const accByCat = accuracyByCategory(phases.map((ph) => ({ cat: ph.cat, accs: ph.rows.map((r) => r.acc) })));
  const catRows = ['vehicle', 'walking', 'stopped', 'unknown'].filter((cat) => phases.some((ph) => ph.cat === cat)).map((cat) => {
    const s = catStats[cat] || { acc: [], speed: [], si: [] };
    const mA = statsOf(s.acc), mS = statsOf(s.speed), mI = statsOf(s.si);
    const meta = PHASE_CAT[cat];
    return `<tr class="${meta.cls}"><td>${meta.icon} ${meta.label}</td><td>${s.acc.length}</td>` +
      `<td>${mA ? mA.median.toFixed(1) + ' m' : '—'}</td>` +
      `<td>${accByCat[cat] ? accByCat[cat].pooled.toFixed(1) + ' m (phases ' + accByCat[cat].min.toFixed(1) + '–' + accByCat[cat].max.toFixed(1) + ' m)' : '—'}</td>` +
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
      <table class="cmp"><tr><th>Motion type</th><th>Phases</th><th>median accuracy (of phases)</th><th>median accuracy (all points; phase range)</th><th>median speed</th><th>median sampling interval (s)</th></tr>${catRows}</table>
      <p>${corr}</p>
    </div>
    <div class="timeline">${steps}</div>`;
  // Clicking a phase in the full view isolates it on the map (same as the right-dock timeline)
  host.querySelectorAll('.phase-step').forEach((el, n) => {
    el.style.cursor = 'pointer';
    el.title = 'Click to isolate this phase on the map';
    el.onclick = () => togglePhase(n);
    makeActionable(el);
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
  host.querySelectorAll('.phase-mini').forEach((el) => { el.onclick = () => togglePhase(+el.dataset.phase); makeActionable(el); });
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

/** Derives metrics from a backup that explain the app's observed behavior. */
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

/** Human-readable analysis: what the backup implies for the app's results. */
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
      ${kv('App', `${a.app?.name || 'HopMap'} ${a.app?.version || '?'} (build ${a.app?.versionCode ?? '?'})`)}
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
    <div class="card implications"><h3>→ What this means for HopMap results</h3><ul>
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
    <p class="hint">Cells highlighted in yellow differ between the two phones — these are the likely causes of different HopMap behavior.</p>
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
  const s = $('davStatus');
  if (!s) return;
  s.textContent = msg;
  s.className = 'status ' + (cls || '');
}

$('refreshBtn').onclick = () => { forcePoll = true; refreshScan(); };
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

/** Logs in to the Murena WebDAV account. Desktop: the login is kept in the OS keychain
 *  (safeStorage) so a relaunch reconnects; web version: memory only (never sessionStorage). */
async function doDavConnect(creds, { persist = true } = {}) {
  const st = $('davStatus');
  const say = (msg) => {
    if (st) st.textContent = msg;
    const modalSt = $('pairModalStatus');
    if (modalSt) modalSt.textContent = msg;
  };
  say('Connecting…');
  try {
    const server = (creds.server || 'https://murena.io').trim();
    const login = (creds.login || '').trim();
    const password = creds.password || '';
    if (!login || !password) throw new Error('e-mail and app password required');
    const r = await apiFetch('/api/webdav/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ server, login, password }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(friendlyDavError(r.status, j.error));
    davConnected = true;
    lastDavCreds = { server, login, password };
    $('davDisconnectBtn').hidden = false;
    say('Connected ✔ — ' + login);
    if (persist && window.electronWebdav) await window.electronWebdav.set(JSON.stringify(lastDavCreds)).catch(() => {});
    updateForgetBtn();
    await refreshScan();
    if (paired) showFolders(); // before pairing completes, folders stay hidden
    return true;
  } catch (e) {
    say('Connection failed: ' + e.message);
    return false;
  }
}

function friendlyDavError(status, err) {
  if (status === 401) return 'Murena refused the e-mail / app password (wrong, or the app password was revoked). Create a new app password in Murena → Settings → Security.';
  if (status === 502) return 'Murena could not be reached (' + (err || 'network error') + '). Check your connection and retry.';
  return err || 'HTTP ' + status;
}

function showFolders() { const f = $('foldersSection'); if (f) f.hidden = false; }
function hideFolders() { const f = $('foldersSection'); if (f) f.hidden = true; }

function updateDeviceButtons() {
  const b = $('forgetDeviceBtn');
  if (b) b.hidden = !(activeStore && pairingFor(activeStore));
}

/** "Not paired" warning: without pairing, this desktop cannot locate a lost phone. */
function updatePairHint() {
  const h = $('pairHint');
  if (h) h.hidden = !!paired;
  updateEmptyState();
  updateDeviceButtons();
  renderDeviceList();
  const b = $('pairBtn');
  if (b) b.textContent = paired ? '🔗 Pair another phone' : '🔗 Pair this desktop with my phone';
}

function updateForgetBtn() {
  const b = $('forgetSecretBtn');
  if (b) b.hidden = !(window.electronSecret && (paired || lastDavCreds));
}

async function davDeleteFile(p) {
  const r = await apiFetch('/api/webdav/file?path=' + encodeURIComponent(p), { method: 'DELETE' });
  if (!r.ok && r.status !== 404) throw new Error('DELETE ' + p + ' → HTTP ' + r.status);
}

/* ---------- pairing v2 (HopMap docs/PAIRING-V2.md), centered modal ----------
 * 1/ connect to Murena → 2/ connection check → 3/ QR code (viewer key + secret + expiry; the phone
 * reads it with its own scanner, the server never sees it) → poll HopMap/pairing/<id>.resp.json →
 * 4/ both screens show the same 6-digit code; the phone seals keystore.sealed.viewer only after the
 * user taps "Matches" → the viewer finds it, opens it with P, keeps P in the OS keychain. */

const PAIR_TTL_SEC = 540;            // QR lifetime; the phone refuses more than its max (600 s by default)
const PAIR_POLL_MS = 3000;
const SEAL_WAIT_MS = 10 * 60 * 1000; // after the codes are shown, wait this long for the phone

let pairing = null; // { sess, respPath, phase: 'wait-resp'|'wait-seal', timer, busy, sas, passphrase, tried, sealDeadline }

function openPairModal() {
  lastFocus = document.activeElement;
  $('pairModal').hidden = false;
  $('pairModalClose').hidden = true;
  $('pairModalCancel').hidden = false;
  setModalBusy(false);
  if (davConnected) startPairSession();
  else renderConnectStep();
  focusModal();
}

/** Cancel (in progress) or Close (after success / failure). Cancelling a first pairing also
 *  logs out of Murena and forgets the login, so nothing stays connected for an unpaired desktop. */
async function closePairModal(cancelled) {
  stopPairing();
  $('pairModal').hidden = true;
  if (lastFocus && lastFocus.focus) lastFocus.focus();
  if (cancelled && !paired) {
    hideFolders();
    try { await apiFetch('/api/webdav/logout'); } catch (e) { /* ignore */ }
    davConnected = false;
    lastDavCreds = null;
    if (window.electronWebdav) window.electronWebdav.clear().catch(() => {});
    $('davDisconnectBtn').hidden = true;
    $('davStatus').textContent = 'Disconnected.';
    updateForgetBtn();
  }
}

function renderConnectStep(prefill = {}) {
  $('pairModalBody').innerHTML = `
    <p class="pair-step-title">Step 1 of 4 — Connect to your Murena account</p>
    <p class="hint">Murena e-mail + <b>app password</b> (Murena → Settings → Security). Used only to
    reach your own workspace over TLS${window.electronWebdav ? '; kept in this computer’s keychain' : '; kept in memory only'}.</p>
    <input type="text" id="davEmail" placeholder="Murena e-mail" autocomplete="username" aria-label="Murena e-mail">
    <input type="password" id="davPassword" placeholder="App password" autocomplete="off" aria-label="Murena app password">
    <details><summary class="hint">Advanced: another Nextcloud server</summary>
      <input type="text" id="davServer" placeholder="https://murena.io" autocomplete="off" aria-label="Server URL">
    </details>
    <p><button id="pairConnectBtn" class="primary">Connect</button></p>
    <span id="pairModalStatus" class="status" role="status"></span>`;
  $('davEmail').value = prefill.login || '';
  $('davServer').value = prefill.server && prefill.server !== 'https://murena.io' ? prefill.server : '';
  if (prefill.error) $('pairModalStatus').textContent = prefill.error;
  const go = async () => {
    // Read the fields BEFORE renderCheckStep() replaces the modal body.
    const creds = {
      login: $('davEmail').value.trim(),
      password: $('davPassword').value,
      server: $('davServer').value.trim(),
    };
    $('pairConnectBtn').disabled = true;
    renderCheckStep();
    const ok = await doDavConnect(creds);
    if ($('pairModal').hidden) return; // cancelled meanwhile
    if (ok) startPairSession();
    else renderConnectStep({ login: creds.login, server: creds.server, error: $('davStatus').textContent });
  };
  $('pairConnectBtn').onclick = go;
  $('davPassword').addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  (prefill.login ? $('davPassword') : $('davEmail')).focus();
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
    `<p class="pair-step-title">Step 2 of 4 — Checking the connection…</p>
     <p><span class="spinner"></span><span class="pair-wait-text">Contacting Murena and reading your workspace…</span></p>
     <span id="pairModalStatus" class="status" role="status"></span>`;
}

let pairStartSeq = 0;
async function startPairSession() {
  stopPairing(); // never two sessions / pollers
  const seq = ++pairStartSeq;
  const sess = await Pair.newSession({ ttlSec: PAIR_TTL_SEC });
  if (seq !== pairStartSeq) { Pair.wipeSession(sess); return; } // cancelled or restarted while the key was made
  pairing = { sess, respPath: Pair.responsePath(DAV_ROOT, sess), phase: 'wait-resp', timer: null, busy: false, tried: new Map() };
  renderQrStep(pairing);
  pairing.timer = setInterval(pollPairing, PAIR_POLL_MS);
}

/** Ends the session: stops polling, wipes the secrets, removes the response file if any. */
function stopPairing() {
  const pr = pairing;
  if (!pr) return;
  pairing = null;
  clearInterval(pr.timer);
  Pair.wipeSession(pr.sess);
  pr.passphrase = null;
  if (davConnected) davDeleteFile(pr.respPath).catch(() => { /* best effort: the phone deletes it too */ });
}

function renderQrStep(pr) {
  setModalBusy(false);
  $('pairModalBody').innerHTML = `
    <p class="pair-step-title">Step 3 of 4 — Scan this QR code with your phone</p>
    <p class="hint">On your phone: <b>HopMap → Settings → “Pair a desktop app…” → Scan</b>.
    Use the scanner inside HopMap (not the camera app). The phone must be signed in to the same
    Murena account.</p>
    <div id="pairQr" class="pair-qr" role="img" aria-label="Pairing QR code"></div>
    <p class="hint center" id="pairExpiry"></p>
    <p><span class="spinner"></span><span class="pair-wait-text">Waiting for your phone…</span></p>
    <span id="pairModalStatus" class="status" role="status"></span>`;
  if (typeof qrcode === 'function') {
    const qr = qrcode(0, 'M');
    qr.addData(pr.sess.qr); // contains a secret: never logged, never sent anywhere
    qr.make();
    $('pairQr').innerHTML = qr.createImgTag(4, 8);
  }
  updateQrCountdown(pr);
}

function updateQrCountdown(pr) {
  const el = $('pairExpiry');
  if (!el || pr.phase !== 'wait-resp') return;
  const left = Math.max(0, pr.sess.exp - Math.floor(Date.now() / 1000));
  el.textContent = t('pair.countdown', { time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` });
}

function renderSasStep(pr) {
  $('pairModalBody').innerHTML = `
    <p class="pair-step-title">Step 4 of 4 — Compare the codes</p>
    <p>Check that your phone shows the same code:</p>
    <p class="pair-code" id="pairSas">${escHtml(pr.sas)}</p>
    <p class="hint">Same code → tap <b>Matches</b> on the phone.<br>
    Different code → tap <b>Doesn’t match</b> on the phone, then <b>Codes differ</b> here: another
    phone may have scanned your QR code. Nothing is shared until you confirm on the phone.</p>
    <p class="center"><button id="pairSasMismatch" class="mini">✖ Codes differ</button></p>
    <p><span class="spinner"></span><span class="pair-wait-text">Waiting for your phone to publish the trace for this desktop…</span></p>
    <span id="pairModalStatus" class="status" role="status"></span>`;
  $('pairSasMismatch').onclick = () => renderFailedStep(
    'Pairing stopped: the codes did not match. Nothing was shared with this desktop. Start again and make sure your own phone scans the QR code.');
}

function renderDoneStep() {
  setModalBusy(false);
  $('pairModalCancel').hidden = true;
  $('pairModalClose').hidden = false;
  $('pairModalClose').disabled = false;
  showFolders();
  const keep = window.electronSecret
    ? 'The key is kept in this computer’s keychain, so the trace opens again after a restart.'
    : 'Web version: the key is kept in memory only. Reloading the page means pairing again (the desktop app keeps it in the OS keychain).';
  $('pairModalBody').innerHTML =
    `<p class="pair-step-title">✔ Paired</p>
     <p class="pair-wait-text">Your phone sealed its trace for this desktop. The phone refreshes this copy
     regularly (HopMap → Settings → viewer re-seal interval). ${keep}</p>`;
  $('pairModalClose').focus();
}

function renderFailedStep(msg) {
  stopPairing();
  if (!paired) hideFolders();
  setModalBusy(false);
  $('pairModalCancel').hidden = true;
  $('pairModalClose').hidden = false;
  $('pairModalClose').disabled = false;
  $('pairModalBody').innerHTML =
    `<p class="pair-step-title">✖ Pairing failed</p>
     <p class="pair-wait-text">${escHtml(msg)}</p>
     <p><button id="pairRetryBtn">Try again</button></p>`;
  $('pairRetryBtn').onclick = () => {
    $('pairModalCancel').hidden = false;
    $('pairModalClose').hidden = true;
    if (davConnected) startPairSession(); else renderConnectStep(lastDavCreds || {});
  };
  $('pairRetryBtn').focus();
}

async function pollPairing() {
  const pr = pairing;
  if (!pr || pr.busy) return;
  pr.busy = true;
  try {
    if (pr.phase === 'wait-resp') await pollResponse(pr);
    else await pollSealed(pr);
  } catch (e) {
    if (pairing === pr) renderFailedStep(e.message);
  } finally {
    pr.busy = false;
  }
}

/** Remembers how far this PC's clock is from the WebDAV server's (Date header, seconds resolution). */
function noteServerClock(pr, r) {
  const t = Date.parse(r.headers.get('X-Dav-Date') || '');
  if (!isNaN(t)) pr.skewMs = Date.now() - t;
}

/** Hint text when this PC's clock differs from the server's by more than a minute, else ''. */
function clockSkewHint(skewMs) {
  if (typeof skewMs !== 'number' || Math.abs(skewMs) < 60000) return '';
  const min = Math.round(Math.abs(skewMs) / 60000);
  return t(skewMs > 0 ? 'pair.err.clockAhead' : 'pair.err.clockBehind', { minutes: min });
}

/** Phase 1: wait for HopMap/pairing/<id>.resp.json until the QR expires. */
async function pollResponse(pr) {
  updateQrCountdown(pr);
  if (Date.now() / 1000 > pr.sess.exp) {
    // One last request: the server's Date header tells whether this PC's clock is the reason.
    try { noteServerClock(pr, await apiFetch('/api/webdav/file?path=' + encodeURIComponent(pr.respPath))); } catch (e) { /* offline: no hint */ }
    const skew = clockSkewHint(pr.skewMs);
    throw new Error((skew ? skew + ' ' : '') + t('pair.err.expired'));
  }
  let r;
  try { r = await apiFetch('/api/webdav/file?path=' + encodeURIComponent(pr.respPath)); } catch (e) { return; }
  noteServerClock(pr, r);
  if (pairing !== pr || !r.ok) return; // 404: not answered yet; 423/502: transient
  const text = await r.text();
  let resp;
  try { resp = JSON.parse(text); } catch (e) { throw new Error(t('pair.err.unreadable')); }
  const opened = await Pair.openResponse(pr.sess, resp); // throws on any mismatch: never retried with another file
  if (pairing !== pr) { opened.p.fill(0); return; }
  opened.p.fill(0);
  Pair.wipeSession(pr.sess); // vk private key and s are no longer needed
  pr.passphrase = opened.passphrase;
  pr.sas = opened.sas;
  pr.phase = 'wait-seal';
  pr.sealDeadline = Date.now() + SEAL_WAIT_MS;
  davDeleteFile(pr.respPath).catch(() => {});
  renderSasStep(pr);
}

/** Phase 2: wait for a keystore.sealed.viewer under HopMap/solo/ that opens with P. Each file
 *  version is tried once, so another device's (or an older) copy costs one failed attempt. */
async function pollSealed(pr) {
  if (Date.now() > pr.sealDeadline) {
    throw new Error(t('pair.err.sealTimeout', { minutes: SEAL_WAIT_MS / 60000 }));
  }
  let tree;
  try {
    const r = await apiFetch('/api/webdav/scan?path=' + encodeURIComponent(DAV_ROOT + '/solo'));
    if (!r.ok) return; // 404: no device folder yet
    tree = (await r.json()).tree;
  } catch (e) { return; }
  for (const f of collectSealed(tree)) {
    if (pairing !== pr) return;
    if (pr.tried.get(f.path) === f.mtime) continue;
    pr.tried.set(f.path, f.mtime);
    try {
      await openSealed(f, pr.passphrase);
    } catch (e) {
      if (/HTTP/.test(e.message)) pr.tried.delete(f.path); // network: retry next time
      continue;
    }
    if (pairing !== pr) return;
    await completePairing(pr, f);
    return;
  }
}

async function completePairing(pr, file) {
  paired = { passphrase: pr.passphrase, sealedPath: file.path };
  const prev = pairings.find((x) => dirOf(x.sealedPath) === dirOf(file.path));
  if (prev) paired.style = prev.style; // re-pairing a phone keeps its animal
  pairings = pairings.filter((x) => dirOf(x.sealedPath) !== dirOf(file.path)).concat(paired); // and replaces its key
  assignStyles(pairings);
  clearInterval(pr.timer);
  pairing = null;
  pr.passphrase = null;
  await savePairings();
  updateForgetBtn();
  sealedSets = null;
  activeStore = dirOf(file.path);
  if (appMode === 'murena') await refreshScan();
  renderDoneStep();
}

/** Saved pairings from the OS keychain: { v: 3, pairings: [{ passphrase, sealedPath }] } (or the older single { v: 2, ... }). Anything else (a v1
 *  FindMe passphrase) cannot open a HopMap trace: the user pairs again. */
function parseSavedPairing(value) {
  const ok = (x) => x && typeof x.passphrase === 'string' && typeof x.sealedPath === 'string';
  try {
    const j = JSON.parse(value);
    if (j && j.v === 3 && Array.isArray(j.pairings)) return j.pairings.filter(ok).map((x) => ({ passphrase: x.passphrase, sealedPath: x.sealedPath, style: Number.isInteger(x.style) ? x.style : undefined }));
    if (j && j.v === 2 && ok(j)) return [{ passphrase: j.passphrase, sealedPath: j.sealedPath }]; // single-phone format
  } catch (e) { /* not JSON: v1 */ }
  return [];
}

/* ---------- modal keyboard: Esc, focus trap, focus restore ---------- */

let lastFocus = null;

function focusModal() {
  const f = $('pairModal').querySelector('input, button:not([hidden]):not([disabled])');
  if (f) f.focus();
}

function dismissPairModal() {
  if ($('pairModal').hidden) return;
  closePairModal($('pairModalClose').hidden); // Cancel while in progress, Close after
}

document.addEventListener('keydown', (e) => {
  if ($('pairModal').hidden) return;
  if (e.key === 'Escape') { dismissPairModal(); return; }
  if (e.key !== 'Tab') return;
  const items = [...$('pairModal').querySelectorAll('button, input, summary, select')]
    .filter((x) => !x.disabled && x.offsetParent !== null);
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});
$('pairModal').addEventListener('click', (e) => { if (e.target === e.currentTarget) dismissPairModal(); });
$('pairBtn').onclick = openPairModal;
$('emptyPairBtn').onclick = openPairModal;
$('emptyImportBtn').onclick = () => $('tabImport').click();
$('pairModalCancel').onclick = () => closePairModal(true);
$('pairModalClose').onclick = () => closePairModal(false);

/* Disconnect: log out of Murena and forget the saved login. The pairing (key) is kept: connecting
 * again shows the trace without re-pairing. "Forget saved account" removes both. */
$('davDisconnectBtn').onclick = async () => {
  stopPairing();
  await apiFetch('/api/webdav/logout').catch(() => {});
  davConnected = false;
  lastDavCreds = null;
  if (window.electronWebdav) await window.electronWebdav.clear().catch(() => {});
  $('davDisconnectBtn').hidden = true;
  setDevTitle('🐸 murena live');
  $('davStatus').textContent = 'Disconnected.';
  updateForgetBtn();
  hideFolders();
  await refreshScan();
};
$('rejectedToggle').onclick = () => setRejectedVisible(!rejectedOn);
$('showAllPtsToggle').onclick = () => {
  showAllPts = !showAllPts;
  $('showAllPtsToggle').classList.toggle('on', showAllPts);
  $('showAllPtsToggle').setAttribute('aria-pressed', String(showAllPts));
  redrawInPlace();
};
$('motionColorToggle').onclick = () => {
  colorByMotion = !colorByMotion;
  $('motionColorToggle').classList.toggle('on', colorByMotion);
  $('motionColorToggle').setAttribute('aria-pressed', String(colorByMotion));
  $('motionLegend').hidden = !colorByMotion;
  redrawInPlace();
};
function redrawInPlace() {
  const c = map.getCenter(), z = map.getZoom();
  const keepFollow = followPosition;
  followPosition = false; // redraw in place: do not jump to the latest point
  if (lastSets) drawTraceSets(lastSets);
  else if (filteredPtsArr.length && appMode === 'import') drawFeatures(filteredPtsArr.map((q) => q.f));
  followPosition = keepFollow;
  map.setView(c, z, { animate: false });
};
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

/** Boot (W0-3): reconnect to Murena FIRST, then open keystore.sealed.viewer with the saved key.
 *  Desktop only: the web version keeps nothing between reloads. */
async function boot() {
  if (window.electronStore) renderImportHistory();
  if (window.electronSecret) {
    try {
      const r = await window.electronSecret.get();
      if (r && r.available && r.value) { pairings = parseSavedPairing(r.value); assignStyles(pairings); paired = pairings[pairings.length - 1] || null; }
    } catch (e) { /* keychain unavailable */ }
  }
  let connected = false;
  if (window.electronWebdav) {
    try {
      const r = await window.electronWebdav.get();
      if (r && r.available && r.value) {
        const c = JSON.parse(r.value);
        if (c && c.login && c.password) connected = await doDavConnect(c, { persist: false }); // refreshes too
      }
    } catch (e) { /* manual connect */ }
  }
  updatePairHint();
  updateForgetBtn();
  if (!connected) await refreshScan();
}

/* Forget a phone: drops its key, cached keystore and trace only (other paired phones stay). Used by
 * Advanced > "Forget this phone" and automatically when the phone unpaired this desktop. */
async function forgetPhone(dir, doneMessage) {
  pairings = pairings.filter((x) => dirOf(x.sealedPath) !== dir);
  removeOverlay(dir); hiddenDevices.delete(dir); deviceInfo.delete(dir);
  if (paired && dirOf(paired.sealedPath) === dir) paired = pairings[pairings.length - 1] || null;
  for (const k of Object.keys(sealedCache)) if (dirOf(k) === dir) delete sealedCache[k];
  if (window.electronSecret) { if (pairings.length) await savePairings(); else await window.electronSecret.clear().catch(() => {}); }
  clearTrace(); sealedSets = null; sealedMeta = null;
  activeStore = paired ? dirOf(paired.sealedPath) : null;
  updatePairHint(); updateForgetBtn();
  await refreshScan();
  setStatus(doneMessage, 'ok');
}

$('forgetDeviceBtn').onclick = () => { if (activeStore) return forgetPhone(activeStore, 'Key of this phone removed from this computer.'); };

/* Forget saved account: removes the pairing key and the Murena login from the OS keychain, logs
 * out and clears the map. */
$('forgetSecretBtn').onclick = async () => {
  stopPairing();
  if (window.electronSecret) await window.electronSecret.clear().catch(() => {});
  if (window.electronWebdav) await window.electronWebdav.clear().catch(() => {});
  await apiFetch('/api/webdav/logout').catch(() => {});
  paired = null;
  pairings = [];
  clearOverlays(); hiddenDevices.clear(); deviceInfo.clear();
  davConnected = false;
  lastDavCreds = null;
  sealedSets = null;
  sealedMeta = null;
  activeStore = null;
  for (const k of Object.keys(sealedCache)) delete sealedCache[k];
  if (appMode === 'murena') clearTrace();
  $('davDisconnectBtn').hidden = true;
  updateForgetBtn();
  await refreshScan();
  setStatus('Saved account forgotten: the pairing key and the Murena login were removed from this computer.', 'ok');
};

/* ---------- V-F7: watch request, status.sealed polling, fresh position ----------
 * Contracts: hopmap docs/WATCH-REQUEST.md (the request) and STATUS-REPORT.md (the answer). Solo mode only: the
 * request is a file sealed with the viewer passphrase of the phone; group mode is phone-side. Timing rules
 * live in src/watch-request.mjs (unit-tested). Nothing here logs the passphrase, a file name with its content,
 * or a position. */
const deviceIdOf = (dir) => dir.split('/').pop();
const watch = { dir: null, lease: newLease(), lastTryAt: 0, notice: '' };
const statusCache = new Map();   // dir -> { etag, status, lastPollAt }
let forcePoll = false;           // the Refresh button asks for a status read right now
let statusBusy = false;
let watchMarker = null;          // the fresh position of a watch answer
let lastNewsMs = 0;              // when the active phone's trace was last uploaded
let currentFrog = null;          // marker of the selected phone's current position (dimmed when it is not current)

/** V-F9: an overdue phone, or one that reported a problem, is never presented as a position: dim the marker and say so. */
function applyCurrentDim(notCurrent) {
  const m = currentFrog;
  if (!m) return;
  const el = m.getElement && m.getElement();
  if (el) el.classList.toggle('not-current', !!notCurrent);
  const pop = m.getPopup && m.getPopup();
  if (pop) {
    if (m._origPopup === undefined) m._origPopup = pop.getContent();
    pop.setContent(notCurrent && typeof m._origPopup === 'string' ? m._origPopup.replace('Current position', escHtml(t('status_not_current'))) : m._origPopup);
  }
}

function newsTimeOf(entry, file) {
  const env = entry.env;
  const base = Date.parse(env && env.exportedAt) || Date.parse(file.mtime) || 0;
  const deltas = entry.deltas.map((d) => Date.parse(d.exportedAt || '')).filter(Number.isFinite);
  return Math.max(base, ...deltas);
}

const watchPath = (dir) => dir + '/' + WATCH_FILE;

async function watchWrite() {
  const dir = watch.dir, pr = pairingFor(dir);
  if (!pr) throw new Error('not paired');
  watch.lastTryAt = Date.now();
  const req = buildRequest(Date.now(), watch.lease.lastIssuedAt);
  const bytes = await sealWatchFile(KIND_REQUEST, req, pr.passphrase, deviceIdOf(dir));
  const r = await apiFetch('/api/webdav/file?path=' + encodeURIComponent(watchPath(dir)), { method: 'PUT', body: bytes });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  watch.lease = leaseWritten(watch.lease, Date.now(), req);
}

/** Best effort: the phone treats a missing file as the end of the lease; if it fails the lease just expires. */
async function watchDelete(dir, keepalive = false) {
  try { await apiFetch('/api/webdav/file?path=' + encodeURIComponent(watchPath(dir)), { method: 'DELETE', keepalive }); } catch (e) { /* lease expires by itself */ }
}

async function watchStopNow(reason) {
  const r = leaseStop(watch.lease, reason);
  watch.lease = r.st;
  if (r.action === 'delete') await watchDelete(watch.dir);
}

/** Reads status.sealed with a conditional GET (If-None-Match / ETag); keeps the highest seq. */
async function pollStatus(dir) {
  const pr = pairingFor(dir);
  const c = statusCache.get(dir) || { etag: null, status: null, lastPollAt: 0 };
  c.lastPollAt = Date.now();
  statusCache.set(dir, c);
  if (!pr) return;
  try {
    const r = await apiFetch('/api/webdav/file?path=' + encodeURIComponent(dir + '/' + STATUS_FILE), { cache: 'no-store', headers: c.etag ? { 'If-None-Match': c.etag } : {} });
    if (r.status === 304) return;
    if (r.status === 404) { c.status = null; c.etag = null; return; }   // old phone, or the phone cleaned up
    if (!r.ok) return;                                                   // network trouble: keep what we know
    const obj = await openWatchFile(new Uint8Array(await r.arrayBuffer()), KIND_STATUS, pr.passphrase, deviceIdOf(dir));
    c.etag = r.headers.get('ETag') || null;
    if (obj) c.status = pickStatus(c.status, obj);                       // unreadable / foreign file: ignored
  } catch (e) { /* offline: try again next time */ }
}

const statusOf = (dir) => (statusCache.get(dir) || {}).status || null;

function removeWatchMarker() {
  if (watchMarker) { map.removeLayer(watchMarker); watchMarker = null; }
}

/** The fresh position of a watch answer, while it is newer than everything the trace shows. */
function updateWatchMarker(dir, status) {
  const fix = dir === activeStore ? watchFix(status) : null;
  const lastPt = sealedSets && sealedSets.filtered.length ? Math.max(...sealedSets.filtered.map((f) => Date.parse(f.properties && f.properties.timestamp)).filter(Number.isFinite)) : 0;
  if (!fix || fix.t <= lastPt || appMode !== 'murena' || mainHidden()) { removeWatchMarker(); return; }
  if (watchMarker && watchMarker._fixT === fix.t) return;
  removeWatchMarker();
  const st = deviceStyle(dir);
  const acc = fix.accM ? `, ±${Math.round(fix.accM)} m` : '';
  const g = L.layerGroup();
  const m = L.marker([fix.lat, fix.lon], { icon: frogIcon(st), keyboard: false }).addTo(g);
  m.bindPopup(`<b>${escHtml(t('watch_fix_title'))}</b><br>${escHtml(t('watch_fix_popup', { at: fmtClock(fix.t), acc }))}`);
  if (fix.accM) L.circle([fix.lat, fix.lon], { radius: fix.accM, color: st.arc, opacity: 0.35, fillOpacity: 0.06 }).addTo(g);
  g.addTo(map);
  g._fixT = fix.t;
  watchMarker = g;
  if (followPosition) map.panTo([fix.lat, fix.lon]);
}

function watchLineText(view) {
  const now = Date.now();
  switch (view.name) {
    case 'sent': return t('watch_sent', { at: fmtClock(view.sentAt, now), every: fmtSpan(5 * 60000) }) + ' ' + t('watch_slow');
    case 'answered': return t('watch_answered', { at: fmtClock(view.answeredAt || view.sentAt, now) }) + ' ' + t('watch_until', { until: fmtClock(view.until, now) });
    case 'no_answer': return t('watch_no_answer', { minutes: Math.round(LEASE_MS / 60000) });
    case 'refused': return t('watch_refused');
    case 'rate_limited': return t('watch_rate_limited');
    case 'expired': return t('watch_expired');
    case 'stopped': return t('watch_stopped');
    default: return '';
  }
}

function renderStatusBox() {
  const box = $('phoneStatus');
  const dir = activeStore;
  const show = appMode === 'murena' && davConnected && !!dir && !!pairingFor(dir);
  box.hidden = !show;
  if (!show) { removeWatchMarker(); return; }
  const status = statusOf(dir);
  const ev = evaluateStatus(status, { nowMs: Date.now(), lastNewsMs });
  const params = ev ? { ...ev.params } : {};
  if (params.laststate) params.laststate = t(params.laststate);
  $('statusSentence').textContent = ev ? t(ev.key, params) : '';
  box.className = 'phone-status' + (ev && ev.tone === 'warn' ? ' warn' : ev && ev.tone === 'overdue' ? ' overdue' : '');
  applyCurrentDim(!!(ev && ev.notCurrent));
  const mine = watch.dir === dir;
  const answer = mine ? answerFor(watch.lease, status) : null;
  const view = mine ? leaseView(watch.lease, Date.now(), answer) : { name: 'idle' };
  $('watchLine').textContent = watch.notice || watchLineText(view);
  const btn = $('watchBtn');
  const on = mine && watch.lease.active;
  btn.textContent = '📍 ' + t(on ? 'watch_button_stop' : 'watch_button');
  btn.setAttribute('aria-pressed', String(on));
  btn.title = t('watch_button_hint');
  updateWatchMarker(dir, ev && ev.notCurrent ? null : status);
}

/** Every 5 s: stop a request that lost its phone, poll the status when due, renew or end the lease, redraw. */
async function statusTick() {
  if (statusBusy) return;
  statusBusy = true;
  try {
    const dir = activeStore;
    const usable = appMode === 'murena' && davConnected && !!dir && !!pairingFor(dir);
    if (watch.lease.active && (!usable || watch.dir !== dir)) await watchStopNow('stopped'); // another phone, import mode, signed out
    if (usable) {
      const c = statusCache.get(dir) || { lastPollAt: 0 };
      const every = watch.lease.active ? POLL_WATCHING_MS : POLL_IDLE_MS;
      const now = Date.now();
      if ((forcePoll && now - c.lastPollAt >= 4000) || now - c.lastPollAt >= every) { forcePoll = false; await pollStatus(dir); }
      if (watch.lease.active) {
        const r = leaseTick(watch.lease, Date.now(), answerFor(watch.lease, statusOf(dir)));
        watch.lease = r.st;
        if (r.action === 'delete') await watchDelete(watch.dir);
        else if (r.action === 'write' && Date.now() - watch.lastTryAt >= MIN_WRITE_GAP_MS) {
          try { await watchWrite(); watch.notice = ''; } catch (e) { watch.notice = t('watch_write_failed'); }
        }
      }
    }
    renderStatusBox();
  } finally { statusBusy = false; }
}

$('watchBtn').onclick = async () => {
  const dir = activeStore;
  if (watch.lease.active && watch.dir === dir) { watch.notice = ''; await watchStopNow('stopped'); renderStatusBox(); return; }
  if (!dir || !pairingFor(dir)) return;
  const r = leaseStart(watch.lease, Date.now());
  if (r.tooSoon) { watch.notice = t('watch_too_soon'); renderStatusBox(); return; }
  watch.notice = '';
  watch.dir = dir;
  watch.lease = r.st;
  try { await watchWrite(); } catch (e) { watch.lease = { ...newLease(), lastIssuedAt: watch.lease.lastIssuedAt, lastWriteAt: watch.lease.lastWriteAt }; watch.notice = t('watch_write_failed'); }
  const c = statusCache.get(dir); if (c) c.lastPollAt = Date.now(); // the first status read comes in 30 s
  renderStatusBox();
};

setInterval(statusTick, 5000);
// Closing the window ends the request (best effort; the phone also ends it at the lease end).
window.addEventListener('pagehide', () => { if (watch.lease.active && watch.dir) { watchDelete(watch.dir, true); } });

boot();
// Note: startLive() is called by setupTabs() → show('murena'); no separate timer needed here.
