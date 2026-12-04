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
      throw new Error("Wrong passphrase. If you recently changed your Murena password, the sealed trace may still use the old one \u2014 reset it in the FindMe app (Settings \u2192 Reset webapp passphrase) and it will be re-sealed at the next position.");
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
  var passphrase = null;
  var sealedMtime = null;
  var followPosition = true;
  var scanData = null;
  var activeStore = null;
  async function refreshScan() {
    const r = await fetch("/api/scan");
    scanData = await r.json();
    $("rootPath").textContent = scanData.root;
    renderTree(scanData.tree);
    if (passphrase && appMode === "murena") {
      const sealed = findFile(scanData.tree, "keystore.sealed");
      if (sealed && sealed.mtime !== sealedMtime) {
        try {
          sealedSets = traceSets(await unsealKeystore(await fetchFile(sealed.path), passphrase));
          sealedMtime = sealed.mtime;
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
      if (depth === 1) {
        label.title = "Click to show this folder on the map";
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
  function selectStore(p) {
    activeStore = p;
    document.querySelectorAll(".tree .label.active").forEach((e) => e.classList.remove("active"));
    showStore(p);
  }
  async function fetchFile(p) {
    const r = await fetch("/api/file?path=" + encodeURIComponent(p));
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
  function clearTrace() {
    stopReplay();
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
  function fmtTs(ts) {
    const d = new Date(ts);
    if (isNaN(d))
      return ts;
    const utc = d.toISOString().slice(0, 19).replace("T", " ") + " UTC";
    return d.toLocaleString(void 0, { hour12: false }) + "  (" + utc + ")";
  }
  function escHtml(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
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
    return viewMode === "raw" ? rawPtsArr : filteredPtsArr;
  }
  function isRejected(p) {
    return viewMode === "raw" && !filteredTsSet.has(p.ts);
  }
  function selectRaw(i) {
    if (!rawPtsArr.length)
      return;
    if (viewMode !== "raw")
      setViewMode("raw");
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
    stepMarker = L.circleMarker([p.lat, p.lon], { radius: 9, color: rejected ? "#dc2626" : "#f59e0b", weight: 3, fillColor: rejected ? "#dc2626" : "#f59e0b", fillOpacity: 0.9 }).addTo(map).bindTooltip(`${stepIdx + 1}/${pts.length} \u2014 ${fmtTs(p.dts || p.ts)}` + (p.f.properties?.accuracy_m ? ` \xB1${Math.round(p.f.properties.accuracy_m)} m` : "") + (rejected ? " \u2014 REJECTED" : ""), { direction: "top" });
    setSelCircle(p);
    document.querySelectorAll(".gj-point.active").forEach((e) => e.classList.remove("active"));
    const attr = viewMode === "raw" ? "data-ridx" : "data-idx";
    const el = document.querySelector(`.gj-point[${attr}="${stepIdx}"]`);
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
    if (p.t && lastPhases.length) {
      const idx = lastPhases.findIndex((ph) => p.t >= ph.t0 && p.t <= ph.t1);
      if (idx >= 0) {
        const meta = PHASE_CAT[lastPhases[idx].cat] || { icon: "\u2753", label: lastPhases[idx].cat };
        phaseLine = `<div class="pt-phase ${meta.cls}">${meta.icon} phase #${idx + 1} \u2014 ${meta.label}</div>`;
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
    host.innerHTML = `<div class="pt-head"><b>${viewMode === "raw" ? "Raw" : "Filtered"} point ${stepIdx + 1}/${pts.length}</b><button id="ptRejectedBtn" class="mini ${rejected ? "rej" : "ok"}">${rejected ? "\u26A0 rejected by filter" : "\u2714 kept in trace"}</button></div>` + phaseLine + deltaLine + `<table class="pt"><tr><td>latitude</td><td>${coords[1]}</td></tr><tr><td>longitude</td><td>${coords[0]}</td></tr>${rows.join("")}</table>`;
    const b = $("ptRejectedBtn");
    if (b)
      b.onclick = () => {
        if (viewMode === "raw")
          setRejectedVisible(!rejectedOn);
      };
  }
  function setViewMode(mode) {
    if (mode === "raw" && !rawPtsArr.length) {
      setStatus("No raw points available for this trace", "err");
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
    updateGjLabels();
    const pts = currentStepPts();
    if (pts.length)
      stepTo(pts.length - 1);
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
    const rawLayer = L.layerGroup();
    rawPts.forEach((p, i) => {
      L.circleMarker([p.lat, p.lon], { radius: 3, color: "#d97706", fillOpacity: 0.7 }).bindTooltip(`raw ${fmtTs(p.ts)}` + (p.f.properties?.accuracy_m ? ` \xB1${Math.round(p.f.properties.accuracy_m)} m` : ""), { direction: "top", offset: [0, -6] }).on("click", () => selectRaw(i)).addTo(rawLayer);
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
        L.circleMarker([p.lat, p.lon], { radius: 4, color: "#1d4ed8", fillOpacity: 0.9 }).bindTooltip((p.ts ? fmtTs(p.dts || p.ts) : "") + (p.f.properties?.accuracy_m ? ` \xB1${Math.round(p.f.properties.accuracy_m)} m` : ""), { direction: "top", offset: [0, -6] }).on("click", () => stepTo(i)).addTo(filteredLayer);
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
    window._traceLayerControl = L.control.layers(null, {
      "Trace (filtered)": filteredLayer,
      "Raw measurements": rawLayer
    }, { collapsed: false }).addTo(map);
    filteredLayer.addTo(map);
    rawLayer.addTo(map);
    traceLayer = filteredLayer;
    rawLayerRef = rawLayer;
    window._rejectedLayer = rejectedLayer;
    applyRejectedLayer();
    if ($("downloadGeojson"))
      $("downloadGeojson").disabled = false;
    const navPts = currentStepPts();
    if (navPts.length)
      stepTo(navPts.length - 1);
  }
  async function unlock() {
    const pass = $("passphrase").value;
    if (!pass)
      return;
    $("unlockBtn").disabled = true;
    try {
      const sealed = findFile(scanData.tree, "keystore.sealed");
      if (!sealed)
        throw new Error("keystore.sealed not found in " + scanData.root + " \u2014 export it from the Android app (Settings)");
      const bytes = await fetchFile(sealed.path);
      sealedSets = traceSets(await unsealKeystore(bytes, pass));
      passphrase = pass;
      sealedMtime = sealed.mtime;
      setStatus(`Unlocked \u2714 \u2014 trace ${sealedSets.filtered.length} pt(s), raw ${sealedSets.raw.length} pt(s) (${sealed.path})`, "ok");
      drawTraceSets(sealedSets);
      if (window.electronSecret) {
        try {
          await window.electronSecret.set(pass);
          $("forgetSecretBtn").hidden = false;
          $("secretHint").hidden = false;
        } catch (e) {
        }
      }
    } catch (e) {
      setStatus("Unlock failed: " + e.message, "err");
    } finally {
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
  async function noteImport(file) {
    if (!window.electronStore)
      return;
    try {
      const p = window.electronStore.pathForFile(file);
      if (p) {
        await window.electronStore.historyAdd(p);
        renderImportHistory();
      }
    } catch (e) {
    }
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
      };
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
      if (mode === "murena")
        startLive();
      else {
        stopLive();
        if (lastImported && backups[lastImported])
          displayBackup(lastImported, roleOf(lastImported));
        else {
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
    stopped: { icon: "\u{1F6D1}", label: "stopped", cls: "cat-stopped" }
  };
  var lastPhases = [];
  function analyzePhases() {
    const host = $("phasesView");
    if (!host)
      return;
    const pts = rawPtsArr;
    if (!pts || pts.length < 3) {
      host.innerHTML = '<h2>\u{1F9ED} Phase analysis</h2><p class="hint">Needs at least 3 raw points \u2014 unlock the sealed trace or import a backup containing a raw trace.</p>';
      return;
    }
    const st = backups[$("backupSelect")?.value]?.settings || {};
    const intervals = [
      { cat: "vehicle", dt: Number(st.intervalVehicle) || 60 },
      { cat: "walking", dt: Number(st.intervalWalking) || 120 },
      { cat: "stopped", dt: Number(st.intervalStopped) || 300 }
    ];
    const rows = pts.map((p, i) => {
      let dt = 0, speed = 0;
      if (i > 0) {
        const q = pts[i - 1];
        dt = (p.t - q.t) / 1e3;
        speed = dt > 0 ? haversineM(q.lat, q.lon, p.lat, p.lon) / dt : 0;
      }
      let cat = "stopped";
      if (dt > 0) {
        let best = intervals[0], bd = Infinity;
        for (const iv of intervals) {
          const d = Math.abs(dt - iv.dt);
          if (d < bd) {
            bd = d;
            best = iv;
          }
        }
        cat = best.cat;
        if (speed > 8)
          cat = "vehicle";
        else if (speed < 0.4)
          cat = "stopped";
        else if (cat === "stopped")
          cat = "walking";
      }
      return { p, i, dt, speed, acc: p.f.properties?.accuracy_m ?? null, cat };
    });
    let phases = [];
    for (const r of rows) {
      const last = phases[phases.length - 1];
      if (last && last.cat === r.cat)
        last.rows.push(r);
      else
        phases.push({ cat: r.cat, rows: [r] });
    }
    let changed = true;
    while (changed && phases.length > 1) {
      changed = false;
      for (let k = 0; k < phases.length; k++) {
        if (phases[k].rows.length < 3) {
          const prev = phases[k - 1], next = phases[k + 1];
          const t = !prev ? next : !next ? prev : prev.rows.length >= next.rows.length ? prev : next;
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
    for (const ph of phases) {
      ph.t0 = ph.rows[0].p.t;
      ph.t1 = ph.rows[ph.rows.length - 1].p.t;
    }
    lastPhases = phases;
    const evBackup = backups[$("backupSelect")?.value];
    const evTimes = (evBackup?.events || []).map((e) => Date.parse(e.t || e.timestamp || e.time || e.date || "") || 0).filter((t) => t > 0);
    const catPhaseAcc = { vehicle: [], walking: [], stopped: [] };
    const steps = phases.map((ph, n) => {
      const dts = ph.rows.slice(1).map((r) => r.dt);
      const accs = ph.rows.map((r) => r.acc);
      const dur = ph.rows.length > 1 ? (ph.rows[ph.rows.length - 1].p.t - ph.rows[0].p.t) / 1e3 : 0;
      const stD = statsOf(dts), stA = statsOf(accs);
      if (stA)
        catPhaseAcc[ph.cat]?.push(stA.median);
      const t0 = ph.rows[0].p.t, t1 = ph.rows[ph.rows.length - 1].p.t;
      const ev = evTimes.filter((t) => t >= t0 && t <= t1).length;
      const meta = PHASE_CAT[ph.cat] || { icon: "\u2753", label: ph.cat, cls: "" };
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
        ${distTxt}
      </div>
    </div>`;
    }).join("");
    const catRows = ["vehicle", "walking", "stopped"].map((cat) => {
      const stA = statsOf(catPhaseAcc[cat]);
      const meta = PHASE_CAT[cat];
      return `<tr class="${meta.cls}"><td>${meta.icon} ${meta.label}</td><td>${catPhaseAcc[cat].length}</td><td>${stA ? stA.median.toFixed(1) + " m" : "\u2014"}</td><td>${stA ? stA.mean.toFixed(1) + " m" : "\u2014"}</td></tr>`;
    }).join("");
    const withAcc = Object.entries(catPhaseAcc).filter(([, v]) => v.length);
    const corr = withAcc.length >= 2 ? (() => {
      const s = withAcc.map(([c, v]) => [PHASE_CAT[c].label, statsOf(v).median]).sort((a, b) => a[1] - b[1]);
      return `Best accuracy: <b>${s[0][0]}</b> (${s[0][1].toFixed(1)} m) \u2014 worst: <b>${s[s.length - 1][0]}</b> (${s[s.length - 1][1].toFixed(1)} m).`;
    })() : "Not enough phases to correlate category and accuracy.";
    host.innerHTML = `
    <h2>\u{1F9ED} Phase analysis \u2014 raw trace</h2>
    <p class="hint">${pts.length} raw points \u2192 ${phases.length} phase(s), chronological. Category from \u0394t vs the app's interval settings (vehicle ${intervals[0].dt}s \xB7 walking ${intervals[1].dt}s \xB7 stopped ${intervals[2].dt}s${st.intervalVehicle ? "" : ", defaults \u2014 import a backup for the real values"}), sanity-checked by speed; short phases merged into neighbours so phases stay temporally contiguous.</p>
    <div class="card"><h3>Phase-level median accuracy per category</h3>
      <table class="cmp"><tr><th>Category</th><th>Phases</th><th>Median of phase medians</th><th>Mean of phase medians</th></tr>${catRows}</table>
      <p>${corr}</p>
    </div>
    <div class="timeline">${steps}</div>`;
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
  function displayBackup(name, role) {
    if (!backups[name])
      return;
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
    const s = $("unlockStatus");
    s.textContent = msg;
    s.className = "status " + (cls || "");
  }
  $("unlockBtn").onclick = unlock;
  $("refreshBtn").onclick = refreshScan;
  $("backupFile").onchange = (e) => {
    const f = e.target.files[0];
    if (f) {
      noteImport(f);
      importBackup(f);
    }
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
    noteImport(f);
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
          $("passphrase").value = r.value;
          $("forgetSecretBtn").hidden = false;
          $("secretHint").hidden = false;
          await unlock();
        }
      } catch (e) {
      }
    }
  }
  $("forgetSecretBtn").onclick = async () => {
    if (window.electronSecret)
      await window.electronSecret.clear();
    passphrase = null;
    $("passphrase").value = "";
    $("forgetSecretBtn").hidden = true;
    setStatus("Saved account forgotten \u2014 the passphrase was removed from the OS keychain.", "ok");
  };
  boot();
})();
