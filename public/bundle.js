(() => {
  // src/decrypt.js
  var MAGIC = "FNDMKEY1";
  var PBKDF2_ITERATIONS = 6e5;
  function toU8(x) {
    return x instanceof Uint8Array ? x : new Uint8Array(x);
  }
  async function unsealKeystore(sealedBytes, passphrase2) {
    const buf = toU8(sealedBytes);
    const magic = new TextDecoder().decode(buf.slice(0, 8));
    if (magic !== MAGIC)
      throw new Error("Unknown sealed key format (magic)");
    const salt = buf.slice(8, 24);
    const iv = buf.slice(24, 36);
    const ciphertext = buf.slice(36);
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(passphrase2),
      "PBKDF2",
      false,
      ["deriveKey"]
    );
    const key = await crypto.subtle.deriveKey(
      { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
      keyMaterial,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"]
    );
    let plain;
    try {
      plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
    } catch (e) {
      throw new Error("Wrong passphrase for this sealed file (pairing session mismatch \u2014 a keystore.sealed.viewer from an older pairing may still be on the phone). Retry the pairing from the phone: FindMe \u2192 Settings \u2192 \u201CPair a desktop app\u2026\u201D \u2192 scan the new QR.");
    }
    const text = new TextDecoder().decode(plain);
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error("Non-JSON content \u2014 old format (raw MLS state). Re-export the sealed key from the up-to-date Android app (Settings).");
    }
  }
  function traceSets(envelope) {
    if (!envelope || envelope.kind !== "findme-trace") {
      throw new Error("Enveloppe inconnue (kind=" + (envelope && envelope.kind) + ")");
    }
    if (Array.isArray(envelope.filtered) && Array.isArray(envelope.raw)) {
      return { filtered: envelope.filtered, raw: envelope.raw };
    }
    if (Array.isArray(envelope.features)) {
      return { filtered: envelope.features, raw: envelope.features };
    }
    throw new Error("Enveloppe inconnue (pas de features)");
  }

  // src/main.js
  var $ = (id) => document.getElementById(id);
  var map = L.map("map").setView([48.8566, 2.3522], 5);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
  }).addTo(map);
  map.keyboard.disable();
  map.on("dragstart zoomstart", () => {
    followPosition = false;
    updateFollowBtn();
  });
  function updateFollowBtn() {
    const b = $("followBtn");
    if (b)
      b.classList.toggle("on", followPosition);
  }
  var traceLayer = null;
  var sealedSets = null;
  var sealedMeta = null;
  var sealedPathUsed = null;
  var sealedCache = {};
  var passphrase = null;
  var sealedMtime = null;
  var followPosition = true;
  var scanData = null;
  var activeStore = null;
  var davConnected = false;
  var davRoot = "FindMe";
  var lastDavCreds = null;
  async function refreshScan() {
    if (!davConnected) {
      scanData = { root: "(not connected)", tree: { name: "", path: ".", type: "dir", children: [] } };
      $("rootPath").textContent = scanData.root;
      renderTree(scanData.tree);
      renderDeviceSelect();
      hideFolders();
      setStatus("Pair this desktop with your phone (\u{1F517}) to connect to your Murena workspace and see the trace.", "");
      return;
    }
    const r = await apiFetch("/api/webdav/scan?path=" + encodeURIComponent(davRoot));
    scanData = await r.json();
    $("rootPath").textContent = scanData.root;
    renderTree(scanData.tree);
    renderDeviceSelect();
    if (passphrase && appMode === "murena") {
      const sealed = findFile(scanData.tree, "keystore.sealed");
      if (sealed && sealed.mtime !== sealedMtime && !activeStore) {
        try {
          sealedSets = traceSets(await unsealKeystore(await fetchFile(sealed.path), passphrase));
          sealedMtime = sealed.mtime;
          sealedPathUsed = sealed.path;
          drawTraceSets(sealedSets);
          setStatus(`Unlocked \u2714 \u2014 trace ${sealedSets.filtered.length} pt(s), raw ${sealedSets.raw.length} pt(s) (updated ${fmtTs(sealedMtime)})`, "ok");
        } catch (e) {
          setStatus("Unlock failed: " + e.message, "err");
        }
      }
    }
    if (activeStore && appMode === "murena")
      await showStore(activeStore);
  }
  function renderTree(node) {
    const el = $("tree");
    el.innerHTML = "";
    el.appendChild(treeNode(node, 0));
  }
  function treeNode(node, depth) {
    const ul = document.createElement("ul");
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.className = "label";
    if (node.type === "dir") {
      label.textContent = "\u{1F4C1} " + node.name;
      li.className = "dir";
      if ((node.children || []).some((c) => c.name === "keystore.sealed" || c.name === "pos.bin" || c.type === "dir" && c.name === "pos")) {
        label.title = "Click to show this device on the map";
        label.onclick = () => selectStore(node.path);
      }
    } else {
      li.className = "file";
      label.textContent = "\u{1F4C4} " + node.name;
      const meta = document.createElement("span");
      meta.className = "meta";
      meta.textContent = ` ${(node.size / 1024).toFixed(1)} KB \xB7 ${fmtTs(node.mtime)}`;
      label.appendChild(meta);
      if (node.name === "keystore.sealed")
        label.insertAdjacentHTML("beforeend", '<span class="badge sealed">sealed</span>');
      else if (/\.bin$/.test(node.name))
        label.insertAdjacentHTML("beforeend", '<span class="badge enc">MLS</span>');
      if (typeof node.points === "number")
        label.insertAdjacentHTML("beforeend", `<span class="badge">${node.points} pts</span>`);
    }
    li.appendChild(label);
    if (node.children && node.children.length) {
      for (const c of node.children)
        li.appendChild(treeNode(c, depth + 1));
    }
    ul.appendChild(li);
    return ul;
  }
  function deviceTitle(storePath) {
    const d = sealedMeta && sealedMeta.device;
    const model = d && [d.manufacturer, d.model].filter(Boolean).join(" ");
    return model || (storePath.split("/").pop() || storePath);
  }
  function setDevTitle(t) {
    const el = $("devTitle");
    if (!el)
      return;
    el.textContent = t || "";
    el.hidden = !t;
  }
  function collectStores(node, out = []) {
    if (node.type === "dir") {
      if ((node.children || []).some((c) => c.name === "keystore.sealed" || c.name === "pos.bin" || c.type === "dir" && c.name === "pos"))
        out.push(node.path);
      for (const c of node.children || [])
        collectStores(c, out);
    }
    return out;
  }
  function renderDeviceSelect() {
    const sel = $("deviceSelect");
    if (!sel || !scanData)
      return;
    const stores = collectStores(scanData.tree);
    sel.innerHTML = stores.map((s) => `<option value="${escHtml(s)}">${escHtml(s)}</option>`).join("");
    if (activeStore && stores.includes(activeStore))
      sel.value = activeStore;
  }
  function selectStore(p) {
    activeStore = p;
    setDevTitle("\u{1F534} " + deviceTitle(p));
    const sel = $("deviceSelect");
    if (sel && [...sel.options].some((o) => o.value === p))
      sel.value = p;
    document.querySelectorAll(".tree .label.active").forEach((e) => e.classList.remove("active"));
    showStore(p);
  }
  async function fetchFile(p) {
    const r = await apiFetch("/api/webdav/file?path=" + encodeURIComponent(p));
    if (!r.ok)
      throw new Error(p + " \u2192 HTTP " + r.status);
    return new Uint8Array(await r.arrayBuffer());
  }
  async function showStore(storePath) {
    if (!scanData)
      return;
    const storeNode = findNode(scanData.tree, storePath);
    if (!storeNode)
      return;
    const localSealed = findFile(storeNode, "keystore.sealed");
    if (passphrase && localSealed) {
      let entry = sealedCache[storePath];
      if (!entry || entry.mtime !== localSealed.mtime) {
        try {
          const env = await unsealKeystore(await fetchFile(localSealed.path), passphrase);
          sealedMeta = env;
          entry = { mtime: localSealed.mtime, sets: traceSets(env) };
          sealedCache[storePath] = entry;
        } catch (e) {
          setStatus(`Unlock failed for ${storePath}: ${e.message}`, "err");
          return;
        }
      }
      sealedSets = entry.sets;
      sealedPathUsed = localSealed.path;
      drawTraceSets(sealedSets);
      setStatus(`Trace ${sealedSets.filtered.length} pt(s) / raw ${sealedSets.raw.length} pt(s) from ${localSealed.path} \u2014 device ${storePath}`, "ok");
      return;
    }
    if (!sealedSets) {
      setStatus("Folder " + storePath + ": MLS-encrypted blobs \u2014 sign in with your Murena password to read the trace.", "err");
      return;
    }
    drawTraceSets(sealedSets);
    setStatus(`Trace ${sealedSets.filtered.length} pt(s) / raw ${sealedSets.raw.length} pt(s) from the sealed trace \u2014 folder ${storePath}`, "ok");
  }
  function findNode(node, p) {
    if (node.path === p)
      return node;
    for (const c of node.children || []) {
      const r = findNode(c, p);
      if (r)
        return r;
    }
    return null;
  }
  var rawLayerRef = null;
  var stepPts = [];
  var stepIdx = -1;
  var stepMarker = null;
  var viewMode = "filtered";
  var rejectedOn = true;
  var filteredPtsArr = [];
  var rawPtsArr = [];
  var filteredTsSet = /* @__PURE__ */ new Set();
  var rejectedCauseMap = /* @__PURE__ */ new Map();
  var rawNavPts = [];
  var provGroups = /* @__PURE__ */ new Map();
  var rawIdxOf = /* @__PURE__ */ new Map();
  function clearTrace() {
    stopReplay();
    rejectedCauseMap.clear();
    activePhase = -1;
    if (phaseLayer && map) {
      map.removeLayer(phaseLayer);
      phaseLayer = null;
    }
    if (traceLayer) {
      map.removeLayer(traceLayer);
      traceLayer = null;
    }
    if (rawLayerRef) {
      map.removeLayer(rawLayerRef);
      rawLayerRef = null;
    }
    if (window._rejectedLayer) {
      map.removeLayer(window._rejectedLayer);
      window._rejectedLayer = null;
    }
    if (stepMarker) {
      map.removeLayer(stepMarker);
      stepMarker = null;
    }
    if (selCircle) {
      map.removeLayer(selCircle);
      selCircle = null;
    }
    if (window._traceLayerControl) {
      map.removeControl(window._traceLayerControl);
      window._traceLayerControl = null;
    }
  }
  var replay = null;
  function stopReplay() {
    if (replay?.raf)
      cancelAnimationFrame(replay.raf);
    if (replay?.marker) {
      map.removeLayer(replay.marker);
    }
    replay = null;
    const pb = $("playBtn");
    if (pb)
      pb.textContent = "\u25B6";
  }
  function startReplay(pts) {
    stopReplay();
    if (!pts.length)
      return;
    $("replayBar").hidden = false;
    const seek = $("seek");
    seek.max = String(pts.length - 1);
    seek.value = "0";
    const marker = L.circleMarker([pts[0].lat, pts[0].lon], { radius: 8, color: "#ef4444", fillColor: "#ef4444", fillOpacity: 1 });
    marker.addTo(map);
    replay = { pts, marker, raf: null, playing: false, pos: 0 };
    updateReplayLabel();
    $("playBtn").onclick = togglePlay;
    seek.oninput = () => {
      if (replay) {
        replay.pos = parseFloat(seek.value);
        updateReplayLabel();
        drawReplayMarker();
      }
    };
    $("speed").onchange = () => {
    };
  }
  function togglePlay() {
    if (!replay)
      return;
    replay.playing = !replay.playing;
    $("playBtn").textContent = replay.playing ? "\u23F8" : "\u25B6";
    if (replay.playing) {
      if (replay.pos >= replay.pts.length - 1)
        replay.pos = 0;
      replay.wallStart = performance.now();
      replay.traceStart = replay.pts[Math.floor(replay.pos)].t;
      const step = () => {
        if (!replay || !replay.playing)
          return;
        const speed = parseFloat($("speed").value);
        const t = replay.traceStart + (performance.now() - replay.wallStart) * speed;
        const pts = replay.pts;
        let i = 0;
        while (i < pts.length - 1 && pts[i + 1].t < t)
          i++;
        if (i >= pts.length - 1) {
          replay.pos = pts.length - 1;
          replay.playing = false;
          $("playBtn").textContent = "\u25B6";
          updateReplayLabel();
          drawReplayMarker();
          return;
        }
        const a = pts[i], b = pts[i + 1];
        const f = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 0;
        replay.pos = i + f;
        $("seek").value = String(Math.floor(replay.pos));
        updateReplayLabel();
        drawReplayMarker();
        replay.raf = requestAnimationFrame(step);
      };
      replay.raf = requestAnimationFrame(step);
    }
  }
  function drawReplayMarker() {
    if (!replay)
      return;
    const pts = replay.pts;
    const i = Math.min(pts.length - 1, Math.floor(replay.pos));
    const j = Math.min(pts.length - 1, i + 1);
    const f = replay.pos - i;
    const lat = pts[i].lat + (pts[j].lat - pts[i].lat) * f;
    const lon = pts[i].lon + (pts[j].lon - pts[i].lon) * f;
    replay.marker.setLatLng([lat, lon]);
  }
  function updateReplayLabel() {
    if (!replay)
      return;
    const pts = replay.pts;
    const i = Math.min(pts.length - 1, Math.floor(replay.pos));
    $("replayTime").textContent = pts[i].ts ? fmtTs(pts[i].dts || pts[i].ts) : "";
  }
  function apiFetch(url, opts = {}) {
    return fetch(url, { ...opts, headers: { "X-FindMe-Client": "1", ...opts.headers || {} } });
  }
  function fmtTs(ts) {
    const d = new Date(ts);
    if (isNaN(d))
      return "invalid time";
    const utc = d.toISOString().slice(0, 19).replace("T", " ") + " UTC";
    return d.toLocaleString(void 0, { hour12: false }) + "  (" + utc + ")";
  }
  function escHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function toPtsLocal(features) {
    return (features || []).filter((f) => f.geometry && f.geometry.type === "Point" && Array.isArray(f.geometry.coordinates)).map((f) => ({ f, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1], ts: f.properties?.timestamp || "", dts: f.properties?.replaced_timestamp || f.properties?.timestamp || "", t: Date.parse(f.properties?.timestamp || "") || 0 })).sort((a, b) => a.ts.localeCompare(b.ts));
  }
  var selCircle = null;
  function setSelCircle(p) {
    if (selCircle) {
      map.removeLayer(selCircle);
      selCircle = null;
    }
    const acc = p.f.properties?.accuracy_m;
    if (acc && acc > 0) {
      selCircle = L.circle([p.lat, p.lon], { radius: acc, color: "#f59e0b", opacity: 0.6, fillOpacity: 0.08 }).addTo(map);
    }
  }
  function renderGeojsonBrowsable(fPts, rPts) {
    const el = $("geojsonRaw");
    const sec = $("geojsonSection");
    if (!el || !sec)
      return;
    sec.hidden = false;
    const fBlocks = (fPts || []).map((p, i) => `<span class="gj-point" data-idx="${i}">${escHtml(JSON.stringify(p.f, null, 2))}</span>`);
    const rBlocks = (rPts || []).map((p, i) => `<span class="gj-point raw-pt" data-ridx="${i}">${escHtml(JSON.stringify(p.f, null, 2))}</span>`);
    el.innerHTML = `<span class="gj-label f-label"></span>
{
  "type": "FeatureCollection",
  "features": [
${fBlocks.join(",\n")}
  ]
}

<span class="gj-label r-label"></span>
[
${rBlocks.join(",\n")}
]`;
    updateGjLabels();
  }
  function updateGjLabels() {
    const fl = document.querySelector(".gj-label.f-label");
    const rl = document.querySelector(".gj-label.r-label");
    if (fl)
      fl.textContent = `// filtered trace \u2014 ${filteredPtsArr.length} pt(s)` + (viewMode === "filtered" ? " \u2014 \u2190 \u2192 steps here (click a map point to jump here)" : "");
    if (rl)
      rl.textContent = `// raw measurements \u2014 ${rawPtsArr.length} pt(s) (includes rejected points)` + (viewMode === "raw" ? " \u2014 \u2190 \u2192 steps here" : "");
  }
  function currentStepPts() {
    return viewMode === "raw" ? rawNavPts : filteredPtsArr;
  }
  function isProvisional(p) {
    return !!p.f.properties?.provisional;
  }
  function buildRawNav() {
    rawNavPts = [];
    provGroups = /* @__PURE__ */ new Map();
    rawIdxOf = new Map(rawPtsArr.map((p, i) => [p, i]));
    let pending = [];
    for (const p of rawPtsArr) {
      if (isProvisional(p)) {
        pending.push(p);
        continue;
      }
      rawNavPts.push(p);
      if (pending.length) {
        provGroups.set(p.ts, pending);
        pending = [];
      }
    }
    if (pending.length && rawNavPts.length) {
      const last = rawNavPts[rawNavPts.length - 1].ts;
      provGroups.set(last, (provGroups.get(last) || []).concat(pending));
    }
  }
  function isRejected(p) {
    return viewMode === "raw" && !filteredTsSet.has(p.ts);
  }
  function computeRejectedCauses() {
    rejectedCauseMap.clear();
    if (!rawPtsArr.length || !filteredPtsArr.length)
      return;
    let j = -1;
    for (const rp of rawPtsArr) {
      if (filteredTsSet.has(rp.ts))
        continue;
      while (j + 1 < filteredPtsArr.length && filteredPtsArr[j + 1].ts <= rp.ts)
        j++;
      const ref = j >= 0 ? filteredPtsArr[j] : null;
      rejectedCauseMap.set(rp.ts, { ref, distM: ref ? haversineM(ref.lat, ref.lon, rp.lat, rp.lon) : null });
    }
  }
  function rejectionCause(p) {
    const hit = rejectedCauseMap.get(p.ts);
    if (hit)
      return hit;
    let ref = null;
    for (let k = filteredPtsArr.length - 1; k >= 0; k--) {
      if (filteredPtsArr[k].ts <= p.ts) {
        ref = filteredPtsArr[k];
        break;
      }
    }
    const cause = { ref, distM: ref ? haversineM(ref.lat, ref.lon, p.lat, p.lon) : null };
    rejectedCauseMap.set(p.ts, cause);
    return cause;
  }
  function selectRaw(i) {
    if (!rawPtsArr.length)
      return;
    if (viewMode !== "raw")
      setViewMode("raw");
    const p = rawPtsArr[i];
    let target = p;
    if (isProvisional(p)) {
      for (let k = i + 1; k < rawPtsArr.length; k++) {
        if (!isProvisional(rawPtsArr[k])) {
          target = rawPtsArr[k];
          break;
        }
      }
      if (target === p && rawNavPts.length)
        target = rawNavPts[rawNavPts.length - 1];
    }
    const ni = rawNavPts.indexOf(target);
    if (ni >= 0)
      stepTo(ni);
  }
  function userStepTo(i) {
    followPosition = false;
    updateFollowBtn();
    stepTo(i);
  }
  function stepTo(i) {
    const pts = currentStepPts();
    if (!pts.length || !map)
      return;
    stepIdx = Math.max(0, Math.min(pts.length - 1, i));
    const p = pts[stepIdx];
    const rejected = isRejected(p);
    if (stepMarker) {
      map.removeLayer(stepMarker);
      stepMarker = null;
    }
    stepMarker = L.circleMarker([p.lat, p.lon], { radius: 9, color: rejected ? "#dc2626" : "#f59e0b", weight: 3, fillColor: rejected ? "#dc2626" : "#f59e0b", fillOpacity: 0.9 }).addTo(map).bindTooltip(`${stepIdx + 1}/${pts.length} \u2014 ${fmtTs(p.dts || p.ts)}` + (p.f.properties?.accuracy_m ? ` \xB1${Math.round(p.f.properties.accuracy_m)} m` : "") + (rejected ? " \u2014 REJECTED" : "") + (viewMode === "raw" && provGroups.get(p.ts)?.length ? ` (+${provGroups.get(p.ts).length} provisional)` : ""), { direction: "top" });
    setSelCircle(p);
    document.querySelectorAll(".gj-point.active").forEach((e) => e.classList.remove("active"));
    const attr = viewMode === "raw" ? "data-ridx" : "data-idx";
    const ridx = viewMode === "raw" ? rawIdxOf.get(p) ?? stepIdx : stepIdx;
    const el = document.querySelector(`.gj-point[${attr}="${ridx}"]`);
    if (el) {
      el.classList.add("active");
      el.scrollIntoView({ block: "center" });
    }
    renderPointInfo(p, rejected);
    setStatus(`Point ${stepIdx + 1}/${pts.length} (${viewMode}) \u2014 ${fmtTs(p.dts || p.ts)}` + (p.f.properties?.accuracy_m ? `, accuracy \xB1${Math.round(p.f.properties.accuracy_m)} m` : "") + (rejected ? " \u2014 rejected by the filter" : ""), rejected ? "err" : "ok");
    if (selCircle)
      map.flyToBounds(selCircle.getBounds().pad(0.2), { maxZoom: 18 });
    else
      map.setView([p.lat, p.lon], Math.max(map.getZoom(), 15));
  }
  function renderPointInfo(p, rejected) {
    const host = $("pointInfo");
    if (!host)
      return;
    if (!p) {
      host.innerHTML = '<p class="hint">No point selected yet \u2014 use \u2190 \u2192 or click a map point.</p>';
      return;
    }
    const f = p.f || {};
    const props = f.properties || {};
    const coords = Array.isArray(f.geometry?.coordinates) ? f.geometry.coordinates : [];
    const isTs = (k, v) => /timestamp|time|date/i.test(k) && typeof v === "string" && !isNaN(Date.parse(v));
    const rows = Object.entries(props).map(([k, v]) => `<tr><td>${escHtml(k)}</td><td>${isTs(k, v) ? escHtml(fmtTs(v)) : escHtml(typeof v === "object" ? JSON.stringify(v) : String(v))}</td></tr>`);
    if (!rows.length)
      rows.push('<tr><td colspan="2" class="hint">(no properties)</td></tr>');
    const pts = currentStepPts();
    let phaseLine = "";
    const mv = props.movement;
    if (mv && PHASE_CAT[mv]) {
      const meta = PHASE_CAT[mv];
      phaseLine = `<div class="pt-phase ${meta.cls}">${meta.icon} motion: ${meta.label}</div>`;
    }
    let checkLine = "";
    {
      const th = motionThresholds();
      const vd = motionVerdict(p, stepIdx > 0 ? pts[stepIdx - 1] : null, th);
      if (vd.v !== "unknown") {
        checkLine = `<div class="pt-check ${vd.v}">motion check: <b>${vd.v}</b>${vd.why ? " \u2014 " + escHtml(vd.why) : ""}</div>`;
      }
    }
    let deltaLine = "";
    if (pts.length > 1 && p.t) {
      const parts = [];
      if (stepIdx > 0) {
        const prev = pts[stepIdx - 1];
        if (prev.t)
          parts.push(`\u2190 prev: <b>${fmtSec((p.t - prev.t) / 1e3)}</b>`);
      } else {
        parts.push("\u2190 prev: <b>\u2014</b> (first point)");
      }
      if (stepIdx < pts.length - 1) {
        const next = pts[stepIdx + 1];
        if (next.t)
          parts.push(`next \u2192: <b>${fmtSec((next.t - p.t) / 1e3)}</b>`);
      } else {
        parts.push("next \u2192: <b>\u2014</b> (last point)");
      }
      deltaLine = `<div class="pt-delta">${parts.join(" &nbsp;\xB7&nbsp; ")}</div>`;
    } else if (pts.length === 1) {
      deltaLine = '<div class="pt-delta">single point \u2014 no prev/next</div>';
    }
    let rejectLine = "";
    if (rejected) {
      const cause = rejectionCause(p);
      if (cause && cause.ref) {
        const r = cause.ref;
        rejectLine = `<div class="pt-reject">\u26A0 rejected vs kept point <b>${escHtml(fmtTs(r.dts || r.ts))}</b>` + (r.f.properties?.accuracy_m ? ` (\xB1${Math.round(r.f.properties.accuracy_m)} m)` : "") + ` \u2014 distance <b>${cause.distM >= 1e3 ? (cause.distM / 1e3).toFixed(2) + " km" : Math.round(cause.distM) + " m"}</b></div>`;
      } else {
        rejectLine = '<div class="pt-reject">\u26A0 rejected \u2014 no previous kept point to compare against</div>';
      }
    }
    let provLine = "";
    if (viewMode === "raw" && !isProvisional(p)) {
      const provs = provGroups.get(p.ts) || [];
      if (provs.length) {
        provLine = `<div class="pt-prov"><b>${provs.length} provisional fix${provs.length > 1 ? "es" : ""} before this final point:</b>` + provs.map((q) => `<div class="pt-prov-item">\xB7 ${escHtml(fmtTs(q.dts || q.ts))}` + (q.f.properties?.accuracy_m ? ` \xB1${Math.round(q.f.properties.accuracy_m)} m` : "") + ` \u2014 ${haversineM(q.lat, q.lon, p.lat, p.lon) >= 1e3 ? (haversineM(q.lat, q.lon, p.lat, p.lon) / 1e3).toFixed(2) + " km" : Math.round(haversineM(q.lat, q.lon, p.lat, p.lon)) + " m"} from final` + (isRejected(q) ? " \xB7 rejected" : "") + `</div>`).join("") + `</div>`;
      }
    }
    host.innerHTML = `<div class="pt-head"><b>${viewMode === "raw" ? "Raw" : "Filtered"} point ${stepIdx + 1}/${pts.length}</b><button id="ptRejectedBtn" class="mini ${rejected ? "rej" : "ok"}">${rejected ? "\u26A0 rejected by filter" : "\u2714 kept in trace"}</button></div>` + phaseLine + checkLine + deltaLine + rejectLine + provLine + `<table class="pt"><tr><td>latitude</td><td>${coords[1]}</td></tr><tr><td>longitude</td><td>${coords[0]}</td></tr>${rows.join("")}</table>`;
    const b = $("ptRejectedBtn");
    if (b)
      b.onclick = () => {
        if (viewMode === "raw")
          setRejectedVisible(!rejectedOn);
      };
  }
  function setViewMode(mode) {
    if (mode === "raw" && !rawNavPts.length) {
      setStatus(rawPtsArr.length ? "No final raw points available (only provisional fixes) for this trace" : "No raw points available for this trace", "err");
      return;
    }
    viewMode = mode;
    $("modeFiltered")?.classList.toggle("on", mode === "filtered");
    $("modeRaw")?.classList.toggle("on", mode === "raw");
    const rt = $("rejectedToggle");
    if (rt)
      rt.disabled = mode !== "raw";
    if (mode === "filtered")
      setRejectedVisible(false);
    else {
      setRejectedVisible(rejectedOn);
    }
    clearPhase();
    syncModeLayers();
    updateGjLabels();
    const pts = currentStepPts();
    if (pts.length)
      stepTo(pts.length - 1);
  }
  function syncModeLayers() {
    if (!map)
      return;
    const showFiltered = viewMode === "filtered";
    if (traceLayer) {
      if (showFiltered && !map.hasLayer(traceLayer))
        traceLayer.addTo(map);
      if (!showFiltered && map.hasLayer(traceLayer))
        map.removeLayer(traceLayer);
    }
    if (rawLayerRef) {
      if (!showFiltered && !map.hasLayer(rawLayerRef))
        rawLayerRef.addTo(map);
      if (showFiltered && map.hasLayer(rawLayerRef))
        map.removeLayer(rawLayerRef);
    }
    applyRejectedLayer();
  }
  function setRejectedVisible(v) {
    rejectedOn = v;
    const rt = $("rejectedToggle");
    if (rt) {
      rt.classList.toggle("on", v);
      rt.disabled = viewMode !== "raw";
    }
    applyRejectedLayer();
  }
  function applyRejectedLayer() {
    const layer = window._rejectedLayer;
    if (!layer || !map)
      return;
    if (viewMode === "raw" && rejectedOn) {
      if (!map.hasLayer(layer))
        layer.addTo(map);
    } else if (map.hasLayer(layer))
      map.removeLayer(layer);
  }
  function downloadGeojson() {
    if (!filteredPtsArr.length && !rawPtsArr.length) {
      setStatus("Nothing to download \u2014 unlock or import a trace first", "err");
      return;
    }
    const feats = filteredPtsArr.map((p) => p.f);
    const rawOnly = rawPtsArr.filter((p) => !filteredTsSet.has(p.ts)).map((p) => ({ ...p.f, properties: { ...p.f.properties || {}, rejected_by_filter: true } }));
    const fc = { type: "FeatureCollection", exportedAt: (/* @__PURE__ */ new Date()).toISOString(), features: [...feats, ...rawOnly] };
    const blob = new Blob([JSON.stringify(fc, null, 2)], { type: "application/geo+json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "findme-trace-decrypted.geojson";
    a.click();
    URL.revokeObjectURL(a.href);
    setStatus(`Downloaded findme-trace-decrypted.geojson \u2014 ${feats.length} filtered + ${rawOnly.length} raw-only point(s), decrypted locally`, "ok");
  }
  document.addEventListener("keydown", (e) => {
    if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "SELECT" || e.target.isContentEditable))
      return;
    if (e.key === "ArrowRight") {
      stepTo(stepIdx + 1);
      e.preventDefault();
    } else if (e.key === "ArrowLeft") {
      stepTo(stepIdx - 1);
      e.preventDefault();
    }
  });
  function drawFeatures(features) {
    clearTrace();
    filteredPtsArr = toPtsLocal(features);
    rawPtsArr = [];
    filteredTsSet = new Set(filteredPtsArr.map((p) => p.ts));
    rawNavPts = [];
    provGroups = /* @__PURE__ */ new Map();
    rawIdxOf = /* @__PURE__ */ new Map();
    stepPts = filteredPtsArr;
    renderGeojsonBrowsable(filteredPtsArr, []);
    if (viewMode !== "filtered")
      setViewMode("filtered");
    if ($("downloadGeojson"))
      $("downloadGeojson").disabled = !filteredPtsArr.length;
    analyzePhases();
    const pts = stepPts;
    if (!pts.length)
      return;
    startReplay(pts);
    traceLayer = L.layerGroup();
    const latlngs = pts.map((p) => [p.lat, p.lon]);
    L.polyline(latlngs, { color: "#3b82f6", weight: 4, opacity: 0.8 }).addTo(traceLayer);
    for (const p of pts) {
      L.circleMarker([p.lat, p.lon], { radius: 4, color: "#1d4ed8", fillOpacity: 0.9 }).bindTooltip(p.ts ? fmtTs(p.ts) : "", { direction: "top", offset: [0, -6] }).addTo(traceLayer);
    }
    const last = pts[pts.length - 1];
    const acc = last.f.properties?.accuracy_m;
    const marker = L.marker([last.lat, last.lon]).addTo(traceLayer);
    marker.bindPopup(`<b>Current position</b><br>${fmtTs(last.dts || last.ts)}` + (acc ? `<br>accuracy \xB1${Math.round(acc)} m` : ""));
    if (acc)
      L.circle([last.lat, last.lon], { radius: acc, color: "#3b82f6", opacity: 0.3, fillOpacity: 0.05 }).addTo(traceLayer);
    traceLayer.addTo(map);
    if (followPosition) {
      const zoom = Math.max(map.getZoom(), 14);
      map.setView([last.lat, last.lon], zoom);
    } else {
      map.fitBounds(L.polyline(latlngs).getBounds().pad(0.2));
    }
  }
  var lastRawFeatures = [];
  function drawTraceSets(sets) {
    clearTrace();
    showFolders();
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
    const rawLayer = L.layerGroup();
    rawPts.forEach((p, i) => {
      L.circleMarker([p.lat, p.lon], { radius: 3, color: "#d97706", fillOpacity: 0.7 }).bindTooltip(`raw ${fmtTs(p.ts)}` + (p.f.properties?.accuracy_m ? ` \xB1${Math.round(p.f.properties.accuracy_m)} m` : ""), { direction: "top", offset: [0, -6] }).on("click", () => {
        followPosition = false;
        updateFollowBtn();
        selectRaw(i);
      }).addTo(rawLayer);
    });
    const rejectedLayer = L.layerGroup();
    rawPts.forEach((p) => {
      if (!filteredTs.has(p.ts)) {
        L.circleMarker([p.lat, p.lon], { radius: 4, color: "#dc2626", fillOpacity: 0.8 }).bindTooltip(`rejected ${fmtTs(p.ts)}` + (p.f.properties?.accuracy_m ? ` \xB1${Math.round(p.f.properties.accuracy_m)} m` : ""), { direction: "top", offset: [0, -6] }).addTo(rejectedLayer);
      }
    });
    const filteredLayer = L.layerGroup();
    if (filteredPts.length) {
      const latlngs = filteredPts.map((p) => [p.lat, p.lon]);
      L.polyline(latlngs, { color: "#3b82f6", weight: 4, opacity: 0.8 }).addTo(filteredLayer);
      filteredPts.forEach((p, i) => {
        L.circleMarker([p.lat, p.lon], { radius: 4, color: "#1d4ed8", fillOpacity: 0.9 }).bindTooltip((p.ts ? fmtTs(p.dts || p.ts) : "") + (p.f.properties?.accuracy_m ? ` \xB1${Math.round(p.f.properties.accuracy_m)} m` : ""), { direction: "top", offset: [0, -6] }).on("click", () => userStepTo(i)).addTo(filteredLayer);
      });
      const last = filteredPts[filteredPts.length - 1];
      const acc = last.f.properties?.accuracy_m;
      const marker = L.marker([last.lat, last.lon]).addTo(filteredLayer);
      marker.bindPopup(`<b>Current position</b><br>${fmtTs(last.dts || last.ts)}` + (acc ? `<br>accuracy \xB1${Math.round(acc)} m` : ""));
      if (acc)
        L.circle([last.lat, last.lon], { radius: acc, color: "#3b82f6", opacity: 0.3, fillOpacity: 0.05 }).addTo(filteredLayer);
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
    syncModeLayers();
    if ($("downloadGeojson"))
      $("downloadGeojson").disabled = false;
    const navPts = currentStepPts();
    if (navPts.length)
      stepTo(navPts.length - 1);
  }
  async function unlock(passArg) {
    const pass = passArg || $("passphrase") && $("passphrase").value;
    if (!pass)
      return;
    if ($("unlockBtn"))
      $("unlockBtn").disabled = true;
    try {
      const sealed = findFile(scanData.tree, "keystore.sealed");
      if (!sealed)
        throw new Error("keystore.sealed not found in " + scanData.root + " \u2014 export it from the Android app (Settings)");
      const bytes = await fetchFile(sealed.path);
      const env = await unsealKeystore(bytes, pass);
      sealedMeta = env;
      sealedSets = traceSets(env);
      passphrase = pass;
      sealedMtime = sealed.mtime;
      sealedPathUsed = sealed.path;
      setStatus(`Unlocked \u2714 \u2014 trace ${sealedSets.filtered.length} pt(s), raw ${sealedSets.raw.length} pt(s) (${sealed.path})`, "ok");
      drawTraceSets(sealedSets);
      if (window.electronSecret) {
        try {
          await window.electronSecret.set(pass);
          if ($("forgetSecretBtn"))
            $("forgetSecretBtn").hidden = false;
          if ($("secretHint"))
            $("secretHint").hidden = false;
        } catch (e) {
        }
      }
    } catch (e) {
      setStatus("Unlock failed: " + e.message, "err");
    } finally {
      if ($("unlockBtn"))
        $("unlockBtn").disabled = false;
    }
  }
  function findFile(node, name) {
    if (node.type === "file" && node.name === name)
      return node;
    for (const c of node.children || []) {
      const r = findFile(c, name);
      if (r)
        return r;
    }
    return null;
  }
  async function importGeojsonText(name, j) {
    const features = j.type === "FeatureCollection" ? j.features : j.type === "Feature" ? [j] : [];
    drawFeatures(features);
    setStatus(`${features.length} point(s) imported from ${name}`, "ok");
  }
  async function importBackupText(name, j) {
    if (!j || j.app?.name !== "FindMe" || !j.exportedAt) {
      setStatus("Backup import failed: not a FindMe backup (missing app.name/exportedAt)", "err");
      return;
    }
    const events = j.events || [];
    backups[name] = j;
    const keys = Object.keys(backups);
    if (keys.length > 20) {
      for (const k of keys.slice(0, keys.length - 20))
        delete backups[k];
    }
    lastImported = name;
    const badge = $("modeBadge");
    if (badge && appMode === "import") {
      badge.textContent = `\u{1F4E5} ${name}`;
      badge.classList.add("import");
    }
    if (appMode === "import")
      setDevTitle(backupTitle(name, j));
    refreshBackupSelectors();
    renderAnalysis(name);
    if (Object.keys(backups).length >= 2)
      renderCompare();
    const filtered = j.traceFiltered || [];
    const raw = j.traceRaw || [];
    if (filtered.length || raw.length) {
      drawTraceSets({ filtered, raw });
      setStatus(`Backup imported: ${name} \u2014 trace displayed (${filtered.length} filtered / ${raw.length} raw pts), ${events.length} events`, "ok");
    } else {
      setStatus(`Backup imported: ${name} (${j.app.version}, ${events.length} events) \u2014 no trace in this export`, "ok");
    }
  }
  async function importBackup(file) {
    const text = await file.text();
    let j;
    try {
      j = JSON.parse(text);
    } catch (e) {
      setStatus("Backup import failed: not valid JSON (" + e.message + ")", "err");
      return;
    }
    await importBackupText(file.name, j);
  }
  async function renderImportHistory() {
    const host = $("importHistory"), sec = $("historySection");
    if (!host || !sec || !window.electronStore)
      return;
    const h = await window.electronStore.historyList();
    sec.hidden = !h.length;
    host.innerHTML = h.length ? h.map((p) => `<button class="hist-item" data-path="${escHtml(p)}" title="${escHtml(p)}">${escHtml(p)}</button>`).join("") : '<p class="hint">none yet</p>';
    host.querySelectorAll(".hist-item").forEach((b) => {
      b.onclick = async () => {
        const r = await window.electronStore.readImport(b.dataset.path);
        if (!r) {
          setStatus("Cannot read " + b.dataset.path + " \u2014 moved or deleted?", "err");
          return;
        }
        await importElectronFile(r);
      };
    });
  }
  async function importElectronFile(r) {
    let j;
    try {
      j = JSON.parse(r.text);
    } catch (e) {
      setStatus("Import failed: not valid JSON (" + e.message + ")", "err");
      return;
    }
    if (j && j.app?.name === "FindMe" && j.exportedAt)
      await importBackupText(r.name, j);
    else
      await importGeojsonText(r.name, j);
    renderImportHistory();
  }
  if (window.electronStore) {
    $("backupFile").addEventListener("click", async (e) => {
      e.preventDefault();
      const r = await window.electronStore.pickImport();
      if (r)
        await importElectronFile(r);
    });
  }
  var appMode = "murena";
  var liveTimer = null;
  var lastImported = null;
  function startLive() {
    if (liveTimer)
      return;
    refreshScan();
    liveTimer = setInterval(refreshScan, 3e4);
  }
  function stopLive() {
    if (liveTimer) {
      clearInterval(liveTimer);
      liveTimer = null;
    }
  }
  function setupTabs() {
    const ti = $("tabImport");
    const tm = $("tabMurena");
    const vi = $("viewImport");
    const vm = $("viewMurena");
    if (!ti || !tm || !vi || !vm)
      return;
    const show = (mode) => {
      clearTrace();
      appMode = mode;
      ti.classList.toggle("on", mode === "import");
      tm.classList.toggle("on", mode === "murena");
      vi.hidden = mode !== "import";
      vm.hidden = mode !== "murena";
      const badge = $("modeBadge");
      if (badge) {
        if (mode === "murena") {
          badge.textContent = "\u{1F534} murena live";
          badge.classList.remove("import");
        } else {
          badge.textContent = lastImported ? `\u{1F4E5} ${lastImported}` : "\u{1F4E5} import backup";
          badge.classList.add("import");
        }
      }
      const anaTab = $("viewAnalysis");
      if (anaTab)
        anaTab.style.display = mode === "murena" ? "none" : "";
      if (mode === "murena") {
        setDevTitle(activeStore ? "\u{1F534} " + deviceTitle(activeStore) : "\u{1F534} murena live");
        startLive();
      } else {
        stopLive();
        if (lastImported && backups[lastImported])
          displayBackup(lastImported, roleOf(lastImported));
        else {
          setDevTitle("\u{1F4E5} import backup");
          const gs = $("geojsonSection");
          if (gs)
            gs.hidden = true;
          analyzePhases();
          setStatus("Import mode \u2014 load a backup JSON to display it", "");
        }
      }
    };
    ti.onclick = () => show("import");
    tm.onclick = () => show("murena");
    show("murena");
  }
  function haversineM(lat1, lon1, lat2, lon2) {
    const R = 6371e3, rad = Math.PI / 180;
    const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }
  function statsOf(arr) {
    const a = arr.filter((v) => typeof v === "number" && isFinite(v));
    if (!a.length)
      return null;
    const mean = a.reduce((s2, v) => s2 + v, 0) / a.length;
    const s = [...a].sort((x, y) => x - y);
    const median = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
    const sd = Math.sqrt(a.reduce((s2, v) => s2 + (v - mean) ** 2, 0) / a.length);
    return { mean, median, sd };
  }
  var fmtSec = (s) => s >= 60 ? `${Math.floor(s / 60)} min ${Math.round(s % 60)} s` : `${Math.round(s)} s`;
  var fmtStat = (st, unit) => st ? `${st.mean.toFixed(1)} / ${st.median.toFixed(1)} / ${st.sd.toFixed(1)} ${unit}` : "\u2014";
  var PHASE_CAT = {
    vehicle: { icon: "\u{1F697}", label: "vehicle", cls: "cat-vehicle" },
    walking: { icon: "\u{1F6B6}", label: "walking", cls: "cat-walking" },
    stopped: { icon: "\u{1F6D1}", label: "stopped", cls: "cat-stopped" },
    unknown: { icon: "\u2753", label: "unknown (no movement property)", cls: "" }
  };
  var lastPhases = [];
  var phaseLayer = null;
  var activePhase = -1;
  function motionThresholds() {
    const st = backups[$("backupSelect")?.value]?.settings || {};
    return {
      vehicle: Number(st.vehicleSpeedMps) || 3,
      walking: Number(st.walkingSpeedMps) || 0.5
    };
  }
  function motionVerdict(p, prev, th) {
    const mv = p.f.properties?.movement;
    if (!mv)
      return { v: "unknown", why: "no movement property" };
    const acc = p.f.properties?.accuracy_m ?? null;
    const prevAcc = prev ? prev.f.properties?.accuracy_m ?? null : null;
    const s = typeof p.f.properties?.steps === "number" ? p.f.properties.steps : null;
    if (mv === "stopped" && s != null && s > 0)
      return { v: "contradicted", why: `stopped but ${s} step(s) recorded` };
    let v = null;
    if (prev && prev.t && p.t > prev.t)
      v = haversineM(prev.lat, prev.lon, p.lat, p.lon) / ((p.t - prev.t) / 1e3);
    if (v == null && p.f.properties?.speed_mps != null)
      v = p.f.properties.speed_mps;
    if (v == null)
      return { v: "unreliable", why: "no speed available" };
    if (mv === "walking" && s != null && s > 0 && v < th.vehicle)
      return { v: "confirmed", why: `${s} step(s) corroborate walking` };
    if (prev && acc != null && prevAcc != null) {
      const d = haversineM(prev.lat, prev.lon, p.lat, p.lon);
      if (d < acc + prevAcc)
        return { v: "unreliable", why: `accuracy circles overlap (\xB1${Math.round(acc)}+${Math.round(prevAcc)} m > ${Math.round(d)} m)` };
    }
    const kmh = (v * 3.6).toFixed(1);
    switch (mv) {
      case "stopped":
        return v < th.walking ? { v: "confirmed" } : { v: "suspect", why: `stopped but moving at ${kmh} km/h` };
      case "walking":
        if (v >= th.vehicle)
          return { v: "contradicted", why: `walking but ${kmh} km/h \u2265 vehicle threshold` };
        return v >= th.walking ? { v: "confirmed" } : { v: "suspect", why: `low speed ${kmh} km/h, no steps` };
      case "vehicle":
        if (v >= th.vehicle)
          return { v: "confirmed" };
        return { v: "suspect", why: `vehicle but only ${kmh} km/h` };
      default:
        return { v: "unknown", why: "unknown label " + mv };
    }
  }
  function analyzePhases() {
    const host = $("phasesView");
    if (!host)
      return;
    const pts = viewMode === "raw" ? rawNavPts.length ? rawNavPts : rawPtsArr : filteredPtsArr;
    const traceLabel = viewMode === "raw" ? "raw trace (final points, provisional excluded)" : "filtered trace (kept points only)";
    if (!pts || pts.length < 3) {
      host.innerHTML = `<h2>\u{1F9ED} Phase analysis \u2014 ${traceLabel}</h2><p class="hint">Needs at least 3 points in the ${viewMode} trace \u2014 unlock the sealed trace or import a backup containing a trace.</p>`;
      return;
    }
    let prevCat = null;
    const th = motionThresholds();
    const rows = pts.map((p, i) => {
      let dt = 0, speed = 0;
      if (i > 0) {
        const q = pts[i - 1];
        dt = (p.t - q.t) / 1e3;
        speed = dt > 0 ? haversineM(q.lat, q.lon, p.lat, p.lon) / dt : 0;
      }
      const mv = p.f.properties?.movement;
      const cat = PHASE_CAT[mv] ? mv : prevCat || "unknown";
      prevCat = cat;
      const verdict = motionVerdict(p, i > 0 ? pts[i - 1] : null, th);
      return { p, i, dt, speed, acc: p.f.properties?.accuracy_m ?? null, cat, verdict };
    });
    const phases = [];
    for (const r of rows) {
      const last = phases[phases.length - 1];
      if (last && last.cat === r.cat)
        last.rows.push(r);
      else
        phases.push({ cat: r.cat, rows: [r] });
    }
    for (const ph of phases) {
      ph.t0 = ph.rows[0].p.t;
      ph.t1 = ph.rows[ph.rows.length - 1].p.t;
    }
    lastPhases = phases;
    const evBackup = backups[$("backupSelect")?.value];
    const evTimes = (evBackup?.events || []).map((e) => Date.parse(e.t || e.timestamp || e.time || e.date || "") || 0).filter((t) => t > 0);
    const catStats = {};
    const catPush = (cat, stA, stS, stI) => {
      const c = catStats[cat] = catStats[cat] || { acc: [], speed: [], si: [] };
      if (stA)
        c.acc.push(stA.median);
      if (stS)
        c.speed.push(stS.median);
      if (stI)
        c.si.push(stI.median);
    };
    const steps = phases.map((ph, n) => {
      const dts = ph.rows.slice(1).map((r) => r.dt);
      const accs = ph.rows.map((r) => r.acc);
      const speeds = ph.rows.slice(1).map((r) => r.speed);
      const sis = ph.rows.map((r) => r.p.f.properties?.sampling_interval_ms).filter((v) => typeof v === "number" && v > 0).map((v) => v / 1e3);
      const dur = ph.rows.length > 1 ? (ph.rows[ph.rows.length - 1].p.t - ph.rows[0].p.t) / 1e3 : 0;
      const stD = statsOf(dts), stA = statsOf(accs), stS = statsOf(speeds), stI = statsOf(sis);
      catPush(ph.cat, stA, stS, stI);
      const t0 = ph.rows[0].p.t, t1 = ph.rows[ph.rows.length - 1].p.t;
      const ev = evTimes.filter((t) => t >= t0 && t <= t1).length;
      const meta = PHASE_CAT[ph.cat] || { icon: "\u2753", label: escHtml(ph.cat), cls: "" };
      const period = `${new Date(t0).toLocaleString(void 0, { hour12: false })} \u2192 ${new Date(t1).toLocaleTimeString(void 0, { hour12: false })}`;
      let distTxt = "";
      if (ph.cat === "vehicle" || ph.cat === "walking") {
        let dist = 0;
        for (let k = 1; k < ph.rows.length; k++) {
          const a = ph.rows[k - 1].p, b = ph.rows[k].p;
          dist += haversineM(a.lat, a.lon, b.lat, b.lon);
        }
        const meanSpeed = dur > 0 ? dist / dur : 0;
        distTxt = `<span>distance: <b>${dist >= 1e3 ? (dist / 1e3).toFixed(2) + " km" : Math.round(dist) + " m"}</b> \xB7 mean speed: <b>${(meanSpeed * 3.6).toFixed(1)} km/h</b> (${meanSpeed.toFixed(1)} m/s)</span>`;
      }
      return `<div class="phase-step ${meta.cls}">
      <div class="phase-head"><span class="phase-icon">${meta.icon}</span>
        <b>#${n + 1} ${meta.label}</b>
        <span class="phase-meta">${ph.rows.length} pts \xB7 ${fmtSec(dur)} \xB7 ${period}${ev ? ` \xB7 \u26A1${ev} event(s)` : ""}</span>
      </div>
      <div class="phase-stats">
        <span>\u0394t mean/med/sd: <b>${fmtStat(stD, "s")}</b></span>
        <span>accuracy mean/med/sd: <b>${fmtStat(stA, "m")}</b></span>
        ${(() => {
        const vs = ph.rows.map((r) => r.verdict.v);
        const c = vs.filter((x2) => x2 === "confirmed").length, s = vs.filter((x2) => x2 === "suspect").length, x = vs.filter((x2) => x2 === "contradicted").length;
        return `<span>motion check: <b>${c}/${ph.rows.length} confirmed</b>${s ? `, ${s} suspect` : ""}${x ? `, ${x} contradicted` : ""}</span>`;
      })()}
        ${distTxt}
      </div>
    </div>`;
    }).join("");
    const catRows = ["vehicle", "walking", "stopped", "unknown"].filter((cat) => phases.some((ph) => ph.cat === cat)).map((cat) => {
      const s = catStats[cat] || { acc: [], speed: [], si: [] };
      const mA = statsOf(s.acc), mS = statsOf(s.speed), mI = statsOf(s.si);
      const meta = PHASE_CAT[cat];
      return `<tr class="${meta.cls}"><td>${meta.icon} ${meta.label}</td><td>${s.acc.length}</td><td>${mA ? mA.median.toFixed(1) + " m" : "\u2014"}</td><td>${mS ? (mS.median * 3.6).toFixed(1) + " km/h" : "\u2014"}</td><td>${mI ? mI.median.toFixed(0) + " s" : "\u2014"}</td></tr>`;
    }).join("");
    const withAcc = Object.entries(catStats).filter(([, v]) => v.acc.length);
    const corr = withAcc.length >= 2 ? (() => {
      const s = withAcc.map(([c, v]) => [PHASE_CAT[c].label, statsOf(v.acc).median]).sort((a, b) => a[1] - b[1]);
      return `Best median accuracy: <b>${s[0][0]}</b> (${s[0][1].toFixed(1)} m) \u2014 worst: <b>${s[s.length - 1][0]}</b> (${s[s.length - 1][1].toFixed(1)} m).`;
    })() : "Not enough phases to correlate motion type and accuracy.";
    host.innerHTML = `
    <h2>\u{1F9ED} Phase analysis \u2014 ${traceLabel}</h2>
    <p class="hint">${pts.length} point(s) of the ${viewMode} trace \u2192 ${phases.length} phase(s), chronological. Motion type read from each point's <code>movement</code> property published by the app (stopped / walking / vehicle, decided on the phone with hysteresis); points without it inherit the previous phase's motion; consecutive points with the same motion type form a phase.</p>
    <div class="card"><h3>Medians per motion type (median of phase medians)</h3>
      <table class="cmp"><tr><th>Motion type</th><th>Phases</th><th>median accuracy</th><th>median speed</th><th>median sampling interval (s)</th></tr>${catRows}</table>
      <p>${corr}</p>
    </div>
    <div class="timeline">${steps}</div>`;
    host.querySelectorAll(".phase-step").forEach((el, n) => {
      el.style.cursor = "pointer";
      el.title = "Click to isolate this phase on the map";
      el.onclick = () => togglePhase(n);
    });
    renderPhaseTimeline();
  }
  function renderPhaseTimeline() {
    const host = $("phaseTimeline");
    if (!host)
      return;
    if (!lastPhases.length) {
      host.innerHTML = "";
      return;
    }
    host.innerHTML = '<h3>\u{1F9ED} Phases <span class="hint">(click to isolate on map)</span></h3>' + lastPhases.map((ph, n) => {
      const meta = PHASE_CAT[ph.cat] || { icon: "\u2753", label: escHtml(ph.cat), cls: "" };
      const t0 = new Date(ph.t0).toLocaleTimeString(void 0, { hour12: false });
      const t1 = new Date(ph.t1).toLocaleTimeString(void 0, { hour12: false });
      return `<div class="phase-mini ${meta.cls}${activePhase === n ? " active" : ""}" data-phase="${n}"><span class="phase-icon">${meta.icon}</span> <b>#${n + 1} ${meta.label}</b><span class="phase-meta">${ph.rows.length} pts \xB7 ${t0}\u2192${t1}</span></div>`;
    }).join("");
    host.querySelectorAll(".phase-mini").forEach((el) => {
      el.onclick = () => togglePhase(+el.dataset.phase);
    });
    document.querySelectorAll(".phase-step").forEach((el, i) => el.classList.toggle("active", i === activePhase));
  }
  function togglePhase(n) {
    if (!map || activePhase === n) {
      clearPhase();
      return;
    }
    const ph = lastPhases[n];
    if (!ph)
      return;
    activePhase = n;
    if (phaseLayer) {
      map.removeLayer(phaseLayer);
      phaseLayer = null;
    }
    phaseLayer = L.layerGroup();
    const latlngs = ph.rows.map((r) => [r.p.lat, r.p.lon]);
    L.polyline(latlngs, { color: "#7c3aed", weight: 5, opacity: 0.85 }).addTo(phaseLayer);
    ph.rows.forEach((r) => {
      L.circleMarker([r.p.lat, r.p.lon], { radius: 6, color: "#7c3aed", fillOpacity: 0.9 }).bindTooltip(fmtTs(r.p.dts || r.p.ts), { direction: "top" }).addTo(phaseLayer);
    });
    if (traceLayer && map.hasLayer(traceLayer))
      map.removeLayer(traceLayer);
    if (rawLayerRef && map.hasLayer(rawLayerRef))
      map.removeLayer(rawLayerRef);
    if (window._rejectedLayer && map.hasLayer(window._rejectedLayer))
      map.removeLayer(window._rejectedLayer);
    phaseLayer.addTo(map);
    map.fitBounds(phaseLayer.getBounds().pad(0.2));
    renderPhaseTimeline();
    renderPhasesView();
    setStatus(`Phase #${n + 1} \u2014 only its ${ph.rows.length} point(s) shown on the map (click again to restore)`, "ok");
  }
  function clearPhase() {
    activePhase = -1;
    if (phaseLayer && map) {
      map.removeLayer(phaseLayer);
      phaseLayer = null;
    }
    syncModeLayers();
    renderPhaseTimeline();
    renderPhasesView();
  }
  function renderPhasesView() {
    if (activePhase >= 0 && lastPhases[activePhase])
      showPhaseDetail(activePhase);
    else
      analyzePhases();
  }
  function showPhaseDetail(n) {
    const host = $("phasesView");
    if (!host)
      return;
    const ph = lastPhases[n];
    if (!ph) {
      analyzePhases();
      return;
    }
    const meta = PHASE_CAT[ph.cat] || { icon: "\u2753", label: escHtml(ph.cat), cls: "" };
    const dts = ph.rows.slice(1).map((r) => r.dt);
    const accs = ph.rows.map((r) => r.acc);
    const speeds = ph.rows.slice(1).map((r) => r.speed);
    const sis = ph.rows.map((r) => r.p.f.properties?.sampling_interval_ms).filter((v) => typeof v === "number" && v > 0).map((v) => v / 1e3);
    const dur = ph.rows.length > 1 ? (ph.rows[ph.rows.length - 1].p.t - ph.rows[0].p.t) / 1e3 : 0;
    let dist = 0;
    for (let k = 1; k < ph.rows.length; k++)
      dist += haversineM(ph.rows[k - 1].p.lat, ph.rows[k - 1].p.lon, ph.rows[k].p.lat, ph.rows[k].p.lon);
    const stD = statsOf(dts), stA = statsOf(accs), stS = statsOf(speeds), stI = statsOf(sis);
    const period = `${new Date(ph.t0).toLocaleString(void 0, { hour12: false })} \u2192 ${new Date(ph.t1).toLocaleTimeString(void 0, { hour12: false })}`;
    const ptRows = ph.rows.map((r) => `<tr><td style="white-space:nowrap">${escHtml(fmtTs(r.p.dts || r.p.ts))}</td><td>${r.acc != null ? Math.round(r.acc) + " m" : "\u2014"}</td><td>${r.i > 0 ? (r.speed * 3.6).toFixed(1) + " km/h" : "\u2014"}</td><td>${r.i > 0 ? r.dt.toFixed(0) + " s" : "\u2014"}</td><td>${r.p.f.properties?.sampling_interval_ms != null ? r.p.f.properties.sampling_interval_ms / 1e3 + " s" : "\u2014"}</td><td class="pt-check ${r.verdict.v}">${r.verdict.v}${r.verdict.why ? " (" + escHtml(r.verdict.why) + ")" : ""}</td><td>${r.p.lat.toFixed(5)}, ${r.p.lon.toFixed(5)}</td></tr>`).join("");
    host.innerHTML = `
    <h2>\u{1F9ED} Phase #${n + 1} \u2014 <span class="${meta.cls}">${meta.icon} ${meta.label}</span></h2>
    <p><button id="phaseResetBtn" class="mini">\u21BA Reset \u2014 show all phases</button></p>
    <div class="card"><h3>Phase stats</h3><div class="kv">
      ${kv("Period", period)}
      ${kv("Points", String(ph.rows.length))}
      ${kv("Duration", fmtSec(dur))}
      ${kv("Distance", dist >= 1e3 ? (dist / 1e3).toFixed(2) + " km" : Math.round(dist) + " m")}
      ${kv("\u0394t mean/med/sd", fmtStat(stD, "s"))}
      ${kv("accuracy mean/med/sd", fmtStat(stA, "m"))}
      ${kv("speed median", stS ? (stS.median * 3.6).toFixed(1) + " km/h" : "\u2014")}
      ${kv("sampling interval median", stI ? stI.median.toFixed(0) + " s" : "\u2014")}
      ${(() => {
      const vs = ph.rows.map((r) => r.verdict);
      const c = vs.filter((v) => v.v === "confirmed").length, s = vs.filter((v) => v.v === "suspect").length, x = vs.filter((v) => v.v === "contradicted").length, u = vs.filter((v) => v.v === "unreliable").length;
      const bad = vs.filter((v) => v.v === "contradicted" || v.v === "suspect").map((v) => v.why).filter(Boolean);
      return kv("motion check", `${c}/${ph.rows.length} confirmed${s ? `, ${s} suspect` : ""}${x ? `, ${x} contradicted` : ""}${u ? `, ${u} unreliable` : ""}` + (bad.length ? " \u2014 " + bad.slice(0, 3).join("; ") : ""));
    })()}
    </div></div>
    <div class="card"><h3>Points of this phase (${ph.rows.length})</h3>
      <div class="ev-scroll"><table class="cmp">
        <tr><th>datetime</th><th>accuracy</th><th>speed</th><th>\u0394t</th><th>sampling interval</th><th>motion check</th><th>lat, lon</th></tr>${ptRows}
      </table></div>
    </div>`;
    const rb = $("phaseResetBtn");
    if (rb)
      rb.onclick = () => clearPhase();
  }
  var backups = {};
  function analyzeBackup(j) {
    const log = j.diagnosticLog || "";
    const lines = log.split("\n");
    const fix = { count: 0, sumMs: 0, maxMs: 0, sumAcc: 0, accCount: 0, byProvider: {} };
    const reused = { count: 0, sumAge: 0, maxAge: 0 };
    let offline = 0, daemon = 0, errors = 0;
    for (const ln of lines) {
      let m = ln.match(/fresh (?:fused )?fix in (\d+) ms, provider=(\w+), accuracy=(-?[\d.]+) m/);
      if (m) {
        const ms = +m[1], prov = m[2], acc = +m[3];
        fix.count++;
        fix.sumMs += ms;
        fix.maxMs = Math.max(fix.maxMs, ms);
        if (acc >= 0) {
          fix.sumAcc += acc;
          fix.accCount++;
        }
        fix.byProvider[prov] = (fix.byProvider[prov] || 0) + 1;
        continue;
      }
      m = ln.match(/reused (?:fused )?last known \(age (\d+) s\)|fallback to last known \(age (\d+) s\)/);
      if (m) {
        const age = +(m[1] || m[2]);
        reused.count++;
        reused.sumAge += age;
        reused.maxAge = Math.max(reused.maxAge, age);
        continue;
      }
      if (/cycle error \(position queued\)/.test(ln))
        offline++;
      if (/daemon: position published/.test(ln))
        daemon++;
      if (/error|erreur/i.test(ln))
        errors++;
    }
    const events = j.events || [];
    const evByType = {};
    for (const e of events) {
      const t = e.type || e.event || "unknown";
      evByType[t] = (evByType[t] || 0) + 1;
    }
    const sensorNames = (j.sensors?.names || []).map((s) => String(s).toLowerCase());
    const hasAccel = sensorNames.some((s) => s.includes("accelerometer") || s.includes("acceleration"));
    const providers = j.locationProviders || [];
    const gpsOn = providers.some((p) => /gps/.test(p.name) && p.enabled);
    const netOn = providers.some((p) => /network/.test(p.name) && p.enabled);
    return {
      app: j.app,
      exportedAt: j.exportedAt,
      device: j.device || {},
      settings: j.settings || {},
      fix,
      reused,
      offline,
      daemon,
      errors,
      evByType,
      eventCount: events.length,
      sensorCount: j.sensors?.count ?? 0,
      hasAccel,
      gpsOn,
      netOn
    };
  }
  function fmtMs(x) {
    return x >= 1e3 ? (x / 1e3).toFixed(1) + " s" : Math.round(x) + " ms";
  }
  function showView(v) {
    const mapWrap = $("mapWrap"), rv = $("reportView"), pv = $("phasesView"), cv = $("compareView");
    const bMap = $("viewMap"), bAna = $("viewAnalysis"), bPh = $("viewPhases");
    if (!mapWrap || !rv || !cv)
      return;
    mapWrap.hidden = v !== "map";
    rv.hidden = v !== "analysis";
    if (pv)
      pv.hidden = v !== "phases";
    cv.hidden = v !== "compare";
    bMap && bMap.classList.toggle("on", v === "map");
    bAna && bAna.classList.toggle("on", v === "analysis");
    bPh && bPh.classList.toggle("on", v === "phases");
    if (v === "map" && map)
      setTimeout(() => map.invalidateSize(), 50);
  }
  function setupViewTabs() {
    $("viewMap") && ($("viewMap").onclick = () => showView("map"));
    $("viewAnalysis") && ($("viewAnalysis").onclick = () => showView("analysis"));
    $("viewPhases") && ($("viewPhases").onclick = () => showView("phases"));
  }
  var kv = (k, v) => `<div><b>${escHtml(k)}</b></div><div>${escHtml(String(v))}</div>`;
  function renderAnalysis(name) {
    const j = backups[name];
    const rv = $("reportView");
    if (!j || !rv)
      return;
    const a = analyzeBackup(j);
    const avgFix = a.fix.count ? a.fix.sumMs / a.fix.count : 0;
    const avgAcc = a.fix.accCount ? a.fix.sumAcc / a.fix.accCount : 0;
    const avgReuse = a.reused.count ? a.reused.sumAge / a.reused.count : 0;
    const reusePct = a.fix.count + a.reused.count ? Math.round(100 * a.reused.count / (a.fix.count + a.reused.count)) : 0;
    const implications = [];
    if (avgFix > 5e3)
      implications.push(`Slow fixes (avg ${fmtMs(avgFix)}): the map updates late after each refresh.`);
    if (reusePct > 30)
      implications.push(`${reusePct}% of positions are reused last-known (avg age ${Math.round(avgReuse)} s): markers can lag behind the real position.`);
    if (avgAcc > 100)
      implications.push(`Low accuracy (avg \xB1${Math.round(avgAcc)} m): wide uncertainty circles, noisy trace.`);
    if (!a.gpsOn && a.netOn)
      implications.push("GPS off: network-only fixes \u2192 accuracy of several km at cold start.");
    if (!a.hasAccel)
      implications.push("No accelerometer: movement detection falls back to GPS speed only \u2192 coarser adaptive intervals.");
    if (a.offline > 0)
      implications.push(`${a.offline} offline cycle(s): positions were queued locally and sent later (possible gaps).`);
    if (a.daemon > 0)
      implications.push(`${a.daemon} daemon publish(es): recording worked with the app closed.`);
    if (a.errors > 0)
      implications.push(`${a.errors} error line(s) in the log.`);
    if (a.settings.recordingActive === false)
      implications.push("Recording was OFF at export time.");
    const provStr = Object.entries(a.fix.byProvider).map(([p, c]) => `${p}: ${c}`).join(", ") || "none";
    const EV_ICON = { alarm_wake: "\u23F0", significant_motion: "\u{1F300}", movement_state: "\u{1F501}", recording: "\u23FA", refresh: "\u{1F504}" };
    const EV_TRIGGERS = {
      alarm_wake: "GPS refresh \u2014 full cycle",
      manual_refresh: "GPS refresh \u2014 full cycle (on demand)",
      significant_motion: "GPS refresh \u2014 motion cycle (unless debounced)",
      movement_state: "no GPS \u2014 motion label / interval update only",
      recording_on: "recording only \u2014 no GPS",
      recording_off: "recording only \u2014 no GPS",
      recording_gap: "info only \u2014 no trigger",
      pairing_completed: "info only \u2014 no trigger",
      heartbeat: "no GPS fix \u2014 re-publish of the kept position only"
    };
    const trigFor = (t, et, pts) => {
      if (t === "significant_motion" && et > 0) {
        const after = pts.filter((p) => p.t > et);
        if (after.length)
          return "motion cycle ran \u2014 GPS point recorded after the event";
        const before = pts.filter((p) => p.t <= et).pop();
        if (before)
          return `debounced \u2014 a cycle ran ${Math.round((et - before.t) / 1e3)} s before, no GPS point after`;
        return "no GPS point recorded (debounced or fix failed)";
      }
      if ((t === "alarm_wake" || t === "manual_refresh") && et > 0) {
        return pts.some((p) => p.t > et) ? "GPS refresh \u2014 point recorded after the event" : "no GPS point recorded after the event";
      }
      return EV_TRIGGERS[t] || Object.entries(EV_TRIGGERS).find(([k]) => t.includes(k))?.[1] || "\u2014";
    };
    const rawPts = (j.traceRaw || []).map((f) => ({ t: Date.parse(f.properties?.timestamp || "") || 0, ts: f.properties?.timestamp || "", acc: f.properties?.accuracy_m, mv: f.properties?.movement })).filter((p) => p.t > 0).sort((a2, b) => a2.t - b.t);
    const assocPts = (t) => rawPts.filter((p) => p.t >= t - 6e4 && p.t <= t + 3e5);
    const fmtPt = (p) => `${new Date(p.t).toLocaleTimeString(void 0, { hour12: false })}` + (p.acc != null ? ` \xB1${Math.round(p.acc)}m` : "") + (p.mv ? ` ${PHASE_CAT[p.mv]?.icon || ""}` : "");
    const evRows = (j.events || []).slice().sort((x, y) => String(x.ts || x.timestamp || "").localeCompare(String(y.ts || y.timestamp || ""))).map((e) => {
      const t = e.type || e.event || "unknown";
      const icon = Object.entries(EV_ICON).find(([k]) => t.includes(k))?.[1] || "\u2022";
      const et = Date.parse(e.ts || e.timestamp || "") || 0;
      const pts = et > 0 ? assocPts(et) : [];
      const ptsTxt = pts.length ? `${pts.length} pt(s): ` + pts.slice(0, 3).map(fmtPt).join(" \xB7 ") + (pts.length > 3 ? " \u2026" : "") : rawPts.length ? "\u2014" : "no trace in backup";
      return `<tr><td style="white-space:nowrap">${escHtml(fmtTs(e.ts || e.timestamp || ""))}</td><td>${icon} <b>${escHtml(t)}</b></td><td>${escHtml(trigFor(t, et, pts))}</td><td>${escHtml(e.detail || "")}</td><td>${escHtml(ptsTxt)}</td></tr>`;
    }).join("");
    rv.innerHTML = `
    <h2>\u{1F4CB} Backup analysis \u2014 ${escHtml(name)}</h2>
    <div class="card"><h3>Device &amp; app</h3><div class="kv">
      ${kv("App", `${a.app?.name || "FindMe"} ${a.app?.version || "?"} (build ${a.app?.versionCode ?? "?"})`)}
      ${kv("Exported at", a.exportedAt)}
      ${kv("Phone", `${a.device.manufacturer || "?"} ${a.device.model || "?"} \u2014 Android ${a.device.android || "?"} (API ${a.device.sdkInt ?? "?"})`)}
      ${kv("Performance", `${a.device.totalRamMb ?? "?"} MB RAM \xB7 ${a.device.cores ?? "?"} cores \xB7 ${a.sensorCount} sensors \xB7 accelerometer ${a.hasAccel ? "yes" : "NO"}`)}
      ${kv("Location providers", `GPS ${a.gpsOn ? "on" : "OFF"} \xB7 network ${a.netOn ? "on" : "OFF"}`)}
    </div></div>
    <div class="card"><h3>Measured positions (from the diagnostic log)</h3><div class="kv">
      ${kv("Fresh fixes", `${a.fix.count} \u2014 avg latency ${fmtMs(avgFix)} (max ${fmtMs(a.fix.maxMs)}), avg accuracy \xB1${Math.round(avgAcc)} m`)}
      ${kv("Fix providers", provStr)}
      ${kv("Reused last-known", `${a.reused.count} (avg age ${Math.round(avgReuse)} s, max ${a.reused.maxAge} s)`)}
      ${kv("Offline cycles / daemon / errors", `${a.offline} / ${a.daemon} / ${a.errors}`)}
      ${kv("Events", `${a.eventCount} (${Object.entries(a.evByType).map(([t, c]) => `${t}\xD7${c}`).join(", ") || "none"})`)}
    </div></div>
    <div class="card"><h3>Events \u2014 date &amp; type (${a.eventCount})</h3>
      <div class="ev-scroll"><table class="cmp">
        <tr><th>Date</th><th>Type</th><th>Triggers</th><th>Detail</th><th>Associated point(s)</th></tr>
        ${evRows || '<tr><td colspan="5">No events in this backup \u2014 enable the "events" category in the app export.</td></tr>'}
      </table></div>
    </div>
    <div class="card"><h3>App settings at export</h3><div class="kv">
      ${kv("Retention", `${a.settings.retentionDays} days`)}
      ${kv("Refresh intervals", `vehicle ${a.settings.intervalVehicle} \xB7 walking ${a.settings.intervalWalking} \xB7 stopped ${a.settings.intervalStopped}`)}
      ${kv("Recording active", a.settings.recordingActive)}
    </div></div>
    <div class="card implications"><h3>\u2192 What this means for FindMe results</h3><ul>
      ${implications.length ? implications.map((s) => `<li>${escHtml(s)}</li>`).join("") : "<li>Nothing abnormal detected.</li>"}
    </ul></div>`;
    showView("analysis");
  }
  function refreshBackupSelectors() {
    const names = Object.keys(backups);
    for (const id of ["backupSelect", "refSelect"]) {
      const sel = $(id);
      if (!sel)
        continue;
      sel.innerHTML = names.map((n) => `<option>${escHtml(n)}</option>`).join("");
    }
    if (names.length >= 2 && $("refSelect"))
      $("refSelect").value = names[0];
    if (names.length && $("backupSelect"))
      $("backupSelect").value = names[names.length - 1];
  }
  function roleOf(name) {
    return name && $("refSelect") && name === $("refSelect").value ? "reference" : "compared";
  }
  function backupTitle(name, j) {
    const d = j?.device || {};
    const dev = [d.manufacturer, d.model].filter(Boolean).join(" ") || (d.model || "");
    return `\u{1F4E5} ${name}` + (dev ? ` \u2014 ${dev}` : "");
  }
  function displayBackup(name, role) {
    if (!backups[name])
      return;
    if (appMode === "import")
      setDevTitle(backupTitle(name, backups[name]));
    if ($("backupSelect"))
      $("backupSelect").value = name;
    renderAnalysis(name);
    const j = backups[name];
    const filtered = j.traceFiltered || [], raw = j.traceRaw || [];
    if (filtered.length || raw.length)
      drawTraceSets({ filtered, raw });
    else
      clearTrace();
    const badge = $("roleBadge");
    if (badge)
      badge.textContent = `displaying: ${role || roleOf(name)} \u2014 ${name}`;
    setStatus(`Displaying ${role || roleOf(name)}: ${name}${filtered.length || raw.length ? ` (trace ${filtered.length}/${raw.length} pts)` : " (no trace in this export)"}`, "ok");
  }
  function renderCompare() {
    const refName = $("refSelect")?.value;
    const cmpName = $("backupSelect")?.value;
    const host = $("compareTable");
    if (!host || !refName || !cmpName || !backups[refName] || !backups[cmpName])
      return;
    const r = analyzeBackup(backups[refName]);
    const c = analyzeBackup(backups[cmpName]);
    const avgFix = (a) => a.fix.count ? a.fix.sumMs / a.fix.count : 0;
    const avgAcc = (a) => a.fix.accCount ? Math.round(a.fix.sumAcc / a.fix.accCount) : 0;
    const row = (label, rv, cv) => {
      const diff = String(rv) !== String(cv);
      return `<tr><td>${escHtml(label)}</td><td class="${diff ? "diff" : ""}">${escHtml(String(rv))}</td><td class="${diff ? "diff" : ""}">${escHtml(String(cv))}</td></tr>`;
    };
    host.innerHTML = `
    <h2>\u2696\uFE0F Compare: ${escHtml(refName)} (reference) vs ${escHtml(cmpName)}</h2>
    <p class="hint">Cells highlighted in yellow differ between the two phones \u2014 these are the likely causes of different FindMe behavior.</p>
    <table class="cmp">
      <tr><th>Metric</th><th>Reference (${escHtml(refName)})</th><th>Compared (${escHtml(cmpName)})</th></tr>
      ${row("App version", r.app?.version, c.app?.version)}
      ${row("Device", `${r.device.manufacturer} ${r.device.model}`, `${c.device.manufacturer} ${c.device.model}`)}
      ${row("Android / API", `${r.device.android}/${r.device.sdkInt}`, `${c.device.android}/${c.device.sdkInt}`)}
      ${row("RAM (MB)", r.device.totalRamMb, c.device.totalRamMb)}
      ${row("CPU cores", r.device.cores, c.device.cores)}
      ${row("Sensors", r.sensorCount, c.sensorCount)}
      ${row("Accelerometer", r.hasAccel, c.hasAccel)}
      ${row("GPS provider on", r.gpsOn, c.gpsOn)}
      ${row("Fresh fixes", r.fix.count, c.fix.count)}
      ${row("Avg fix latency", fmtMs(avgFix(r)), fmtMs(avgFix(c)))}
      ${row("Avg accuracy (m)", avgAcc(r), avgAcc(c))}
      ${row("Reused last-known", r.reused.count, c.reused.count)}
      ${row("Offline cycles", r.offline, c.offline)}
      ${row("Daemon publishes", r.daemon, c.daemon)}
      ${row("Log errors", r.errors, c.errors)}
      ${row("Events", r.eventCount, c.eventCount)}
      ${row("Retention (days)", r.settings.retentionDays, c.settings.retentionDays)}
      ${row("Intervals vehicle/walk/stop", `${r.settings.intervalVehicle}/${r.settings.intervalWalking}/${r.settings.intervalStopped}`, `${c.settings.intervalVehicle}/${c.settings.intervalWalking}/${c.settings.intervalStopped}`)}
    </table>`;
  }
  function setStatus(msg, cls) {
    const s = $("unlockStatus") || $("davStatus");
    if (!s)
      return;
    s.textContent = msg;
    s.className = "status " + (cls || "");
  }
  $("unlockBtn") && ($("unlockBtn").onclick = () => unlock());
  $("refreshBtn").onclick = refreshScan;
  $("backupFile").onchange = (e) => {
    const f = e.target.files[0];
    if (f)
      importBackup(f);
  };
  $("advCompareBtn").onclick = () => {
    $("comparePickers").hidden = false;
    showView("compare");
    if (Object.keys(backups).length < 2) {
      const ct = $("compareTable");
      if (ct)
        ct.innerHTML = '<p class="hint">Choose the 2 backup JSON files above (reference = dev phone, compared = other phone).</p>';
    }
  };
  async function loadCompareFile(input) {
    const f = input.files && input.files[0];
    if (!f)
      return;
    await importBackup(f);
    if (Object.keys(backups).length >= 2) {
      refreshBackupSelectors();
      renderCompare();
    }
  }
  $("refFile").onchange = (e) => loadCompareFile(e.target);
  $("cmpFile").onchange = (e) => loadCompareFile(e.target);
  $("viewRefBtn").onclick = () => displayBackup($("refSelect").value, "reference");
  $("viewCmpBtn").onclick = () => displayBackup($("backupSelect").value, "compared");
  setupTabs();
  setupViewTabs();
  $("backupSelect").onchange = () => {
    renderAnalysis($("backupSelect").value);
    renderCompare();
    analyzePhases();
  };
  $("refSelect").onchange = () => renderCompare();
  $("followBtn").onclick = () => {
    followPosition = true;
    updateFollowBtn();
    if (sealedSets && appMode === "murena")
      drawTraceSets(sealedSets);
  };
  $("modeFiltered").onclick = () => setViewMode("filtered");
  $("modeRaw").onclick = () => setViewMode("raw");
  $("deviceSelect").onchange = (e) => {
    if (e.target.value)
      selectStore(e.target.value);
  };
  async function doDavConnect(creds) {
    const st = $("davStatus");
    const modalSt = $("pairModalStatus");
    const say = (msg) => {
      if (st)
        st.textContent = msg;
      if (modalSt)
        modalSt.textContent = msg;
    };
    say("Connecting\u2026");
    try {
      const server = creds && creds.server || $("davServer") && $("davServer").value.trim() || "https://murena.io";
      const login = creds && creds.login || $("davEmail") && $("davEmail").value.trim();
      const password = creds && creds.password || $("davPassword") && $("davPassword").value;
      if (!login || !password)
        throw new Error("e-mail and app password required");
      const r = await apiFetch("/api/webdav/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ server, login, password })
      });
      const j = await r.json();
      if (!r.ok)
        throw new Error(j.error || "HTTP " + r.status);
      davConnected = true;
      davRoot = (creds && creds.root || $("davRoot") && $("davRoot").value.trim() || "FindMe").replace(/^\/+|\/+$/g, "");
      if ($("davPassword"))
        $("davPassword").value = "";
      $("davDisconnectBtn").hidden = false;
      setDevTitle("\u{1F310} " + login + " \u2014 " + davRoot);
      say("Connected \u2714 \u2014 " + j.base);
      lastDavCreds = { server, login, password, root: davRoot };
      const credJson = JSON.stringify(lastDavCreds);
      if (window.electronWebdav)
        window.electronWebdav.set(credJson).catch(() => {
        });
      else {
        try {
          sessionStorage.setItem("findme.dav", credJson);
        } catch (e) {
        }
      }
      await refreshScan();
      return true;
    } catch (e) {
      say("Connection failed: " + e.message);
      return false;
    }
  }
  function showFolders() {
    const f = $("foldersSection");
    if (f)
      f.hidden = false;
  }
  function hideFolders() {
    const f = $("foldersSection");
    if (f)
      f.hidden = true;
  }
  var pairing = null;
  var b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
  var unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  var utf8 = (s) => new TextEncoder().encode(s);
  async function davFileText(p) {
    const r = await apiFetch("/api/webdav/file?path=" + encodeURIComponent(p));
    if (!r.ok)
      throw new Error(p + " \u2192 HTTP " + r.status);
    return r.text();
  }
  async function davPutFile(p, text) {
    const r = await apiFetch("/api/webdav/file?path=" + encodeURIComponent(p), { method: "PUT", body: text });
    if (!r.ok)
      throw new Error("PUT " + p + " \u2192 HTTP " + r.status);
  }
  async function davDeleteFile(p) {
    const r = await apiFetch("/api/webdav/file?path=" + encodeURIComponent(p), { method: "DELETE" });
    if (!r.ok)
      throw new Error("DELETE " + p + " \u2192 HTTP " + r.status);
  }
  async function pairingFingerprint(pubB64) {
    const digest = await crypto.subtle.digest("SHA-256", unb64(pubB64));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").replace(/(.{4})/g, "$1 ").trim();
  }
  function openPairModal() {
    $("pairModal").hidden = false;
    $("pairModalClose").hidden = true;
    $("pairModalCancel").hidden = false;
    setModalBusy(false);
    if (davConnected)
      startPairSession();
    else
      renderConnectStep();
  }
  async function closePairModal(cancelled) {
    if (pairing) {
      if (pairing.pollTimer)
        clearInterval(pairing.pollTimer);
      await cancelPairing(true);
    }
    $("pairModal").hidden = true;
    if (cancelled) {
      if (!sealedSets)
        hideFolders();
      try {
        await apiFetch("/api/webdav/logout");
      } catch (e) {
      }
      davConnected = false;
      $("davDisconnectBtn").hidden = true;
      $("davStatus").textContent = "Disconnected.";
    }
  }
  function renderConnectStep() {
    $("pairModalBody").innerHTML = `
    <p class="pair-step-title">1/ Connect to your Murena account</p>
    <p class="hint">Murena e-mail + <b>app password</b> (Murena \u2192 Settings \u2192 Security). Used only to
    reach your own workspace over TLS; stored in the OS keychain on this desktop.</p>
    <input type="text" id="davEmail" placeholder="Murena e-mail" autocomplete="off">
    <input type="password" id="davPassword" placeholder="WebDAV app password" autocomplete="off">
    <details><summary class="hint">Advanced (server, root folder)</summary>
      <input type="text" id="davServer" placeholder="https://murena.io" autocomplete="off">
      <input type="text" id="davRoot" placeholder="Remote root folder (default: FindMe)" autocomplete="off">
    </details>
    <p><button id="pairConnectBtn" class="primary">Connect</button></p>
    <span id="pairModalStatus" class="status"></span>`;
    $("pairConnectBtn").onclick = async () => {
      const creds = {
        login: ($("davEmail") && $("davEmail").value || "").trim(),
        password: $("davPassword") && $("davPassword").value || "",
        server: $("davServer") && $("davServer").value.trim() || "",
        root: $("davRoot") && $("davRoot").value.trim() || ""
      };
      $("pairConnectBtn").disabled = true;
      renderCheckStep();
      const ok = await doDavConnect(creds);
      if (ok)
        startPairSession();
      else {
        renderConnectStep();
        const s = $("pairModalStatus");
        if (s)
          s.textContent = $("davStatus").textContent;
      }
    };
  }
  function setModalBusy(busy) {
    document.querySelectorAll("#pairModal .modal-actions button").forEach((b) => {
      if (b.id !== "pairModalCancel")
        b.disabled = busy;
    });
  }
  function renderCheckStep() {
    setModalBusy(true);
    $("pairModalBody").innerHTML = `<p class="pair-step-title">2/ Checking the connection\u2026</p>
     <p><span class="spinner"></span><span class="pair-wait-text">Contacting Murena and reading your workspace\u2026</span></p>`;
  }
  function startPairSession() {
    if (pairing && pairing.pollTimer)
      clearInterval(pairing.pollTimer);
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    const code = String(1e5 + crypto.getRandomValues(new Uint32Array(1))[0] % 9e5);
    pairing = { id, code, passphrase: null, path: `${davRoot}/pairing/${id}.json`, phase: "wait-key", published: false, done: false, tries: 0, pollTimer: null };
    if (scanData) {
      const stale = findFile(scanData.tree, "keystore.sealed.viewer");
      if (stale)
        davDeleteFile(stale.path).catch(() => {
        });
    }
    renderQrStep();
  }
  function renderQrStep() {
    setModalBusy(false);
    $("pairModalBody").innerHTML = `
    <p class="pair-step-title">3/ Scan this QR code with the FindMe app</p>
    <p class="hint">On your phone: <b>FindMe \u2192 Settings \u2192 \u201CPair a desktop app\u2026\u201D</b> \u2192 scan the code.
    If the app is not connected to Murena yet, it will guide you to connect or create an account.</p>
    <div id="pairQr" style="text-align:center"></div>
    <p style="text-align:center"><button id="pairShowCode" class="mini">use the 6-digit code instead</button></p>
    <p class="pair-code" id="pairCode" hidden></p>
    <input type="text" id="phonePubInput" placeholder="Phone pairing key \u2014 only if the app shows one" autocomplete="off">
    <p class="hint" id="phoneFingerprint"></p>
    <p><span class="spinner"></span><span class="pair-wait-text">Waiting for your phone\u2026</span></p>
    <span id="pairModalStatus" class="status"></span>`;
    if (typeof qrcode === "function") {
      const qr = qrcode(0, "M");
      qr.addData("findme-pair://" + pairing.id + "?code=" + pairing.code);
      qr.make();
      $("pairQr").innerHTML = qr.createImgTag(4, 8);
    }
    $("pairShowCode").onclick = () => {
      $("pairCode").hidden = false;
      $("pairCode").textContent = pairing.code;
      $("pairShowCode").hidden = true;
    };
    pairing.pollTimer = setInterval(pollPairing, 3e3);
  }
  function setWaitText(html) {
    const el = document.querySelector("#pairModalBody .pair-wait-text");
    if (el)
      el.innerHTML = html;
  }
  function renderDoneStep() {
    setModalBusy(false);
    $("pairModalCancel").hidden = true;
    $("pairModalClose").hidden = false;
    $("pairModalClose").disabled = false;
    showFolders();
    if (window.electronWebdav && lastDavCreds) {
      window.electronWebdav.set(JSON.stringify(lastDavCreds)).catch(() => {
      });
    }
    $("pairModalBody").innerHTML = `<p class="pair-step-title">\u2714 Paired!</p>
     <p class="pair-wait-text">Your phone handed a fresh key to this desktop \u2014 the trace is now unlocked
     here (key stored in the OS keychain). Compare the fingerprint shown by the app with the one shown
     during pairing.</p>`;
  }
  function renderFailedStep(msg) {
    if (pairing)
      cancelPairing(true);
    hideFolders();
    setModalBusy(false);
    $("pairModalCancel").hidden = true;
    $("pairModalClose").hidden = false;
    $("pairModalClose").disabled = false;
    $("pairModalBody").innerHTML = `<p class="pair-step-title">\u2716 Pairing failed</p>
     <p class="pair-wait-text">${escHtml(msg)}</p>
     <p><button id="pairRetryBtn">Retry</button></p>`;
    $("pairRetryBtn").onclick = () => {
      if (davConnected)
        startPairSession();
      else
        renderConnectStep();
    };
  }
  async function cancelPairing(silent) {
    if (!pairing)
      return;
    clearInterval(pairing.pollTimer);
    if (pairing.published) {
      try {
        await davDeleteFile(pairing.path);
      } catch (e) {
      }
    }
    pairing = null;
  }
  async function pollPairing() {
    if (!pairing || pairing.done)
      return;
    pairing.tries++;
    try {
      if (pairing.phase === "wait-key") {
        let phonePub = ($("phonePubInput") && $("phonePubInput").value || "").trim();
        if (!phonePub) {
          try {
            const j = JSON.parse(await davFileText(`${davRoot}/pairing/phone-pub.json`));
            phonePub = (j.pub || "").trim();
          } catch (e) {
            return;
          }
        }
        await publishPairingFile(phonePub);
        return;
      }
      if (pairing.tries > 200) {
        clearInterval(pairing.pollTimer);
        renderFailedStep("The phone did not complete the pairing after 10 minutes.");
        return;
      }
      if (!pairing.viewerSealedPath) {
        const viewerSealed = scanData && findFile(scanData.tree, "keystore.sealed.viewer");
        if (viewerSealed)
          pairing.viewerSealedPath = viewerSealed.path;
        else {
          const pos = scanData && findFile(scanData.tree, "pos.bin");
          if (pos)
            pairing.viewerSealedPath = pos.path.slice(0, -"pos.bin".length) + "keystore.sealed.viewer";
          else
            return;
        }
      }
      const r = await apiFetch("/api/webdav/file?path=" + encodeURIComponent(pairing.viewerSealedPath));
      if (r.status === 404)
        return;
      if (!r.ok)
        return;
      pairing.done = true;
      clearInterval(pairing.pollTimer);
      const bytes = new Uint8Array(await r.arrayBuffer());
      const env = await unsealKeystore(bytes, pairing.passphrase);
      sealedMeta = env;
      sealedSets = traceSets(env);
      passphrase = pairing.passphrase;
      sealedPathUsed = pairing.viewerSealedPath;
      drawTraceSets(sealedSets);
      if (window.electronSecret) {
        try {
          await window.electronSecret.set(pairing.passphrase);
          if ($("forgetSecretBtn"))
            $("forgetSecretBtn").hidden = false;
        } catch (e) {
        }
      }
      try {
        await davDeleteFile(pairing.path);
      } catch (e) {
      }
      renderDoneStep();
      setStatus("Paired with the FindMe app \u2714 \u2014 trace unlocked", "ok");
    } catch (e) {
      if (/HTTP/.test(e.message))
        return;
      clearInterval(pairing.pollTimer);
      renderFailedStep(e.message);
    }
  }
  async function publishPairingFile(phonePub) {
    const fp = $("phoneFingerprint");
    if (fp)
      fp.textContent = "Phone fingerprint: " + await pairingFingerprint(phonePub) + " \u2014 compare with the app";
    const passphrase2 = b64(crypto.getRandomValues(new Uint8Array(32)));
    const kp = X25519.generateKeyPair();
    const shared = X25519.sharedKey(kp.privateKey, unb64(phonePub));
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const iter = 6e5;
    const keyMat = await crypto.subtle.importKey("raw", new Uint8Array([...shared, ...utf8(pairing.code)]), "PBKDF2", false, ["deriveKey"]);
    const aesKey = await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations: iter },
      keyMat,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt"]
    );
    const payload = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, utf8(passphrase2));
    const file = {
      v: 1,
      id: pairing.id,
      createdAt: Date.now(),
      ttlSec: 600,
      iter,
      viewerPub: b64(kp.publicKey),
      salt: b64(salt),
      nonce: b64(nonce),
      payload: b64(payload)
    };
    await davPutFile(pairing.path, JSON.stringify(file));
    pairing.passphrase = passphrase2;
    pairing.published = true;
    pairing.phase = "wait-seal";
    pairing.tries = 0;
    setWaitText("Pairing request sent \u2014 waiting for the phone to confirm (enter the 6-digit code there if it asks)\u2026");
  }
  $("pairBtn").onclick = openPairModal;
  $("pairModalCancel").onclick = () => closePairModal(true);
  $("pairModalClose").onclick = () => closePairModal(false);
  function dismissPairModal() {
    if ($("pairModal").hidden)
      return;
    if ($("pairModalClose").hidden)
      closePairModal(true);
    else
      closePairModal(false);
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape")
      dismissPairModal();
  });
  $("pairModal").addEventListener("click", (e) => {
    if (e.target === e.currentTarget)
      dismissPairModal();
  });
  $("davDisconnectBtn").onclick = async () => {
    await cancelPairing(true);
    await apiFetch("/api/webdav/logout");
    davConnected = false;
    lastDavCreds = null;
    $("davDisconnectBtn").hidden = true;
    setDevTitle("\u{1F534} murena live");
    $("davStatus").textContent = "Disconnected.";
    hideFolders();
    await refreshScan();
  };
  $("rejectedToggle").onclick = () => setRejectedVisible(!rejectedOn);
  $("downloadGeojson").onclick = downloadGeojson;
  function toggleDock(cls) {
    document.body.classList.toggle(cls);
    setTimeout(() => map.invalidateSize(), 60);
  }
  $("leftCollapse").onclick = () => toggleDock("left-collapsed");
  $("leftTab").onclick = () => toggleDock("left-collapsed");
  $("rightCollapse").onclick = () => toggleDock("right-collapsed");
  $("rightTab").onclick = () => toggleDock("right-collapsed");
  async function boot() {
    await refreshScan();
    if (window.electronStore)
      renderImportHistory();
    if (window.electronSecret) {
      try {
        const r = await window.electronSecret.get();
        if (r && r.available && r.value) {
          if ($("forgetSecretBtn"))
            $("forgetSecretBtn").hidden = false;
          await unlock(r.value);
        }
      } catch (e) {
      }
    }
    if (window.electronWebdav) {
      try {
        const r = await window.electronWebdav.get();
        if (r && r.available && r.value) {
          const c = JSON.parse(r.value);
          if (c && c.login && c.password) {
            await doDavConnect(c);
          }
        }
      } catch (e) {
      }
    } else {
      try {
        const s = sessionStorage.getItem("findme.dav");
        if (s) {
          const c = JSON.parse(s);
          if (c && c.login && c.password)
            await doDavConnect(c);
        }
      } catch (e) {
      }
    }
  }
  $("forgetSecretBtn").onclick = async () => {
    if (window.electronSecret)
      await window.electronSecret.clear();
    passphrase = null;
    if ($("passphrase"))
      $("passphrase").value = "";
    $("forgetSecretBtn").hidden = true;
    setStatus("Saved account forgotten \u2014 the passphrase was removed from the OS keychain.", "ok");
  };
  boot();
})();
