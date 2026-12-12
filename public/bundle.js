(() => {
  // src/decrypt.js
  var MAGIC = "FNDMKEY1";
  var PBKDF2_ITERATIONS = 6e5;
  var TRACE_KINDS = ["hopmap-trace", "findme-trace"];
  function toU8(x) {
    return x instanceof Uint8Array ? x : new Uint8Array(x);
  }
  async function unsealKeystore(sealedBytes, passphrase) {
    const buf = toU8(sealedBytes);
    const magic = new TextDecoder().decode(buf.slice(0, 8));
    if (magic !== MAGIC) throw new Error("Unknown sealed file format");
    const salt = buf.slice(8, 24);
    const iv = buf.slice(24, 36);
    const ciphertext = buf.slice(36);
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(passphrase),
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
      throw new Error("This trace was sealed for another pairing. Pair this desktop again: HopMap \u2192 Settings \u2192 \u201CPair a desktop app\u2026\u201D.");
    }
    const text = new TextDecoder().decode(plain);
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error("Decrypted, but the content is not a trace (old format). Update the phone app and pair again.");
    }
  }
  function traceSets(envelope) {
    if (!envelope || !TRACE_KINDS.includes(envelope.kind)) {
      throw new Error("Unknown sealed content (kind=" + (envelope && envelope.kind) + ")");
    }
    if (Array.isArray(envelope.filtered)) {
      const hasRaw = Array.isArray(envelope.raw);
      return { filtered: envelope.filtered, raw: hasRaw ? envelope.raw : [], noRaw: !hasRaw };
    }
    if (Array.isArray(envelope.features)) {
      return { filtered: envelope.features, raw: envelope.features, noRaw: false };
    }
    throw new Error("Unknown sealed content (no trace)");
  }

  // src/watch-request.mjs
  var enc = new TextEncoder();
  var dec = new TextDecoder();
  var MAGIC2 = "HMW1";
  var KIND_REQUEST = 1;
  var KIND_STATUS = 2;
  var WATCH_FILE = "watch.req";
  var STATUS_FILE = "status.sealed";
  var HKDF_SALT = "HopMap-watch-v1";
  var INFO_PREFIX = { [KIND_REQUEST]: "watch.req|", [KIND_STATUS]: "status.sealed|" };
  var PAD_BLOCK = 256;
  var LEASE_MS = 6e5;
  var RENEW_WHEN_LEFT_MS = LEASE_MS / 2;
  var MIN_WRITE_GAP_MS = 6e4;
  var SESSION_MAX_MS = 30 * 6e4;
  var POLL_WATCHING_MS = 3e4;
  var POLL_IDLE_MS = 6e4;
  var hexOf = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  async function aesKey(passphrase, kind, deviceId, usage, subtle) {
    const base = await subtle.importKey("raw", enc.encode(passphrase), "HKDF", false, ["deriveKey"]);
    return subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: enc.encode(HKDF_SALT), info: enc.encode(INFO_PREFIX[kind] + deviceId) },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      [usage]
    );
  }
  function aadOf(kind, deviceId) {
    const id = enc.encode(deviceId);
    const out = new Uint8Array(MAGIC2.length + 1 + id.length);
    out.set(enc.encode(MAGIC2), 0);
    out[MAGIC2.length] = kind;
    out.set(id, MAGIC2.length + 1);
    return out;
  }
  function padJson(obj) {
    const base = JSON.stringify({ ...obj, _pad: "" });
    const n = enc.encode(base).length;
    const fill = (PAD_BLOCK - n % PAD_BLOCK) % PAD_BLOCK;
    return JSON.stringify({ ...obj, _pad: " ".repeat(fill) });
  }
  async function sealWatchFile(kind, obj, passphrase, deviceId, { subtle = globalThis.crypto.subtle, random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)), pad = true } = {}) {
    if (!INFO_PREFIX[kind]) throw new Error("unknown kind");
    const nonce = random(12);
    const key = await aesKey(passphrase, kind, deviceId, "encrypt", subtle);
    const text = pad ? padJson(obj) : JSON.stringify(obj);
    const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aadOf(kind, deviceId) }, key, enc.encode(text)));
    const out = new Uint8Array(4 + 1 + 12 + ct.length);
    out.set(enc.encode(MAGIC2), 0);
    out[4] = kind;
    out.set(nonce, 5);
    out.set(ct, 17);
    return out;
  }
  async function openWatchFile(bytes, kind, passphrase, deviceId, { subtle = globalThis.crypto.subtle } = {}) {
    try {
      const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      if (b.length < 17 + 16) return null;
      if (dec.decode(b.subarray(0, 4)) !== MAGIC2 || b[4] !== kind) return null;
      const key = await aesKey(passphrase, kind, deviceId, "decrypt", subtle);
      const pt = await subtle.decrypt({ name: "AES-GCM", iv: b.subarray(5, 17), additionalData: aadOf(kind, deviceId) }, key, b.subarray(17));
      const obj = JSON.parse(dec.decode(pt));
      return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null;
    } catch (e) {
      return null;
    }
  }
  function buildRequest(nowMs, prevIssuedAt, { random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)), leaseMs = LEASE_MS } = {}) {
    const issuedAt = Math.max(nowMs, (Number.isFinite(prevIssuedAt) ? prevIssuedAt : 0) + 1);
    return { v: 1, kind: "watch", req: hexOf(random(16)), issuedAt, expiresAt: issuedAt + leaseMs, from: "viewer" };
  }
  function newLease() {
    return { active: false, sessionStart: 0, firstSentAt: 0, lastWriteAt: 0, lastIssuedAt: 0, leaseEnd: 0, reqs: [], end: null };
  }
  function leaseStart(st, nowMs) {
    if (st.active) return { st, action: null };
    if (st.lastWriteAt && nowMs - st.lastWriteAt < MIN_WRITE_GAP_MS) return { st: { ...st }, action: null, tooSoon: true };
    return { st: { ...st, active: true, sessionStart: nowMs, firstSentAt: 0, reqs: [], end: null }, action: "write" };
  }
  function leaseWritten(st, nowMs, req) {
    return { ...st, lastWriteAt: nowMs, lastIssuedAt: req.issuedAt, leaseEnd: req.expiresAt, firstSentAt: st.firstSentAt || nowMs, reqs: [...st.reqs, req.req].slice(-50) };
  }
  function leaseStop(st, reason = "stopped") {
    if (!st.active) return { st, action: null };
    return { st: { ...st, active: false, end: reason }, action: "delete" };
  }
  function answerFor(st, status) {
    const w = status && status.watch;
    if (!w || typeof w !== "object" || typeof w.req !== "string" || !st.reqs.includes(w.req)) return null;
    return w;
  }
  function leaseTick(st, nowMs, answer) {
    if (!st.active) return { st, action: null };
    if (answer && answer.state === "refused") return leaseStop(st, "refused");
    if (answer && answer.state === "rate_limited") return leaseStop(st, "rate_limited");
    if (nowMs - st.sessionStart >= SESSION_MAX_MS) return leaseStop(st, "session_cap");
    const answered = !!(answer && (answer.state === "active" || answer.answeredAt));
    if (!answered && st.firstSentAt && nowMs - st.firstSentAt >= LEASE_MS) return leaseStop(st, "no_answer");
    const left = st.leaseEnd - nowMs;
    if (left < RENEW_WHEN_LEFT_MS && nowMs - st.lastWriteAt >= MIN_WRITE_GAP_MS) return { st, action: "write" };
    return { st, action: null };
  }
  function leaseView(st, nowMs, answer) {
    if (st.active) {
      if (answer && (answer.state === "active" || answer.answeredAt)) return { name: "answered", answeredAt: answer.answeredAt || null, sentAt: st.firstSentAt, until: st.leaseEnd };
      return { name: "sent", sentAt: st.firstSentAt, until: st.leaseEnd };
    }
    if (!st.end) return { name: "idle" };
    if (st.end === "refused" || st.end === "rate_limited" || st.end === "no_answer") return { name: st.end, sentAt: st.firstSentAt };
    if (st.end === "session_cap") return { name: "expired", sentAt: st.firstSentAt };
    return { name: nowMs > st.leaseEnd ? "expired" : "stopped", sentAt: st.firstSentAt };
  }
  function pickStatus(current2, incoming) {
    if (!incoming || typeof incoming !== "object" || incoming.v !== 1 || incoming.kind !== "status") return current2 || null;
    if (!Number.isFinite(incoming.seq) || !Number.isFinite(incoming.at)) return current2 || null;
    if (current2 && Number.isFinite(current2.seq) && incoming.seq < current2.seq) return current2;
    return incoming;
  }
  function watchFix(status) {
    const w = status && status.watch, f = status && status.fix;
    if (!w || w.state !== "active" || !f) return null;
    if (![f.t, f.lat, f.lon].every(Number.isFinite) || Math.abs(f.lat) > 90 || Math.abs(f.lon) > 180) return null;
    return { t: f.t, lat: f.lat, lon: f.lon, accM: Number.isFinite(f.accM) ? f.accM : null };
  }

  // src/clock-text.mjs
  var two = (n) => String(n).padStart(2, "0");
  function fmtClock(ms, nowMs = Date.now()) {
    if (!Number.isFinite(ms)) return "";
    const d = new Date(ms), n = new Date(nowMs);
    const hm = two(d.getHours()) + ":" + two(d.getMinutes());
    const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
    return sameDay ? hm : two(d.getDate()) + "." + two(d.getMonth() + 1) + " " + hm;
  }
  function fmtSpan(ms, { approx = false } = {}) {
    const v = Number.isFinite(ms) && ms > 0 ? ms : 0;
    const s = Math.round(v / 1e3);
    let out;
    if (s < 90) out = s + " s";
    else if (v < 90 * 6e4) out = Math.round(v / 6e4) + " min";
    else {
      const m = Math.round(v / 6e4);
      out = Math.floor(m / 60) + " h " + two(m % 60);
    }
    return (approx ? "~" : "") + out;
  }

  // src/status-report.mjs
  var SKEW_MS = 6e4;
  var DEFAULT_MOVING_DECLARED_MS = 3e5;
  var slackFor = (declaredMs) => Math.max(12e4, 0.75 * declaredMs);
  var CALM = /* @__PURE__ */ new Set(["none", "still", "night_quiet"]);
  var PROBLEM_KEY = {
    location_off: "status_location_off",
    permission_missing: "status_permission_missing",
    recording_disabled: "status_recording_disabled",
    battery_saver: "status_battery_saver",
    no_network: "status_no_network"
  };
  var NOT_CURRENT_REASONS = /* @__PURE__ */ new Set(["location_off", "permission_missing", "recording_disabled", "last_gasp"]);
  var GASPS = /* @__PURE__ */ new Set(["battery_low", "shutdown", "location_off", "permission_revoked"]);
  var STATE_KEY = { still: "status_state_still", walking: "status_state_walking", vehicle: "status_state_vehicle" };
  var num = (x) => Number.isFinite(x) ? x : null;
  function evaluateStatus(status, { nowMs, lastNewsMs: lastNewsMs2 } = {}) {
    const news = num(lastNewsMs2) || 0;
    const at = (ms) => fmtClock(ms, nowMs);
    const usable = status && status.v === 1 && num(status.at) !== null;
    if (!usable) {
      if (!news) return null;
      return { key: "status_unknown_old_phone", params: { at: at(news) }, tone: "info", kind: "old_phone", notCurrent: false };
    }
    const statusNewer = status.at >= news;
    const state = typeof status.state === "string" ? status.state : null;
    if (statusNewer && typeof status.reason === "string" && !CALM.has(status.reason)) {
      const since = at(num(status.reasonSince) ?? status.at);
      if (status.reason === "last_gasp" && GASPS.has(status.gasp)) {
        const pct = status.battery ? num(status.battery.pct) : null;
        const key = status.gasp === "battery_low" ? pct !== null ? "status_last_gasp_battery_low" : "status_last_gasp_battery_low_nopct" : "status_last_gasp_" + status.gasp;
        return { key, params: { at: at(status.at), pct: pct !== null ? Math.round(pct) : "" }, tone: "warn", kind: "reported", notCurrent: true };
      }
      if (PROBLEM_KEY[status.reason]) {
        return { key: PROBLEM_KEY[status.reason], params: { since, at: at(status.at) }, tone: "warn", kind: "reported", notCurrent: NOT_CURRENT_REASONS.has(status.reason) };
      }
    }
    const lastNews = Math.max(news, status.at);
    let declared = num(status.declaredMs);
    let nextBy = num(status.nextNewsBy);
    if (!statusNewer) {
      if (state === "still" || declared === null) declared = DEFAULT_MOVING_DECLARED_MS;
      nextBy = news + declared + slackFor(declared);
    } else if (nextBy === null && declared !== null) {
      nextBy = status.at + declared + slackFor(declared);
    }
    if (nextBy === null) {
      return { key: "status_unknown_old_phone", params: { at: at(lastNews) }, tone: "info", kind: "old_phone", notCurrent: false };
    }
    if (nowMs > nextBy + SKEW_MS) {
      const every = fmtSpan(declared ?? DEFAULT_MOVING_DECLARED_MS, { approx: true });
      if (statusNewer && state === "still") {
        return { key: "status_overdue_still", params: { at: at(lastNews), every, since: at(num(status.stillSince) ?? status.at) }, tone: "overdue", kind: "overdue", notCurrent: true };
      }
      const lastState = STATE_KEY[state] && statusNewer ? STATE_KEY[state] : "status_state_moving";
      return { key: "status_overdue", params: { at: at(lastNews), every, laststate: lastState }, tone: "overdue", kind: "overdue", notCurrent: true };
    }
    if (statusNewer && state === "still") {
      const night = status.reason === "night_quiet" || status.mode === "night";
      return {
        key: night ? "status_night_quiet" : "status_still",
        params: { since: at(num(status.stillSince) ?? num(status.reasonSince) ?? status.at), at: at(status.at), next: at(nextBy) },
        tone: "ok",
        kind: "quiet",
        notCurrent: false
      };
    }
    return { key: "status_moving", params: { ago: fmtSpan(nowMs - lastNews) }, tone: "ok", kind: "moving", notCurrent: false };
  }

  // src/pairing.mjs
  var enc2 = new TextEncoder();
  var LABEL = enc2.encode("HopMap-pair-v2");
  var LABEL_KEYS = enc2.encode("HopMap-pair-v2 keys");
  var LABEL_SAS = enc2.encode("HopMap-pair-v2 sas");
  var QR_PREFIX = "hopmap-pair:v2?";
  var PAIRING_FOLDER = "pairing";
  var VIEWER_SEALED_NAME = "keystore.sealed.viewer";
  function hex(b) {
    return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  }
  function b64(b) {
    let s = "";
    for (const x of b) s += String.fromCharCode(x);
    return btoa(s);
  }
  function unb64(s) {
    return Uint8Array.from(atob(String(s)), (c) => c.charCodeAt(0));
  }
  function b64u(b) {
    return b64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function unb64u(s) {
    return unb64(String(s).replace(/-/g, "+").replace(/_/g, "/"));
  }
  function concat(...parts) {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }
  function be64(v) {
    const out = new Uint8Array(8);
    let x = BigInt(v);
    for (let i = 7; i >= 0; i--) {
      out[i] = Number(x & 255n);
      x >>= 8n;
    }
    return out;
  }
  var PKCS8_X25519 = Uint8Array.from([48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 110, 4, 34, 4, 32]);
  function importPriv(priv, subtle) {
    if (!priv || priv.length !== 32) throw new Error("X25519: keys must be 32 bytes");
    return subtle.importKey("pkcs8", concat(PKCS8_X25519, priv), { name: "X25519" }, true, ["deriveBits"]);
  }
  async function x25519Public(priv, subtle = globalThis.crypto.subtle) {
    const jwk = await subtle.exportKey("jwk", await importPriv(priv, subtle));
    return unb64u(jwk.x);
  }
  async function x25519(priv, pub, subtle = globalThis.crypto.subtle) {
    if (!pub || pub.length !== 32) throw new Error("X25519: keys must be 32 bytes");
    let bits;
    try {
      const peer = await subtle.importKey("raw", pub, { name: "X25519" }, true, []);
      bits = new Uint8Array(await subtle.deriveBits({ name: "X25519", public: peer }, await importPriv(priv, subtle), 256));
    } catch (e) {
      throw new Error("Pairing failed: low-order or invalid public key");
    }
    if (bits.every((b) => b === 0)) throw new Error("Pairing failed: low-order public key");
    return bits;
  }
  async function newSession({ nowSec, ttlSec = 600, vkPriv, id, s, exp, cryptoImpl = globalThis.crypto } = {}) {
    const rnd = (n) => cryptoImpl.getRandomValues(new Uint8Array(n));
    const sess = {
      vkPriv: vkPriv || rnd(32),
      id: id || rnd(16),
      s: s || rnd(16),
      exp: exp != null ? exp : Math.floor(nowSec != null ? nowSec : Date.now() / 1e3) + ttlSec
    };
    sess.vk = await x25519Public(sess.vkPriv);
    sess.idHex = hex(sess.id);
    sess.qr = `${QR_PREFIX}id=${sess.idHex}&vk=${b64u(sess.vk)}&s=${b64u(sess.s)}&exp=${sess.exp}`;
    return sess;
  }
  function wipeSession(sess) {
    if (!sess) return;
    for (const k of ["vkPriv", "s"]) if (sess[k]) sess[k].fill(0);
    sess.qr = "";
  }
  function responsePath(root, sess) {
    return `${root}/${PAIRING_FOLDER}/${sess.idHex}.resp.json`;
  }
  async function transcriptHash(sess, pk, subtle = globalThis.crypto.subtle) {
    return new Uint8Array(await subtle.digest("SHA-256", concat(LABEL, sess.id, sess.vk, pk, be64(sess.exp))));
  }
  async function deriveKeys(shared, s, th, subtle = globalThis.crypto.subtle) {
    const ikm = await subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
    const okm = new Uint8Array(await subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: s, info: concat(LABEL_KEYS, th) },
      ikm,
      512
    ));
    return { kEnc: okm.slice(0, 32), kSas: okm.slice(32, 64) };
  }
  async function sasOf(kSas, subtle = globalThis.crypto.subtle) {
    const key = await subtle.importKey("raw", kSas, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const h = new Uint8Array(await subtle.sign("HMAC", key, LABEL_SAS));
    const v = (h[0] << 24 >>> 0) + (h[1] << 16) + (h[2] << 8) + h[3];
    const n = String(v % 1e6).padStart(6, "0");
    return n.slice(0, 3) + " " + n.slice(3);
  }
  function passphraseOf(p) {
    return b64u(p);
  }
  async function openResponse(sess, resp, subtle = globalThis.crypto.subtle) {
    if (!resp || resp.v !== 2) throw new Error("Pairing failed: the phone answered with an unsupported version. Update both apps and try again.");
    let pk, nonce, ct;
    try {
      pk = unb64(resp.pk);
      nonce = unb64(resp.nonce);
      ct = unb64(resp.ct);
    } catch (e) {
      throw new Error("Pairing failed: malformed answer from the phone. Try again.");
    }
    if (pk.length !== 32 || nonce.length !== 12 || ct.length !== 32 + 16) {
      throw new Error("Pairing failed: malformed answer from the phone. Try again.");
    }
    const th = await transcriptHash(sess, pk, subtle);
    const { kEnc, kSas } = await deriveKeys(await x25519(sess.vkPriv, pk, subtle), sess.s, th, subtle);
    const aes = await subtle.importKey("raw", kEnc, "AES-GCM", false, ["decrypt"]);
    let p;
    try {
      p = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: nonce, additionalData: th, tagLength: 128 }, aes, ct));
    } catch (e) {
      throw new Error("Pairing failed: the answer does not match this QR code (tampered or from another session). Try again.");
    }
    kEnc.fill(0);
    const sas = await sasOf(kSas, subtle);
    kSas.fill(0);
    return { p, sas, passphrase: passphraseOf(p) };
  }

  // src/last-fix.mjs
  function lastFixIso(props) {
    const v = props && props.last_fix_ts;
    if (v === void 0 || v === null || v === "") return "";
    const d = new Date(typeof v === "number" ? v : String(v));
    return isNaN(d) ? "" : d.toISOString();
  }

  // src/trace-display.mjs
  var GAP_MAX_MS = 10 * 60 * 1e3;
  var GAP_SAME_PLACE_MIN_M = 100;
  var GAP_SAME_PLACE_MAX_MS = 12 * 3600 * 1e3;
  var STILL_MAX_HOLE_MS = 3 * 3600 * 1e3;
  var GAP_MAX_SPEED_MPS = 55;
  var GAP_MIN_DIST_M = 200;
  var COARSE_ACCURACY_M = 100;
  var SIMPLIFY_TOLERANCE_M = 10;
  var R = 6371e3;
  var rad = Math.PI / 180;
  function distM(a, b) {
    const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function sortByTime(pts) {
    return pts.map((p, i) => [p, i]).sort((x, y) => x[0].t - y[0].t || x[1] - y[1]).map((x) => x[0]);
  }
  function numberPoints(sortedPts) {
    sortedPts.forEach((p, i) => {
      p.num = i + 1;
    });
    return sortedPts;
  }
  function pointClass(p) {
    const props = p && p.f && p.f.properties || {};
    const acc = props.accuracy_m;
    const prov = typeof props.provider === "string" ? props.provider.toLowerCase() : "";
    return {
      coarse: typeof acc === "number" && acc > COARSE_ACCURACY_M,
      nonGps: prov === "network" || prov === "fused"
    };
  }
  function isDefinitive(p) {
    const c = pointClass(p);
    return !c.coarse && !c.nonGps;
  }
  function drawnPoints(pts, showAll) {
    return showAll ? pts : pts.filter(isDefinitive);
  }
  function findGaps(pts, opts = {}) {
    const maxMs = opts.maxMs ?? GAP_MAX_MS, maxSpeed = opts.maxSpeedMps ?? GAP_MAX_SPEED_MPS, minDist = opts.minDistM ?? GAP_MIN_DIST_M;
    const sp = opts.samePlaceM ?? GAP_SAME_PLACE_MIN_M, longMs = opts.samePlaceMaxMs ?? GAP_SAME_PLACE_MAX_MS;
    const gaps = [];
    for (let i = 1; i < pts.length; i++) {
      const dt = pts[i].t - pts[i - 1].t;
      const d = distM(pts[i - 1], pts[i]);
      if (dt > maxMs) {
        const same = d <= Math.max(accOf(pts[i - 1]), accOf(pts[i]), sp);
        if (!same || dt > longMs) gaps.push({ i, dtMs: dt, distM: d, reason: "time" });
      } else if (d > minDist && d / Math.max(dt, 1e3) * 1e3 > maxSpeed) gaps.push({ i, dtMs: dt, distM: d, reason: "speed" });
    }
    return gaps;
  }
  function gapMovement(b) {
    const m = b && b.f && b.f.properties && b.f.properties.gap_movement;
    const s = typeof m === "string" ? m.toLowerCase() : "";
    return s === "vehicle" || s === "walking" ? s : "";
  }
  function gapLabel(g, a, b) {
    const km = g.distM >= 1e3 ? (g.distM / 1e3).toFixed(1) + " km" : Math.round(g.distM) + " m";
    const mv = gapMovement(b);
    let avg = "";
    if (mv && g.dtMs > 0 && g.distM > 0) {
      const kmh = Math.round(g.distM / g.dtMs * 3600);
      avg = `, about ${kmh} km/h average`;
    }
    return `No data for ${fmtDuration(g.dtMs)}${mv ? ", " + mv : ""}${avg} (${km} between #${a.num} and #${b.num})` + (g.reason === "speed" ? ", implausible speed" : "");
  }
  var STILL_MIN_MS = 20 * 60 * 1e3;
  var STILL_MIN_RADIUS_M = 30;
  var STILL_MAX_RADIUS_M = COARSE_ACCURACY_M;
  function accOf(p) {
    const a = p && p.f && p.f.properties && p.f.properties.accuracy_m;
    return typeof a === "number" && a > 0 ? a : 0;
  }
  function findStillPeriods(pts, opts = {}) {
    const minMs = opts.minMs ?? STILL_MIN_MS, minR = opts.minRadiusM ?? STILL_MIN_RADIUS_M, maxR = opts.maxRadiusM ?? STILL_MAX_RADIUS_M;
    const gapMs = opts.gapMs ?? STILL_MAX_HOLE_MS;
    const n = pts.length, out = [];
    let i = 0;
    while (i < n) {
      const a = pts[i];
      const ka = Math.cos(a.lat * rad) * R * rad, ky = R * rad, accA = accOf(a);
      let j = i;
      while (j + 1 < n) {
        const q = pts[j + 1];
        if (q.t - pts[j].t > gapMs) break;
        const dx = (q.lon - a.lon) * ka, dy = (q.lat - a.lat) * ky;
        const r = Math.min(maxR, Math.max(minR, accA, accOf(q)));
        if (dx * dx + dy * dy > r * r) break;
        j++;
      }
      if (j > i && pts[j].t - a.t >= minMs) {
        let sl = 0, so = 0;
        for (let k = i; k <= j; k++) {
          sl += pts[k].lat;
          so += pts[k].lon;
        }
        const c = j - i + 1;
        let lo = Infinity, hi = -Infinity;
        for (let k = i; k <= j; k++) {
          const v = pts[k].num;
          if (typeof v === "number") {
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          }
        }
        out.push({ from: i, to: j, count: c, t0: a.t, t1: pts[j].t, lat: sl / c, lon: so / c, numFrom: lo === Infinity ? 0 : lo, numTo: hi === -Infinity ? 0 : hi });
        i = j + 1;
      } else i++;
    }
    return out;
  }
  function stillLabel(s, fmt) {
    const f = fmt || ((ms, withDate) => {
      const d = new Date(ms), p2 = (x) => String(x).padStart(2, "0");
      return (withDate ? `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ` : "") + `${p2(d.getHours())}:${p2(d.getMinutes())}`;
    });
    const d0 = new Date(s.t0), d1 = new Date(s.t1);
    const multi = d0.toDateString() !== d1.toDateString();
    return `here from ${f(s.t0, multi)} to ${f(s.t1, multi)} (${fmtDuration(s.t1 - s.t0)})`;
  }
  function fmtDuration(ms) {
    const s = Math.round(ms / 1e3);
    if (s < 90) return `${s} s`;
    const m = Math.round(s / 60);
    if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60), r = m % 60;
    if (h < 48) return r ? `${h} h ${r} min` : `${h} h`;
    return `${Math.round(h / 24)} days`;
  }
  function currentPosition(sortedPts, showAll) {
    for (let i = sortedPts.length - 1; i >= 0; i--) {
      const p = sortedPts[i];
      const c = pointClass(p);
      if (c.coarse) continue;
      if (!showAll && c.nonGps) continue;
      return { point: p, index: i, newerIgnored: i < sortedPts.length - 1 ? sortedPts[sortedPts.length - 1] : null };
    }
    const last = sortedPts[sortedPts.length - 1] || null;
    return { point: last, index: sortedPts.length - 1, newerIgnored: null };
  }
  function simplifyIndices(pts, tolM = SIMPLIFY_TOLERANCE_M) {
    const n = pts.length;
    if (n <= 2) return pts.map((_, i) => i);
    const lat0 = pts[0].lat;
    const kx = Math.cos(lat0 * rad) * R * rad, ky = R * rad;
    const xs = new Float64Array(n), ys = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      xs[i] = pts[i].lon * kx;
      ys[i] = pts[i].lat * ky;
    }
    const keep = new Uint8Array(n);
    keep[0] = keep[n - 1] = 1;
    const stack = [0, n - 1];
    while (stack.length) {
      const b = stack.pop(), a = stack.pop();
      if (b <= a + 1) continue;
      const dx = xs[b] - xs[a], dy = ys[b] - ys[a];
      const len2 = dx * dx + dy * dy;
      let maxD = -1, idx = -1;
      for (let i = a + 1; i < b; i++) {
        let d;
        if (len2 === 0) d = Math.hypot(xs[i] - xs[a], ys[i] - ys[a]);
        else {
          let t2 = ((xs[i] - xs[a]) * dx + (ys[i] - ys[a]) * dy) / len2;
          t2 = t2 < 0 ? 0 : t2 > 1 ? 1 : t2;
          d = Math.hypot(xs[i] - (xs[a] + t2 * dx), ys[i] - (ys[a] + t2 * dy));
        }
        if (d > maxD) {
          maxD = d;
          idx = i;
        }
      }
      if (maxD > tolM) {
        keep[idx] = 1;
        stack.push(a, idx, idx, b);
      }
    }
    const out = [];
    for (let i = 0; i < n; i++) if (keep[i]) out.push(i);
    return out;
  }

  // src/trace-merge.mjs
  var DELTA_DIR = "viewer-delta";
  var DELTA_KIND = "hopmap-trace-delta";
  var NO_RAW_MESSAGE = "Raw measurements stay on the phone: this phone no longer uploads them, so there is nothing to show in the raw view.";
  function parseDeltaName(name) {
    const m = /^(\d+)-(\d+)\.sealed$/.exec(String(name || ""));
    return m ? { baseId: m[1], seq: parseInt(m[2], 10) } : null;
  }
  function deltaFilesFor(storeNode, baseId) {
    if (baseId == null || !storeNode) return [];
    const dir = (storeNode.children || []).find((c) => c.type === "dir" && c.name === DELTA_DIR);
    if (!dir) return [];
    return (dir.children || []).filter((c) => c.type === "file").map((c) => ({ node: c, id: parseDeltaName(c.name) })).filter((x) => x.id && x.id.baseId === String(baseId)).sort((a, b) => a.id.seq - b.id.seq).map((x) => x.node);
  }
  function deltaFeatures(env, baseId) {
    if (!env || env.kind !== DELTA_KIND || !Array.isArray(env.filtered)) return null;
    if (String(env.baseId) !== String(baseId)) return null;
    return env.filtered;
  }
  function featureTime(f) {
    const raw = f && f.properties && f.properties.timestamp;
    return typeof raw === "number" ? raw : Date.parse(raw || "");
  }
  function mergeFeatures(...lists) {
    const seen = /* @__PURE__ */ new Set();
    const dated = [];
    const undated = [];
    for (const list of lists) {
      for (const f of list || []) {
        if (!f || typeof f !== "object") continue;
        const t2 = featureTime(f);
        if (!Number.isFinite(t2)) {
          undated.push(f);
          continue;
        }
        if (seen.has(t2)) continue;
        seen.add(t2);
        dated.push({ t: t2, f });
      }
    }
    dated.sort((a, b) => a.t - b.t);
    return dated.map((x) => x.f).concat(undated);
  }
  function combineSets(baseSets, deltaLists) {
    return {
      filtered: deltaLists && deltaLists.length ? mergeFeatures(baseSets.filtered, ...deltaLists) : baseSets.filtered,
      raw: baseSets.raw || [],
      noRaw: !!baseSets.noRaw
    };
  }
  var MIN_STALE_MS = 30 * 6e4;
  var OLD_BASE_STALE_MS = 6 * 36e5;
  var NEW_BASE_STALE_MS = 26 * 36e5;
  function staleLimitMs({ hasBaseId = false, fromDelta = false, declaredIntervalMs = null } = {}) {
    const base = hasBaseId && !fromDelta ? NEW_BASE_STALE_MS : OLD_BASE_STALE_MS;
    const declared = Number.isFinite(declaredIntervalMs) && declaredIntervalMs > 0 ? declaredIntervalMs * 3 : 0;
    return Math.max(MIN_STALE_MS, declared, base);
  }
  function freshnessWarning({ lastUpdateMs, nowMs, hasBaseId = false, fromDelta = false, declaredIntervalMs = null }) {
    if (!Number.isFinite(lastUpdateMs)) return "";
    const age = nowMs - lastUpdateMs;
    if (age <= staleLimitMs({ hasBaseId, fromDelta, declaredIntervalMs })) return "";
    const h = Math.round(age / 36e5);
    return ` \u26A0 last update from the phone ${h} h ago (the phone only uploads when it has something new, so it may simply be idle or offline)`;
  }

  // src/trace-render.mjs
  var STATIC_MAX_POINTS = 1500;
  var DETAIL_ZOOM = 16;
  var MAX_PADS_IN_VIEW = 1500;
  function hopArc(a, b, n) {
    const k = Math.cos((a[0] + b[0]) / 2 * Math.PI / 180) || 1;
    const dx = (b[1] - a[1]) * k, dy = b[0] - a[0];
    const len = Math.hypot(dx, dy);
    if (len === 0) return [a, b];
    let px = -dy / len, py = dx / len;
    if (py < 0 || py === 0 && px < 0) {
      px = -px;
      py = -py;
    }
    const h = 0.28 * len;
    const c = [(a[0] + b[0]) / 2 + py * h, (a[1] + b[1]) / 2 + px * h / k];
    const out = [];
    for (let i = 0; i <= n; i++) {
      const t2 = i / n, u = 1 - t2;
      out.push([u * u * a[0] + 2 * u * t2 * c[0] + t2 * t2 * b[0], u * u * a[1] + 2 * u * t2 * c[1] + t2 * t2 * b[1]]);
    }
    return out;
  }
  var BUCKETS = 6;
  function motionsOf(pts) {
    let prev = "unknown";
    return pts.map((p) => {
      const m = p.f.properties?.movement;
      if (m) prev = m;
      return prev;
    });
  }
  function addHopTrace(L2, map2, layer, pts, o) {
    const n = pts.length;
    const style = o.style;
    const motions = o.byMotion ? motionsOf(pts) : null;
    const idxOf = new Map(pts.map((p, i) => [p, i]));
    const gaps = findGaps(pts);
    const stills = o.still === false ? [] : findStillPeriods(pts);
    const hidePad = /* @__PURE__ */ new Set();
    const cutBefore = new Set(gaps.map((g) => g.i));
    const skipInside = /* @__PURE__ */ new Set();
    stills.forEach((s) => {
      for (let k = s.from; k <= s.to; k++) hidePad.add(pts[k]);
      for (let k = s.from + 1; k < s.to; k++) skipInside.add(pts[k]);
      cutBefore.add(s.to);
    });
    const runs = [];
    {
      let cur = [];
      for (let i = 0; i < n; i++) {
        if (skipInside.has(pts[i])) continue;
        if (cutBefore.has(i) && cur.length) {
          runs.push(cur);
          cur = [];
        }
        cur.push(pts[i]);
      }
      if (cur.length) runs.push(cur);
    }
    const dyn = L2.layerGroup().addTo(layer);
    const stat = { vertices: 0, pads: 0, lines: 0 };
    gaps.forEach((g) => {
      const a = pts[g.i - 1], b = pts[g.i];
      const ll = [[a.lat, a.lon], [b.lat, b.lon]];
      const text = gapLabel(g, a, b);
      L2.polyline(ll, { color: "#6b7280", weight: 2, opacity: 0.6, dashArray: "10 8", interactive: false }).addTo(layer);
      L2.polyline(ll, { color: "#6b7280", weight: 14, opacity: 0 }).bindTooltip(text, { sticky: true }).addTo(layer);
    });
    stills.forEach((s) => {
      const label = stillLabel(s, o.fmtTime);
      const detail = `${s.count} points` + (s.numFrom ? ` (#${s.numFrom} to #${s.numTo})` : "");
      L2.circleMarker([s.lat, s.lon], { radius: 10, color: style.stroke, weight: 3, fillColor: style.pad, fillOpacity: 0.9, opacity: 1 }).bindTooltip(`${label}<br>${detail}`, { direction: "top", offset: [0, -8] }).bindPopup(`<b>${label}</b><br>${detail}`).addTo(layer);
    });
    function lineStyle(motion, b) {
      return {
        color: motions && o.motionColors && o.motionColors[motion] || style.arc,
        weight: 3,
        dashArray: "2 7",
        lineCap: "round",
        opacity: 0.3 + 0.7 * (b / (BUCKETS - 1)),
        interactive: false
      };
    }
    function drawLines(runPts, samples) {
      const buckets = /* @__PURE__ */ new Map();
      for (let k = 1; k < runPts.length; k++) {
        const i = idxOf.get(runPts[k]);
        const age = Math.min(BUCKETS - 1, Math.floor((i - 1) / Math.max(1, n - 1) * BUCKETS));
        const key = (motions ? motions[i] : "") + "|" + age;
        if (!buckets.has(key)) buckets.set(key, []);
        const arc = hopArc([runPts[k - 1].lat, runPts[k - 1].lon], [runPts[k].lat, runPts[k].lon], samples);
        stat.vertices += arc.length;
        buckets.get(key).push(arc);
      }
      buckets.forEach((lines, key) => {
        const [motion, ageStr] = key.split("|");
        L2.polyline(lines, lineStyle(motion, +ageStr)).addTo(dyn);
        stat.lines++;
      });
    }
    const radius = n > 5e3 ? 3 : 5;
    function drawPad(p) {
      const i = idxOf.get(p);
      const fade = n > 1 ? i / (n - 1) : 1;
      const c = pointClass(p);
      const odd = c.coarse || c.nonGps;
      const pad = L2.circleMarker([p.lat, p.lon], odd ? { radius, color: "#6b7280", weight: 1.5, dashArray: "2 2", fillColor: "#ffffff", fillOpacity: 0.15, opacity: 0.8 } : { radius, color: style.stroke, weight: 1, fillColor: style.pad, fillOpacity: 0.35 + 0.65 * fade, opacity: 0.4 + 0.6 * fade }).bindTooltip(o.label(p), { direction: "top", offset: [0, -6] });
      if (o.onPadClick) pad.on("click", () => o.onPadClick(p));
      pad.addTo(dyn);
      stat.pads++;
    }
    function render() {
      dyn.clearLayers();
      stat.vertices = 0;
      stat.pads = 0;
      stat.lines = 0;
      if (n <= STATIC_MAX_POINTS) {
        runs.forEach((r) => drawLines(r, 10));
        pts.forEach((p) => {
          if (!hidePad.has(p)) drawPad(p);
        });
        return;
      }
      const detail = map2.getZoom() >= DETAIL_ZOOM;
      const view = map2.getBounds().pad(0.25);
      const inView = (p) => view.contains([p.lat, p.lon]);
      const shown = [];
      runs.forEach((r) => {
        let use = r;
        if (!detail) use = r._simp || (r._simp = simplifyIndices(r, SIMPLIFY_TOLERANCE_M).map((k) => r[k]));
        const vis = use.map(inView);
        const part = [];
        for (let k = 0; k < use.length; k++) {
          const touches = vis[k] || k > 0 && vis[k - 1] || k < use.length - 1 && vis[k + 1];
          if (touches) part.push(use[k]);
          else if (part.length) {
            drawLines(part.slice(), detail ? 6 : 4);
            part.length = 0;
          }
          if (vis[k] && !hidePad.has(use[k])) shown.push(use[k]);
        }
        if (part.length) drawLines(part, detail ? 6 : 4);
      });
      const step = shown.length > MAX_PADS_IN_VIEW ? shown.length / MAX_PADS_IN_VIEW : 1;
      for (let k = 0; k < shown.length; k += step) drawPad(shown[Math.floor(k)]);
    }
    let timer = null;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(render, 80);
    };
    if (n > STATIC_MAX_POINTS) {
      layer.on("add", () => {
        map2.on("moveend zoomend", schedule);
        schedule();
      });
      layer.on("remove", () => {
        clearTimeout(timer);
        map2.off("moveend zoomend", schedule);
      });
    }
    if (n <= STATIC_MAX_POINTS || map2.hasLayer(layer)) render();
    return { gaps, stills, update: render, stats: () => ({ ...stat, n, gaps: gaps.length, stills: stills.length }) };
  }

  // src/phase-accuracy.mjs
  function median(arr) {
    const a = arr.filter((v) => typeof v === "number" && isFinite(v)).sort((x, y) => x - y);
    if (!a.length) return null;
    return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
  }
  function accuracyByCategory(phases) {
    const out = {};
    const meds = {}, pool = {};
    for (const ph of phases) {
      const m = median(ph.accs);
      if (m === null) continue;
      (meds[ph.cat] = meds[ph.cat] || []).push(m);
      (pool[ph.cat] = pool[ph.cat] || []).push(...ph.accs.filter((v) => typeof v === "number" && isFinite(v)));
    }
    for (const cat of Object.keys(meds)) {
      out[cat] = { phases: meds[cat].length, medianOfMedians: median(meds[cat]), pooled: median(pool[cat]), min: Math.min(...meds[cat]), max: Math.max(...meds[cat]) };
    }
    return out;
  }

  // src/i18n/en.mjs
  var en_default = {
    "pair.err.expired": "The QR code expired before the phone answered. On the phone, open HopMap \u2192 Settings \u2192 \u201CPair a desktop app\u2026\u201D, check that it is signed in to the same Murena account, then try again.",
    "pair.err.unreadable": "Pairing failed: unreadable answer from the phone. Try again.",
    "pair.err.sealTimeout": "The phone did not publish the trace for this desktop within {minutes} minutes. On the phone, tap \u201CMatches\u201D when both codes are equal, and check that it is online. Then try again.",
    "pair.err.clockAhead": "This computer's clock is about {minutes} min ahead of the server's: the phone refuses a code with a wrong time. Fix the date and time (enable automatic time) and try again.",
    "unpair.autoForgotten": "This phone unpaired this desktop; its data was removed. Pair again with the link button (\u{1F517}).",
    "unpair.unconfirmed": "The viewer copy of this phone could not be found on the server. If the phone unpaired this desktop, it will be removed here at the next refresh; otherwise check the connection.",
    "pair.err.clockBehind": "This computer's clock is about {minutes} min behind the server's: the phone refuses a code with a wrong time. Fix the date and time (enable automatic time) and try again.",
    "pair.countdown": "This code expires in {time}",
    // V-F7: watch request (hopmap docs/WATCH-REQUEST.md, STATUS-REPORT.md section 5). PROPOSAL wording, owner decision q3 pending.
    "watch_sent": "Request sent at {at}; the phone checks at the latest every {every}.",
    "watch_answered": "Answered at {at}.",
    "watch_no_answer": "No answer after {minutes} min. The phone may be asleep, offline or running an older version.",
    "watch_refused": "This phone refuses watch requests (setting on the phone).",
    "watch_rate_limited": "The phone limits how long it can be watched; try again later.",
    // Viewer-only keys (not in the shared doc)
    "watch_button": "Request position now",
    "watch_button_stop": "Stop requesting",
    "watch_button_hint": "Asks the phone for frequent updates for about 10 minutes (renewed while this window stays open). Nothing is sent in clear; the first answer can take a few minutes.",
    "watch_slow": "Asked the phone for frequent updates; the first answer can take a few minutes.",
    "watch_until": "Frequent updates until {until}.",
    "watch_expired": "The request ended; the phone is back to its normal schedule.",
    "watch_stopped": "Request withdrawn.",
    "watch_too_soon": "Wait a minute before asking again.",
    "watch_write_failed": "Could not send the request. Check the connection and try again.",
    "watch_fix_title": "Position asked from the phone",
    "watch_fix_popup": "At {at}{acc}.",
    // V-F9: status sentences (hopmap docs/STATUS-REPORT.md section 5). PROPOSAL wording, owner decision q3 pending.
    "status_still": "Probably here: still since {since}. Checked {at}, next news expected by {next}.",
    "status_night_quiet": "Probably here: night mode, still since {since}. Checked {at}, next news expected by {next}.",
    "status_moving": "Moving, updated {ago} ago.",
    "status_overdue": "No news since {at} (expected every {every}). Last known: {laststate}. It may be in a tunnel or without network. Do not assume this is the current position.",
    "status_overdue_still": "No news since {at} (expected every {every}). Last known: still at this place since {since}.",
    "status_location_off": "Location is switched off on this phone since {since}.",
    "status_permission_missing": "HopMap has no location permission on this phone since {since}.",
    "status_recording_disabled": "Recording is switched off on this phone since {since}.",
    "status_battery_saver": "Battery saver is on since {since}: updates may be late.",
    "status_no_network": "The phone had no network from {since}; positions are kept on the phone and sent when it reconnects.",
    "status_last_gasp_battery_low": "Last message at {at}: battery low (about {pct} %). The phone may have switched off.",
    "status_last_gasp_battery_low_nopct": "Last message at {at}: battery low. The phone may have switched off.",
    "status_last_gasp_shutdown": "Last message at {at}: the phone was shutting down.",
    "status_last_gasp_location_off": "Last message at {at}: location was switched off.",
    "status_last_gasp_permission_revoked": "Last message at {at}: the location permission was revoked.",
    "status_unknown_old_phone": "Last seen {at}. (This phone does not announce its status.)",
    // Viewer-only keys (not in the shared doc): the "last known" state words and the dimmed marker
    "status_state_still": "still",
    "status_state_walking": "walking",
    "status_state_vehicle": "in a vehicle",
    "status_state_moving": "moving",
    "status_not_current": "Last known position (not necessarily current)"
  };

  // src/i18n/index.mjs
  var catalogues = { en: en_default };
  var current = "en";
  function pickLocale(requested) {
    for (const tag of [].concat(requested || [])) {
      const lang = String(tag).toLowerCase().split("-")[0];
      if (catalogues[lang]) return lang;
    }
    return "en";
  }
  function setLocale(lang) {
    current = catalogues[lang] ? lang : "en";
    return current;
  }
  function t(key, params) {
    const msg = (catalogues[current] && catalogues[current][key]) ?? en_default[key] ?? key;
    return String(msg).replace(/\{(\w+)\}/g, (m, name) => params && name in params ? String(params[name]) : m);
  }

  // src/unpair.mjs
  async function isCertainlyUnpaired({ storeListed, sealedListed, probe }) {
    if (!storeListed || sealedListed) return false;
    try {
      return await probe() === 404;
    } catch (e) {
      return false;
    }
  }

  // src/main.js
  setLocale(pickLocale(typeof navigator !== "undefined" ? navigator.languages : []));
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
    if (b) b.classList.toggle("on", followPosition);
  }
  var DAV_ROOT = "HopMap";
  var SEALED_NAME = VIEWER_SEALED_NAME;
  var traceLayer = null;
  var sealedSets = null;
  var sealedMeta = null;
  var sealedCache = {};
  var paired = null;
  var pairings = [];
  var pairingFor = (storePath) => pairings.find((x) => dirOf(x.sealedPath) === storePath) || null;
  async function savePairings() {
    if (!window.electronSecret) return;
    try {
      await window.electronSecret.set(JSON.stringify({ v: 3, pairings }));
    } catch (e) {
    }
  }
  var followPosition = true;
  var scanData = null;
  var activeStore = null;
  var davConnected = false;
  var lastDavCreds = null;
  var dirOf = (p) => p.slice(0, p.lastIndexOf("/"));
  async function refreshScan() {
    if (!davConnected) {
      scanData = { root: "(not connected)", tree: { name: "", path: ".", type: "dir", children: [] } };
      $("rootPath").textContent = scanData.root;
      renderTree(scanData.tree);
      renderDeviceSelect();
      hideFolders();
      updatePairHint();
      if (!paired) setStatus("", "");
      return;
    }
    let j;
    try {
      const r = await apiFetch("/api/webdav/scan?path=" + encodeURIComponent(DAV_ROOT));
      j = await r.json().catch(() => ({}));
      if (r.status === 404) j = { root: DAV_ROOT, tree: { name: DAV_ROOT, path: DAV_ROOT, type: "dir", children: [] } };
      else if (!r.ok) throw new Error(j.error || "HTTP " + r.status);
    } catch (e) {
      setStatus(`Cannot read your workspace (${e.message}). Retrying at the next refresh.`, "err");
      return;
    }
    scanData = j;
    $("rootPath").textContent = scanData.root;
    renderTree(scanData.tree);
    renderDeviceSelect();
    updatePairHint();
    if (appMode !== "murena" || !paired) return;
    if (!activeStore) activeStore = paired.sealedPath ? dirOf(paired.sealedPath) : null;
    if (activeStore) await showStore(activeStore);
    await refreshOverlays();
  }
  function makeActionable(el) {
    el.tabIndex = 0;
    el.setAttribute("role", "button");
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        el.click();
      }
    });
  }
  function renderTree(node) {
    const el = $("tree");
    el.innerHTML = "";
    el.appendChild(treeNode(node, 0));
  }
  function isStore(node) {
    return node.type === "dir" && (node.children || []).some((c) => c.name === SEALED_NAME || c.name === "pos.bin" || c.type === "dir" && c.name === "pos");
  }
  function treeNode(node, depth) {
    const ul = document.createElement("ul");
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.className = "label";
    if (node.type === "dir") {
      label.textContent = "\u{1F4C1} " + node.name;
      li.className = "dir";
      if (isStore(node)) {
        label.title = "Click to show this device on the map";
        label.onclick = () => selectStore(node.path);
        makeActionable(label);
      }
    } else {
      li.className = "file";
      label.textContent = "\u{1F4C4} " + node.name;
      const meta = document.createElement("span");
      meta.className = "meta";
      meta.textContent = ` ${(node.size / 1024).toFixed(1)} KB \xB7 ${fmtTs(node.mtime)}`;
      label.appendChild(meta);
      if (node.name === SEALED_NAME) label.insertAdjacentHTML("beforeend", '<span class="badge sealed">sealed for this desktop</span>');
      else if (/\.bin$/.test(node.name)) label.insertAdjacentHTML("beforeend", '<span class="badge enc">MLS</span>');
    }
    li.appendChild(label);
    if (node.children && node.children.length) {
      for (const c of node.children) li.appendChild(treeNode(c, depth + 1));
    }
    ul.appendChild(li);
    return ul;
  }
  function deviceTitle(storePath) {
    const d = sealedMeta && sealedMeta.device;
    const model = d && [d.manufacturer, d.model].filter(Boolean).join(" ");
    return model || (storePath.split("/").pop() || storePath);
  }
  function setDevTitle(t2) {
    const el = $("devTitle");
    if (!el) return;
    el.textContent = t2 || "";
    el.hidden = !t2;
  }
  function collectStores(node, out = []) {
    if (node.type === "dir") {
      if (isStore(node)) out.push(node.path);
      for (const c of node.children || []) collectStores(c, out);
    }
    return out;
  }
  function collectSealed(node, out = []) {
    if (node.type === "file" && node.name === SEALED_NAME) out.push(node);
    for (const c of node.children || []) collectSealed(c, out);
    return out;
  }
  function renderDeviceSelect() {
    const sel = $("deviceSelect");
    if (!sel || !scanData) return;
    const stores = collectStores(scanData.tree);
    sel.innerHTML = stores.map((s) => `<option value="${escHtml(s)}">${escHtml(s)}${pairingFor(s) ? "  \u2714 paired" : "  (not paired)"}</option>`).join("");
    if (activeStore && stores.includes(activeStore)) sel.value = activeStore;
  }
  function selectStore(p) {
    activeStore = p;
    hiddenDevices.delete(p);
    setDevTitle("\u{1F438} " + deviceTitle(p));
    const sel = $("deviceSelect");
    if (sel && [...sel.options].some((o) => o.value === p)) sel.value = p;
    showStore(p).then(refreshOverlays);
  }
  async function fetchFile(p) {
    const r = await apiFetch("/api/webdav/file?path=" + encodeURIComponent(p));
    if (!r.ok) throw new Error(p + " \u2192 HTTP " + r.status);
    return new Uint8Array(await r.arrayBuffer());
  }
  var deltaCache = {};
  async function loadDeltas(files, baseId, passphrase) {
    const todo = files.filter((f) => !deltaCache[f.path]);
    for (let i = 0; i < todo.length; i += 4) {
      await Promise.all(todo.slice(i, i + 4).map(async (f) => {
        try {
          const env = await unsealKeystore(await fetchFile(f.path), passphrase);
          const feats = deltaFeatures(env, baseId);
          deltaCache[f.path] = feats ? { features: feats, exportedAt: env.exportedAt } : { bad: true };
        } catch (e) {
          if (!/HTTP|fetch|network/i.test(e.message)) deltaCache[f.path] = { bad: true };
        }
      }));
    }
    return files.map((f) => deltaCache[f.path]).filter((d) => d && d.features);
  }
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
        if (!/HTTP/.test(e.message)) sealedCache[file.path] = { mtime: file.mtime, passphrase, error: e };
        throw e;
      }
    }
    const baseId = entry.env.baseId;
    const files = deltaFilesFor(storeNode, baseId);
    if (files.length || entry.deltaSig) {
      const sig = files.map((f) => f.path + "|" + f.mtime).join(",");
      if (sig !== entry.deltaSig) {
        try {
          entry.deltas = await loadDeltas(files, baseId, passphrase);
          entry.deltaSig = sig;
          entry.sets = combineSets(entry.baseSets, entry.deltas.map((d) => d.features));
        } catch (e) {
        }
      }
    }
    return entry;
  }
  function snapshotText(entry, file, hasStatus = false) {
    const env = entry.env;
    const at = env && env.exportedAt ? fmtTs(env.exportedAt) : fmtTs(file.mtime);
    const baseT = new Date(env && env.exportedAt ? env.exportedAt : file.mtime).getTime();
    const deltaT = Math.max(-Infinity, ...entry.deltas.map((d) => Date.parse(d.exportedAt || "")).filter(Number.isFinite));
    const fromDelta = Number.isFinite(deltaT) && deltaT > baseT;
    const last = fromDelta ? deltaT : baseT;
    const declared = env && Number.isFinite(env.uploadIntervalMs) ? env.uploadIntervalMs : null;
    return `trace as of ${fromDelta ? fmtTs(last) : at}` + (hasStatus ? "" : freshnessWarning({
      lastUpdateMs: last,
      nowMs: Date.now(),
      hasBaseId: env && env.baseId != null,
      fromDelta,
      declaredIntervalMs: declared
    }));
  }
  async function showStore(storePath) {
    if (!scanData) return;
    const storeNode = findNode(scanData.tree, storePath);
    if (!storeNode) return;
    const file = findFile(storeNode, SEALED_NAME);
    if (!paired) {
      setStatus("This desktop is not paired yet: pair it with your phone (\u{1F517}) to read the trace.", "err");
      return;
    }
    const pr = pairingFor(storePath);
    updateDeviceButtons();
    if (!pr) {
      if (activeStore === storePath) {
        clearTrace();
        sealedSets = null;
        sealedMeta = null;
        setDevTitle("\u{1F438} " + deviceTitle(storePath));
      }
      setStatus(`${storePath} is a phone this desktop is not paired with. Use \u201CPair another phone\u201D (\u{1F517}) to add it.`, "err");
      return;
    }
    if (!file) {
      const certain = await isCertainlyUnpaired({
        storeListed: true,
        sealedListed: false,
        probe: async () => (await apiFetch("/api/webdav/file?path=" + encodeURIComponent(storePath + "/" + SEALED_NAME))).status
      });
      if (certain) {
        await forgetPhone(storePath, t("unpair.autoForgotten"));
        return;
      }
      setStatus(t("unpair.unconfirmed"), "err");
      return;
    }
    let entry;
    setMapBusy(true);
    try {
      if (!statusCache.has(storePath)) await pollStatus(storePath);
      entry = await openSealed(file, pr.passphrase, storeNode);
    } catch (e) {
      const netErr = /HTTP/.test(e.message);
      setStatus(netErr ? `Cannot read the trace of ${storePath}: ${e.message}. Retrying at the next refresh.` : `The saved key no longer opens this phone's trace (it was probably paired with another desktop). Use Advanced > "Forget this phone", then pair again (\u{1F517}). Not retrying until the file changes.`, "err");
      return;
    } finally {
      setMapBusy(false);
    }
    if (activeStore !== storePath || appMode !== "murena") return;
    const changed = sealedSets !== entry.sets;
    sealedMeta = entry.env;
    sealedSets = entry.sets;
    lastNewsMs = newsTimeOf(entry, file);
    deviceInfo.set(storePath, { env: entry.env });
    if (changed || !traceLayer) drawTraceSets(sealedSets);
    setDevTitle("\u{1F438} " + deviceTitle(storePath));
    setStatus(`Trace ${sealedSets.filtered.length} pt(s) / ${sealedSets.noRaw ? "raw stays on the phone" : "raw " + sealedSets.raw.length + " pt(s)"} \u2014 ${snapshotText(entry, file, !!statusOf(storePath))}`, "ok");
    renderStatusBox();
  }
  var hiddenDevices = /* @__PURE__ */ new Set();
  var deviceInfo = /* @__PURE__ */ new Map();
  var overlays = /* @__PURE__ */ new Map();
  function baseLabel(dir) {
    const d = deviceInfo.get(dir)?.env?.device;
    const model = d && [d.manufacturer, d.model].filter(Boolean).join(" ");
    return model || dir.split("/").pop() || dir;
  }
  function deviceLabel(dir) {
    const b = baseLabel(dir);
    const dup = pairings.some((x) => dirOf(x.sealedPath) !== dir && baseLabel(dirOf(x.sealedPath)) === b);
    return dup ? b + " \xB7 " + (dir.split("/").pop() || "").slice(0, 4) : b;
  }
  var mainHidden = () => appMode === "murena" && !!activeStore && hiddenDevices.has(activeStore);
  function removeOverlay(dir) {
    const o = overlays.get(dir);
    if (o && map.hasLayer(o.layer)) map.removeLayer(o.layer);
    overlays.delete(dir);
  }
  function clearOverlays() {
    for (const d of [...overlays.keys()]) removeOverlay(d);
  }
  function drawOverlay(dir, sets) {
    const old = overlays.get(dir);
    if (old && map.hasLayer(old.layer)) map.removeLayer(old.layer);
    const pts = toPtsLocal(applyRange(sets).filtered, rangeNumbers(sets.filtered));
    const layer = L.layerGroup();
    if (pts.length) {
      const st = deviceStyle(dir);
      addHopTrace2(layer, pts, null, st);
      const cur = currentPosition(pts, showAllPts);
      const last = cur.point;
      L.marker([last.lat, last.lon], { icon: frogIcon(st), keyboard: false }).bindPopup(currentMarkerHtml(cur, escHtml(deviceLabel(dir)))).addTo(layer);
    }
    overlays.set(dir, { layer, sets, pts });
    if (appMode === "murena" && !hiddenDevices.has(dir)) layer.addTo(map);
  }
  function redrawOverlays() {
    for (const [dir, o] of [...overlays]) drawOverlay(dir, o.sets);
  }
  async function refreshOverlays() {
    if (appMode !== "murena" || !scanData) return;
    const dirs = new Set(pairings.map((x) => dirOf(x.sealedPath)));
    for (const d of [...overlays.keys()]) if (!dirs.has(d) || d === activeStore) removeOverlay(d);
    for (const pr of pairings) {
      const dir = dirOf(pr.sealedPath);
      if (dir === activeStore) continue;
      const node = findNode(scanData.tree, dir);
      const file = node && findFile(node, SEALED_NAME);
      if (!file) {
        removeOverlay(dir);
        continue;
      }
      try {
        const entry = await openSealed(file, pr.passphrase, node);
        if (appMode !== "murena" || dir === activeStore) continue;
        deviceInfo.set(dir, { env: entry.env });
        if (!overlays.has(dir) || overlays.get(dir).sets !== entry.sets) drawOverlay(dir, entry.sets);
      } catch (e) {
      }
    }
    applyVisibility();
  }
  function applyVisibility() {
    for (const [dir, o] of overlays) {
      const show = appMode === "murena" && !hiddenDevices.has(dir);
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
    if (on) hiddenDevices.delete(dir);
    else hiddenDevices.add(dir);
    applyVisibility();
  }
  function renderDeviceList() {
    const sec = $("devicesSection"), host = $("deviceList");
    if (!sec || !host) return;
    sec.hidden = !pairings.length;
    const when = (iso) => {
      const d = new Date(iso);
      return isNaN(d) ? "" : d.toLocaleString(void 0, { hour12: false, dateStyle: "short", timeStyle: "short" });
    };
    host.innerHTML = pairings.map((x) => dirOf(x.sealedPath)).sort().map((dir) => {
      const st = deviceStyle(dir);
      const env = deviceInfo.get(dir)?.env;
      const hidden = hiddenDevices.has(dir);
      const main = dir === activeStore;
      const label = deviceLabel(dir);
      const sub = [main ? "selected" : "", st.name, env && env.exportedAt ? "as of " + when(env.exportedAt) : ""].filter(Boolean).join(" \xB7 ");
      return `<li class="dev-row${hidden ? " off" : ""}${main ? " main" : ""}" data-dir="${escHtml(dir)}">
      <button class="dev-eye" aria-pressed="${!hidden}" title="${hidden ? "Show" : "Hide"} on the map" aria-label="${hidden ? "Show" : "Hide"} ${escHtml(label)} on the map">${hidden ? "\u{1F648}" : "\u{1F441}"}</button>
      <button class="dev-pick" title="Select this phone: details, \u2190 \u2192 stepping, phases">${frogSvg(st, 30, 27)}<span class="dev-txt"><b>${escHtml(label)}</b><small>${escHtml(sub)}</small></span></button>
    </li>`;
    }).join("");
  }
  $("deviceList").onclick = (e) => {
    const li = e.target.closest(".dev-row");
    if (!li) return;
    const dir = li.dataset.dir;
    if (e.target.closest(".dev-eye")) setDeviceVisible(dir, hiddenDevices.has(dir));
    else if (e.target.closest(".dev-pick")) selectStore(dir);
  };
  function setMapBusy(on) {
    const el = $("mapBusy");
    if (el) el.hidden = !on;
  }
  $("fitBtn").onclick = () => {
    const b = L.latLngBounds([]);
    const add = (pts) => {
      for (const p of pts) b.extend([p.lat, p.lon]);
    };
    if (!mainHidden()) add(viewMode === "raw" && rawPtsArr.length ? rawPtsArr : filteredPtsArr);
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
  var noRawOnPhone = false;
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
  var DEVICE_STYLES = [
    { kind: "frog", name: "Frog", fill: "#3cb371", stroke: "#1d6b42", arc: "#2e8b57", pad: "#5fae7a" },
    { kind: "toad", name: "Toad", fill: "#d99a2b", stroke: "#8a5a07", arc: "#b9770e", pad: "#e3b95f" },
    { kind: "tadpole", name: "Tadpole", fill: "#4a90c2", stroke: "#1f5f8b", arc: "#2b6a96", pad: "#82b6da" },
    { kind: "treefrog", name: "Tree frog", fill: "#b565d9", stroke: "#6d2f8c", arc: "#8e44ad", pad: "#cb96e2" }
  ];
  var REPLAY_STYLE = { kind: "frog", fill: "#f2b705", stroke: "#a87b00" };
  function deviceStyle(dir) {
    const pr = pairings.find((x) => dirOf(x.sealedPath) === dir);
    return DEVICE_STYLES[(pr && Number.isInteger(pr.style) ? pr.style : 0) % DEVICE_STYLES.length];
  }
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
  function frogShapes(kind, f, st) {
    const eye = (x, y, r, pr) => `<circle cx="${x}" cy="${y}" r="${r}" fill="#fff"/><circle cx="${x}" cy="${y}" r="${pr}" fill="#111"/>`;
    if (kind === "toad") {
      return `<ellipse cx="0" cy="5" rx="16" ry="9" fill="${f}" stroke="${st}" stroke-width="2"/>
      <circle cx="-9" cy="-2" r="4.5" fill="${f}" stroke="${st}" stroke-width="2"/><circle cx="9" cy="-2" r="4.5" fill="${f}" stroke="${st}" stroke-width="2"/>
      ${eye(-9, -3, 2, 1)}${eye(9, -3, 2, 1)}
      <circle cx="-5" cy="6" r="1.8" fill="${st}" opacity=".55"/><circle cx="4" cy="8" r="1.8" fill="${st}" opacity=".55"/><circle cx="-11" cy="9" r="1.5" fill="${st}" opacity=".55"/><circle cx="10" cy="5" r="1.5" fill="${st}" opacity=".55"/>`;
    }
    if (kind === "tadpole") {
      return `<path d="M2 4 Q6 -3 9 4 T 15 4" fill="none" stroke="${st}" stroke-width="4.5" stroke-linecap="round"/>
      <path d="M2 4 Q6 -3 9 4 T 15 4" fill="none" stroke="${f}" stroke-width="2" stroke-linecap="round"/>
      <circle cx="-6" cy="3" r="10" fill="${f}" stroke="${st}" stroke-width="2"/>
      ${eye(-10, -1, 2.8, 1.2)}${eye(-2, -1, 2.8, 1.2)}`;
    }
    if (kind === "treefrog") {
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
  function frogSvg(style, w = 36, h = 32) {
    return `<svg width="${w}" height="${h}" viewBox="-18 -14 36 32" aria-hidden="true">${frogShapes(style.kind, style.fill, style.stroke)}</svg>`;
  }
  function frogIcon(style = DEVICE_STYLES[0]) {
    return L.divIcon({ className: "frog-icon", html: frogSvg(style), iconSize: [36, 32], iconAnchor: [18, 24], popupAnchor: [0, -22] });
  }
  function setFrogHop(marker, on) {
    const el = marker && marker.getElement && marker.getElement();
    if (el) el.classList.toggle("hop", !!on);
  }
  var MOTION_COLORS = { stopped: "#c98a0b", walking: "#2e8b57", vehicle: "#2b6a96" };
  var colorByMotion = false;
  var showAllPts = false;
  function padLabel(p) {
    const props = p.f.properties || {};
    const c = pointClass(p);
    return "#" + p.num + (p.ts ? " " + fmtTs(p.dts || p.ts) : "") + (props.accuracy_m ? ` \xB1${Math.round(props.accuracy_m)} m` : "") + (c.nonGps ? ` (${props.provider}, not GPS)` : "") + (c.coarse ? " (coarse)" : "");
  }
  function addHopTrace2(layer, pts, onPadClick, style = DEVICE_STYLES[0], byMotion = false) {
    return addHopTrace(L, map, layer, drawnPoints(pts, showAllPts), {
      style,
      byMotion,
      motionColors: MOTION_COLORS,
      onPadClick,
      label: padLabel
    });
  }
  function currentMarkerHtml(cur, title) {
    const p = cur.point;
    const acc = p.f.properties?.accuracy_m;
    const ni = cur.newerIgnored;
    return `<b>${title}</b> #${p.num}<br>${seenHtml(p)}` + (acc ? `<br>accuracy \xB1${Math.round(acc)} m` : "") + (ni ? `<br><i>A newer, less precise fix (#${ni.num}, ${fmtTs(ni.dts || ni.ts)}${ni.f.properties?.accuracy_m ? `, \xB1${Math.round(ni.f.properties.accuracy_m)} m` : ""}) is not shown.</i>` : "");
  }
  function updateEmptyState() {
    const el = $("emptyState");
    if (el) el.hidden = !(appMode === "murena" && !traceLayer && !paired);
  }
  function clearTrace() {
    lastSets = null;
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
    removeWatchMarker();
    currentFrog = null;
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
    updateEmptyState();
  }
  var replay = null;
  function stopReplay() {
    if (replay?.raf) cancelAnimationFrame(replay.raf);
    if (replay?.marker) {
      map.removeLayer(replay.marker);
    }
    replay = null;
    const pb = $("playBtn");
    if (pb) pb.textContent = "\u25B6";
  }
  function startReplay(pts) {
    stopReplay();
    if (!pts.length) return;
    $("replayBar").hidden = false;
    const seek = $("seek");
    seek.max = String(pts.length - 1);
    seek.value = "0";
    const marker = L.marker([pts[0].lat, pts[0].lon], { icon: frogIcon(REPLAY_STYLE), keyboard: false, zIndexOffset: 500 });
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
    if (!replay) return;
    replay.playing = !replay.playing;
    $("playBtn").textContent = replay.playing ? "\u23F8" : "\u25B6";
    setFrogHop(replay.marker, replay.playing);
    if (replay.playing) {
      if (replay.pos >= replay.pts.length - 1) replay.pos = 0;
      replay.wallStart = performance.now();
      replay.traceStart = replay.pts[Math.floor(replay.pos)].t;
      const step = () => {
        if (!replay || !replay.playing) return;
        const speed = parseFloat($("speed").value);
        const t2 = replay.traceStart + (performance.now() - replay.wallStart) * speed;
        const pts = replay.pts;
        let i = 0;
        while (i < pts.length - 1 && pts[i + 1].t < t2) i++;
        if (i >= pts.length - 1) {
          replay.pos = pts.length - 1;
          replay.playing = false;
          setFrogHop(replay.marker, false);
          $("playBtn").textContent = "\u25B6";
          updateReplayLabel();
          drawReplayMarker();
          return;
        }
        const a = pts[i], b = pts[i + 1];
        const f = b.t > a.t ? Math.min(1, Math.max(0, (t2 - a.t) / (b.t - a.t))) : 0;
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
    $("replayTime").textContent = pts[i].ts ? fmtTs(pts[i].dts || pts[i].ts) : "";
  }
  var API_TOKEN = window.hopmapApiToken || (document.querySelector('meta[name="hopmap-token"]') || {}).content || "";
  function apiFetch(url, opts = {}) {
    return fetch(url, { ...opts, headers: { "X-HopMap-Client": "1", "X-HopMap-Token": API_TOKEN, ...opts.headers || {} } });
  }
  function fmtTs(ts) {
    const d = new Date(ts);
    if (isNaN(d)) return "invalid time";
    const utc = d.toISOString().slice(0, 19).replace("T", " ") + " UTC";
    return d.toLocaleString(void 0, { hour12: false }) + "  (" + utc + ")";
  }
  function seenHtml(p) {
    return "last seen " + fmtTs(p.dts || p.ts) + (p.fix ? "<br>position measured " + fmtTs(p.fix) : "");
  }
  function escHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function toPtsLocal(features, numOf) {
    const pts = sortByTime((features || []).filter((f) => f.geometry && f.geometry.type === "Point" && Array.isArray(f.geometry.coordinates)).map((f) => {
      const raw = f.properties?.timestamp;
      const t2 = typeof raw === "number" ? raw : Date.parse(raw || "") || 0;
      const ts = typeof raw === "number" ? new Date(raw).toISOString() : String(raw || "");
      const dts = f.properties?.replaced_timestamp || ts;
      return { f, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1], ts, dts, t: t2, fix: lastFixIso(f.properties) };
    }));
    numberPoints(pts);
    if (numOf) pts.forEach((p) => {
      if (numOf.has(p.f)) p.num = numOf.get(p.f);
    });
    return pts;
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
    if (!el || !sec) return;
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
    if (fl) fl.textContent = `// filtered trace \u2014 ${filteredPtsArr.length} pt(s)` + (viewMode === "filtered" ? " \u2014 \u2190 \u2192 steps here (click a map point to jump here)" : "");
    if (rl) rl.textContent = `// raw measurements \u2014 ${rawPtsArr.length} pt(s) (includes rejected points)` + (viewMode === "raw" ? " \u2014 \u2190 \u2192 steps here" : "");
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
    if (!rawPtsArr.length || !filteredPtsArr.length) return;
    let j = -1;
    for (const rp of rawPtsArr) {
      if (filteredTsSet.has(rp.ts)) continue;
      while (j + 1 < filteredPtsArr.length && filteredPtsArr[j + 1].ts <= rp.ts) j++;
      const ref = j >= 0 ? filteredPtsArr[j] : null;
      rejectedCauseMap.set(rp.ts, { ref, distM: ref ? haversineM(ref.lat, ref.lon, rp.lat, rp.lon) : null });
    }
  }
  function rejectionCause(p) {
    const hit = rejectedCauseMap.get(p.ts);
    if (hit) return hit;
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
    if (!rawPtsArr.length) return;
    if (viewMode !== "raw") setViewMode("raw");
    const p = rawPtsArr[i];
    let target = p;
    if (isProvisional(p)) {
      for (let k = i + 1; k < rawPtsArr.length; k++) {
        if (!isProvisional(rawPtsArr[k])) {
          target = rawPtsArr[k];
          break;
        }
      }
      if (target === p && rawNavPts.length) target = rawNavPts[rawNavPts.length - 1];
    }
    const ni = rawNavPts.indexOf(target);
    if (ni >= 0) stepTo(ni);
  }
  function userStepTo(i) {
    followPosition = false;
    updateFollowBtn();
    stepTo(i);
  }
  function stepTo(i) {
    const pts = currentStepPts();
    if (!pts.length || !map) return;
    stepIdx = Math.max(0, Math.min(pts.length - 1, i));
    const p = pts[stepIdx];
    const rejected = isRejected(p);
    if (stepMarker) {
      map.removeLayer(stepMarker);
      stepMarker = null;
    }
    stepMarker = L.circleMarker([p.lat, p.lon], { radius: 9, color: rejected ? "#dc2626" : "#f59e0b", weight: 3, fillColor: rejected ? "#dc2626" : "#f59e0b", fillOpacity: 0.9 }).addTo(map).bindTooltip(`#${p.num} \u2014${fmtTs(p.dts || p.ts)}` + (p.f.properties?.accuracy_m ? ` \xB1${Math.round(p.f.properties.accuracy_m)} m` : "") + (rejected ? " \u2014 REJECTED" : "") + (viewMode === "raw" && provGroups.get(p.ts)?.length ? ` (+${provGroups.get(p.ts).length} provisional)` : ""), { direction: "top" });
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
    setStatus(`Point #${p.num} (${stepIdx + 1}/${pts.length}, ${viewMode}) \u2014 ${fmtTs(p.dts || p.ts)}` + (p.f.properties?.accuracy_m ? `, accuracy \xB1${Math.round(p.f.properties.accuracy_m)} m` : "") + (rejected ? " \u2014 rejected by the filter" : ""), rejected ? "err" : "ok");
    if (selCircle) map.flyToBounds(selCircle.getBounds().pad(0.2), { maxZoom: 18 });
    else map.setView([p.lat, p.lon], Math.max(map.getZoom(), 15));
  }
  function renderPointInfo(p, rejected) {
    const host = $("pointInfo");
    if (!host) return;
    if (!p) {
      host.innerHTML = '<p class="hint">No point selected yet \u2014 use \u2190 \u2192 or click a map point.</p>';
      return;
    }
    const f = p.f || {};
    const props = f.properties || {};
    const coords = Array.isArray(f.geometry?.coordinates) ? f.geometry.coordinates : [];
    const isTs = (k, v) => /timestamp|time|date/i.test(k) && typeof v === "string" && !isNaN(Date.parse(v));
    const rows = Object.entries(props).map(([k, v]) => `<tr><td>${escHtml(k)}</td><td>${isTs(k, v) ? escHtml(fmtTs(v)) : escHtml(typeof v === "object" ? JSON.stringify(v) : String(v))}</td></tr>`);
    if (!rows.length) rows.push('<tr><td colspan="2" class="hint">(no properties)</td></tr>');
    if (p.num) rows.unshift(`<tr><td>number</td><td>#${p.num} (by time, 1-based)</td></tr>`);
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
        if (prev.t) parts.push(`\u2190 prev: <b>${fmtSec((p.t - prev.t) / 1e3)}</b>`);
      } else {
        parts.push("\u2190 prev: <b>\u2014</b> (first point)");
      }
      if (stepIdx < pts.length - 1) {
        const next = pts[stepIdx + 1];
        if (next.t) parts.push(`next \u2192: <b>${fmtSec((next.t - p.t) / 1e3)}</b>`);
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
    if (b) b.onclick = () => {
      if (viewMode === "raw") setRejectedVisible(!rejectedOn);
    };
  }
  function updateRawButton() {
    const b = $("modeRaw");
    if (!b) return;
    b.title = noRawOnPhone ? NO_RAW_MESSAGE : "";
    b.style.opacity = noRawOnPhone ? "0.6" : "";
  }
  function setViewMode(mode) {
    if (mode === "raw" && !rawNavPts.length) {
      setStatus(noRawOnPhone ? NO_RAW_MESSAGE : rawPtsArr.length ? "No final raw points available (only provisional fixes) for this trace" : "No raw points available for this trace", "err");
      return;
    }
    viewMode = mode;
    $("modeFiltered")?.classList.toggle("on", mode === "filtered");
    $("modeRaw")?.classList.toggle("on", mode === "raw");
    const rt = $("rejectedToggle");
    if (rt) rt.disabled = mode !== "raw";
    if (mode === "filtered") setRejectedVisible(false);
    else {
      setRejectedVisible(rejectedOn);
    }
    clearPhase();
    syncModeLayers();
    updateGjLabels();
    const pts = currentStepPts();
    if (pts.length) stepTo(pts.length - 1);
  }
  function syncModeLayers() {
    if (!map) return;
    const showFiltered = viewMode === "filtered";
    const shown = !mainHidden();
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
    if (!layer || !map) return;
    if (viewMode === "raw" && rejectedOn && !mainHidden()) {
      if (!map.hasLayer(layer)) layer.addTo(map);
    } else if (map.hasLayer(layer)) map.removeLayer(layer);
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
    a.download = "hopmap-trace-decrypted.geojson";
    a.click();
    URL.revokeObjectURL(a.href);
    setStatus(`Downloaded hopmap-trace-decrypted.geojson \u2014 ${feats.length} filtered + ${rawOnly.length} raw-only point(s), decrypted locally`, "ok");
  }
  document.addEventListener("keydown", (e) => {
    if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "SELECT" || e.target.isContentEditable)) return;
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
    noRawOnPhone = false;
    updateRawButton();
    rawPtsArr = [];
    filteredTsSet = new Set(filteredPtsArr.map((p) => p.ts));
    rawNavPts = [];
    provGroups = /* @__PURE__ */ new Map();
    rawIdxOf = /* @__PURE__ */ new Map();
    stepPts = filteredPtsArr;
    renderGeojsonBrowsable(filteredPtsArr, []);
    if (viewMode !== "filtered") setViewMode("filtered");
    if ($("downloadGeojson")) $("downloadGeojson").disabled = !filteredPtsArr.length;
    analyzePhases();
    const pts = stepPts;
    if (!pts.length) return;
    startReplay(pts);
    traceLayer = L.layerGroup();
    const latlngs = pts.map((p) => [p.lat, p.lon]);
    addHopTrace2(traceLayer, pts, null, DEVICE_STYLES[0], colorByMotion);
    const cur = currentPosition(pts, showAllPts);
    const last = cur.point;
    const acc = last.f.properties?.accuracy_m;
    const marker = L.marker([last.lat, last.lon], { icon: frogIcon(), keyboard: false }).addTo(traceLayer);
    marker.bindPopup(currentMarkerHtml(cur, "Current position"));
    if (acc) L.circle([last.lat, last.lon], { radius: acc, color: "#2e8b57", opacity: 0.35, fillOpacity: 0.06 }).addTo(traceLayer);
    traceLayer.addTo(map);
    updateEmptyState();
    if (followPosition) {
      const zoom = Math.max(map.getZoom(), 14);
      map.setView([last.lat, last.lon], zoom);
    } else {
      map.fitBounds(L.polyline(latlngs).getBounds().pad(0.2));
    }
  }
  var rangeFrom = null;
  var rangeTo = null;
  var lastSets = null;
  function ptTime(f) {
    const raw = f.properties?.timestamp;
    return typeof raw === "number" ? raw : Date.parse(raw || "");
  }
  function applyRange(sets) {
    if (rangeFrom == null && rangeTo == null) return sets;
    const keep = (f) => {
      const t2 = ptTime(f);
      return Number.isFinite(t2) && (rangeFrom == null || t2 >= rangeFrom) && (rangeTo == null || t2 <= rangeTo);
    };
    return { filtered: sets.filtered.filter(keep), raw: (sets.raw || []).filter(keep) };
  }
  function rangeNumbers(allFeatures) {
    if (rangeFrom == null && rangeTo == null) return null;
    return new Map(toPtsLocal(allFeatures).map((p) => [p.f, p.num]));
  }
  var toLocalInput = (ms) => {
    const d = new Date(ms - new Date(ms).getTimezoneOffset() * 6e4);
    return d.toISOString().slice(0, 16);
  };
  function lastTraceTime() {
    const f = lastSets && lastSets.filtered;
    const t2 = f && f.length ? Math.max(...f.map(ptTime).filter(Number.isFinite)) : NaN;
    return Number.isFinite(t2) ? t2 : null;
  }
  function setRange(from, to) {
    rangeFrom = from;
    rangeTo = to;
    $("rangeFrom").value = from == null ? "" : toLocalInput(from);
    $("rangeTo").value = to == null ? "" : toLocalInput(to);
    const span = from != null && to == null && lastTraceTime() != null ? lastTraceTime() - from : null;
    $("range1h").classList.toggle("on", span === 36e5);
    $("range24h").classList.toggle("on", span === 864e5);
    $("rangeAll").classList.toggle("on", from == null && to == null);
    if (lastSets) {
      followPosition = false;
      updateFollowBtn();
      drawTraceSets(lastSets);
    }
    redrawOverlays();
  }
  $("rangeFrom").onchange = () => {
    const v = $("rangeFrom").value;
    setRange(v ? new Date(v).getTime() : null, rangeTo);
  };
  $("rangeTo").onchange = () => {
    const v = $("rangeTo").value;
    setRange(rangeFrom, v ? new Date(v).getTime() : null);
  };
  $("range1h").onclick = () => {
    const t2 = lastTraceTime();
    if (t2 != null) setRange(t2 - 36e5, null);
  };
  $("range24h").onclick = () => {
    const t2 = lastTraceTime();
    if (t2 != null) setRange(t2 - 864e5, null);
  };
  $("rangeAll").onclick = () => setRange(null, null);
  function drawTraceSets(allSets) {
    const sets = applyRange(allSets);
    const ri = $("rangeInfo");
    if (ri) {
      const active = rangeFrom != null || rangeTo != null;
      ri.hidden = !active;
      if (active) ri.textContent = `${sets.filtered.length} of ${allSets.filtered.length} trace point(s) in this range` + (sets.filtered.length ? "" : ": nothing here, widen the range or press All");
    }
    clearTrace();
    lastSets = allSets;
    noRawOnPhone = !!allSets.noRaw;
    updateRawButton();
    showFolders();
    filteredPtsArr = toPtsLocal(sets.filtered, rangeNumbers(allSets.filtered));
    rawPtsArr = toPtsLocal(sets.raw || [], rangeNumbers(allSets.raw || []));
    filteredTsSet = new Set(filteredPtsArr.map((p) => p.ts));
    computeRejectedCauses();
    buildRawNav();
    if (noRawOnPhone && viewMode !== "filtered") setViewMode("filtered");
    stepPts = currentStepPts();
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
      const st = appMode === "murena" && activeStore ? deviceStyle(activeStore) : DEVICE_STYLES[0];
      addHopTrace2(filteredLayer, filteredPts, (p) => userStepTo(filteredPtsArr.indexOf(p)), st, colorByMotion);
      const cur = currentPosition(filteredPts, showAllPts);
      const last = cur.point;
      const acc = last.f.properties?.accuracy_m;
      const marker = L.marker([last.lat, last.lon], { icon: frogIcon(st), keyboard: false }).addTo(filteredLayer);
      marker.bindPopup(currentMarkerHtml(cur, "Current position"));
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
    syncModeLayers();
    if ($("downloadGeojson")) $("downloadGeojson").disabled = false;
    updateEmptyState();
    const navPts = currentStepPts();
    if (navPts.length) stepTo(navPts.length - 1);
  }
  function findFile(node, name) {
    if (node.type === "file" && node.name === name) return node;
    for (const c of node.children || []) {
      const r = findFile(c, name);
      if (r) return r;
    }
    return null;
  }
  async function importGeojsonText(name, j) {
    const features = j && j.type === "FeatureCollection" && Array.isArray(j.features) ? j.features : j && j.type === "Feature" ? [j] : [];
    drawFeatures(features);
    setStatus(`${features.length} point(s) imported from ${name}`, features.length ? "ok" : "err");
  }
  function isAppBackup(j) {
    return !!(j && (j.app?.name === "HopMap" || j.app?.name === "FindMe") && j.exportedAt);
  }
  async function importBackupText(name, j) {
    if (!isAppBackup(j)) {
      setStatus("Backup import failed: not a HopMap (or FindMe) backup (missing app.name/exportedAt)", "err");
      return;
    }
    const events = j.events || [];
    backups[name] = j;
    const keys = Object.keys(backups);
    if (keys.length > 20) {
      for (const k of keys.slice(0, keys.length - 20)) delete backups[k];
    }
    lastImported = name;
    const badge = $("modeBadge");
    if (badge && appMode === "import") {
      badge.textContent = `\u{1F4E5} ${name}`;
      badge.classList.add("import");
    }
    if (appMode === "import") setDevTitle(backupTitle(name, j));
    refreshBackupSelectors();
    renderAnalysis(name);
    if (Object.keys(backups).length >= 2) renderCompare();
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
    if (isAppBackup(j)) await importBackupText(file.name, j);
    else await importGeojsonText(file.name, j);
  }
  async function renderImportHistory() {
    const host = $("importHistory"), sec = $("historySection");
    if (!host || !sec || !window.electronStore) return;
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
    if (isAppBackup(j)) await importBackupText(r.name, j);
    else await importGeojsonText(r.name, j);
    renderImportHistory();
  }
  if (window.electronStore) {
    $("backupFile").addEventListener("click", async (e) => {
      e.preventDefault();
      const r = await window.electronStore.pickImport();
      if (r) await importElectronFile(r);
    });
  }
  var appMode = "murena";
  var liveTimer = null;
  var lastImported = null;
  function startLive() {
    if (liveTimer) return;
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
    if (!ti || !tm || !vi || !vm) return;
    const show = (mode) => {
      clearTrace();
      clearOverlays();
      appMode = mode;
      ti.classList.toggle("on", mode === "import");
      tm.classList.toggle("on", mode === "murena");
      vi.hidden = mode !== "import";
      vm.hidden = mode !== "murena";
      const badge = $("modeBadge");
      if (badge) {
        if (mode === "murena") {
          badge.textContent = "\u{1F438} murena live";
          badge.classList.remove("import");
        } else {
          badge.textContent = lastImported ? `\u{1F4E5} ${lastImported}` : "\u{1F4E5} import backup";
          badge.classList.add("import");
        }
      }
      const anaTab = $("viewAnalysis");
      if (anaTab) anaTab.style.display = mode === "murena" ? "none" : "";
      if (mode === "murena") {
        setDevTitle(activeStore ? "\u{1F438} " + deviceTitle(activeStore) : "\u{1F438} murena live");
        startLive();
      } else {
        stopLive();
        if (lastImported && backups[lastImported]) displayBackup(lastImported, roleOf(lastImported));
        else {
          setDevTitle("\u{1F4E5} import backup");
          const gs = $("geojsonSection");
          if (gs) gs.hidden = true;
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
    const R2 = 6371e3, rad2 = Math.PI / 180;
    const dLat = (lat2 - lat1) * rad2, dLon = (lon2 - lon1) * rad2;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad2) * Math.cos(lat2 * rad2) * Math.sin(dLon / 2) ** 2;
    return 2 * R2 * Math.asin(Math.sqrt(a));
  }
  function statsOf(arr) {
    const a = arr.filter((v) => typeof v === "number" && isFinite(v));
    if (!a.length) return null;
    const mean = a.reduce((s2, v) => s2 + v, 0) / a.length;
    const s = [...a].sort((x, y) => x - y);
    const median2 = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
    const sd = Math.sqrt(a.reduce((s2, v) => s2 + (v - mean) ** 2, 0) / a.length);
    return { mean, median: median2, sd };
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
    if (!mv) return { v: "unknown", why: "no movement property" };
    const acc = p.f.properties?.accuracy_m ?? null;
    const prevAcc = prev ? prev.f.properties?.accuracy_m ?? null : null;
    const s = typeof p.f.properties?.steps === "number" ? p.f.properties.steps : null;
    if (mv === "stopped" && s != null && s > 0) return { v: "contradicted", why: `stopped but ${s} step(s) recorded` };
    let v = null;
    if (prev && prev.t && p.t > prev.t) v = haversineM(prev.lat, prev.lon, p.lat, p.lon) / ((p.t - prev.t) / 1e3);
    if (v == null && p.f.properties?.speed_mps != null) v = p.f.properties.speed_mps;
    if (v == null) return { v: "unreliable", why: "no speed available" };
    if (mv === "walking" && s != null && s > 0 && v < th.vehicle) return { v: "confirmed", why: `${s} step(s) corroborate walking` };
    if (prev && acc != null && prevAcc != null) {
      const d = haversineM(prev.lat, prev.lon, p.lat, p.lon);
      if (d < acc + prevAcc) return { v: "unreliable", why: `accuracy circles overlap (\xB1${Math.round(acc)}+${Math.round(prevAcc)} m > ${Math.round(d)} m)` };
    }
    const kmh = (v * 3.6).toFixed(1);
    switch (mv) {
      case "stopped":
        return v < th.walking ? { v: "confirmed" } : { v: "suspect", why: `stopped but moving at ${kmh} km/h` };
      case "walking":
        if (v >= th.vehicle) return { v: "contradicted", why: `walking but ${kmh} km/h \u2265 vehicle threshold` };
        return v >= th.walking ? { v: "confirmed" } : { v: "suspect", why: `low speed ${kmh} km/h, no steps` };
      case "vehicle":
        if (v >= th.vehicle) return { v: "confirmed" };
        return { v: "suspect", why: `vehicle but only ${kmh} km/h` };
      default:
        return { v: "unknown", why: "unknown label " + mv };
    }
  }
  function analyzePhases() {
    const host = $("phasesView");
    if (!host) return;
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
      if (last && last.cat === r.cat) last.rows.push(r);
      else phases.push({ cat: r.cat, rows: [r] });
    }
    for (const ph of phases) {
      ph.t0 = ph.rows[0].p.t;
      ph.t1 = ph.rows[ph.rows.length - 1].p.t;
    }
    lastPhases = phases;
    const evBackup = backups[$("backupSelect")?.value];
    const evTimes = (evBackup?.events || []).map((e) => Date.parse(e.t || e.timestamp || e.time || e.date || "") || 0).filter((t2) => t2 > 0);
    const catStats = {};
    const catPush = (cat, stA, stS, stI) => {
      const c = catStats[cat] = catStats[cat] || { acc: [], speed: [], si: [] };
      if (stA) c.acc.push(stA.median);
      if (stS) c.speed.push(stS.median);
      if (stI) c.si.push(stI.median);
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
      const ev = evTimes.filter((t2) => t2 >= t0 && t2 <= t1).length;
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
    const accByCat = accuracyByCategory(phases.map((ph) => ({ cat: ph.cat, accs: ph.rows.map((r) => r.acc) })));
    const catRows = ["vehicle", "walking", "stopped", "unknown"].filter((cat) => phases.some((ph) => ph.cat === cat)).map((cat) => {
      const s = catStats[cat] || { acc: [], speed: [], si: [] };
      const mA = statsOf(s.acc), mS = statsOf(s.speed), mI = statsOf(s.si);
      const meta = PHASE_CAT[cat];
      return `<tr class="${meta.cls}"><td>${meta.icon} ${meta.label}</td><td>${s.acc.length}</td><td>${mA ? mA.median.toFixed(1) + " m" : "\u2014"}</td><td>${accByCat[cat] ? accByCat[cat].pooled.toFixed(1) + " m (phases " + accByCat[cat].min.toFixed(1) + "\u2013" + accByCat[cat].max.toFixed(1) + " m)" : "\u2014"}</td><td>${mS ? (mS.median * 3.6).toFixed(1) + " km/h" : "\u2014"}</td><td>${mI ? mI.median.toFixed(0) + " s" : "\u2014"}</td></tr>`;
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
      <table class="cmp"><tr><th>Motion type</th><th>Phases</th><th>median accuracy (of phases)</th><th>median accuracy (all points; phase range)</th><th>median speed</th><th>median sampling interval (s)</th></tr>${catRows}</table>
      <p>${corr}</p>
    </div>
    <div class="timeline">${steps}</div>`;
    host.querySelectorAll(".phase-step").forEach((el, n) => {
      el.style.cursor = "pointer";
      el.title = "Click to isolate this phase on the map";
      el.onclick = () => togglePhase(n);
      makeActionable(el);
    });
    renderPhaseTimeline();
  }
  function renderPhaseTimeline() {
    const host = $("phaseTimeline");
    if (!host) return;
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
      makeActionable(el);
    });
    document.querySelectorAll(".phase-step").forEach((el, i) => el.classList.toggle("active", i === activePhase));
  }
  function togglePhase(n) {
    if (!map || activePhase === n) {
      clearPhase();
      return;
    }
    const ph = lastPhases[n];
    if (!ph) return;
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
    if (traceLayer && map.hasLayer(traceLayer)) map.removeLayer(traceLayer);
    if (rawLayerRef && map.hasLayer(rawLayerRef)) map.removeLayer(rawLayerRef);
    if (window._rejectedLayer && map.hasLayer(window._rejectedLayer)) map.removeLayer(window._rejectedLayer);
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
    if (activePhase >= 0 && lastPhases[activePhase]) showPhaseDetail(activePhase);
    else analyzePhases();
  }
  function showPhaseDetail(n) {
    const host = $("phasesView");
    if (!host) return;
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
    for (let k = 1; k < ph.rows.length; k++) dist += haversineM(ph.rows[k - 1].p.lat, ph.rows[k - 1].p.lon, ph.rows[k].p.lat, ph.rows[k].p.lon);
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
    if (rb) rb.onclick = () => clearPhase();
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
      if (/cycle error \(position queued\)/.test(ln)) offline++;
      if (/daemon: position published/.test(ln)) daemon++;
      if (/error|erreur/i.test(ln)) errors++;
    }
    const events = j.events || [];
    const evByType = {};
    for (const e of events) {
      const t2 = e.type || e.event || "unknown";
      evByType[t2] = (evByType[t2] || 0) + 1;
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
    if (!mapWrap || !rv || !cv) return;
    mapWrap.hidden = v !== "map";
    rv.hidden = v !== "analysis";
    if (pv) pv.hidden = v !== "phases";
    cv.hidden = v !== "compare";
    bMap && bMap.classList.toggle("on", v === "map");
    bAna && bAna.classList.toggle("on", v === "analysis");
    bPh && bPh.classList.toggle("on", v === "phases");
    if (v === "map" && map) setTimeout(() => map.invalidateSize(), 50);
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
    if (!j || !rv) return;
    const a = analyzeBackup(j);
    const avgFix = a.fix.count ? a.fix.sumMs / a.fix.count : 0;
    const avgAcc = a.fix.accCount ? a.fix.sumAcc / a.fix.accCount : 0;
    const avgReuse = a.reused.count ? a.reused.sumAge / a.reused.count : 0;
    const reusePct = a.fix.count + a.reused.count ? Math.round(100 * a.reused.count / (a.fix.count + a.reused.count)) : 0;
    const implications = [];
    if (avgFix > 5e3) implications.push(`Slow fixes (avg ${fmtMs(avgFix)}): the map updates late after each refresh.`);
    if (reusePct > 30) implications.push(`${reusePct}% of positions are reused last-known (avg age ${Math.round(avgReuse)} s): markers can lag behind the real position.`);
    if (avgAcc > 100) implications.push(`Low accuracy (avg \xB1${Math.round(avgAcc)} m): wide uncertainty circles, noisy trace.`);
    if (!a.gpsOn && a.netOn) implications.push("GPS off: network-only fixes \u2192 accuracy of several km at cold start.");
    if (!a.hasAccel) implications.push("No accelerometer: movement detection falls back to GPS speed only \u2192 coarser adaptive intervals.");
    if (a.offline > 0) implications.push(`${a.offline} offline cycle(s): positions were queued locally and sent later (possible gaps).`);
    if (a.daemon > 0) implications.push(`${a.daemon} daemon publish(es): recording worked with the app closed.`);
    if (a.errors > 0) implications.push(`${a.errors} error line(s) in the log.`);
    if (a.settings.recordingActive === false) implications.push("Recording was OFF at export time.");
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
    const trigFor = (t2, et, pts) => {
      if (t2 === "significant_motion" && et > 0) {
        const after = pts.filter((p) => p.t > et);
        if (after.length) return "motion cycle ran \u2014 GPS point recorded after the event";
        const before = pts.filter((p) => p.t <= et).pop();
        if (before) return `debounced \u2014 a cycle ran ${Math.round((et - before.t) / 1e3)} s before, no GPS point after`;
        return "no GPS point recorded (debounced or fix failed)";
      }
      if ((t2 === "alarm_wake" || t2 === "manual_refresh") && et > 0) {
        return pts.some((p) => p.t > et) ? "GPS refresh \u2014 point recorded after the event" : "no GPS point recorded after the event";
      }
      return EV_TRIGGERS[t2] || Object.entries(EV_TRIGGERS).find(([k]) => t2.includes(k))?.[1] || "\u2014";
    };
    const rawPts = (j.traceRaw || []).map((f) => ({ t: Date.parse(f.properties?.timestamp || "") || 0, ts: f.properties?.timestamp || "", acc: f.properties?.accuracy_m, mv: f.properties?.movement })).filter((p) => p.t > 0).sort((a2, b) => a2.t - b.t);
    const assocPts = (t2) => rawPts.filter((p) => p.t >= t2 - 6e4 && p.t <= t2 + 3e5);
    const fmtPt = (p) => `${new Date(p.t).toLocaleTimeString(void 0, { hour12: false })}` + (p.acc != null ? ` \xB1${Math.round(p.acc)}m` : "") + (p.mv ? ` ${PHASE_CAT[p.mv]?.icon || ""}` : "");
    const evRows = (j.events || []).slice().sort((x, y) => String(x.ts || x.timestamp || "").localeCompare(String(y.ts || y.timestamp || ""))).map((e) => {
      const t2 = e.type || e.event || "unknown";
      const icon = Object.entries(EV_ICON).find(([k]) => t2.includes(k))?.[1] || "\u2022";
      const et = Date.parse(e.ts || e.timestamp || "") || 0;
      const pts = et > 0 ? assocPts(et) : [];
      const ptsTxt = pts.length ? `${pts.length} pt(s): ` + pts.slice(0, 3).map(fmtPt).join(" \xB7 ") + (pts.length > 3 ? " \u2026" : "") : rawPts.length ? "\u2014" : "no trace in backup";
      return `<tr><td style="white-space:nowrap">${escHtml(fmtTs(e.ts || e.timestamp || ""))}</td><td>${icon} <b>${escHtml(t2)}</b></td><td>${escHtml(trigFor(t2, et, pts))}</td><td>${escHtml(e.detail || "")}</td><td>${escHtml(ptsTxt)}</td></tr>`;
    }).join("");
    rv.innerHTML = `
    <h2>\u{1F4CB} Backup analysis \u2014 ${escHtml(name)}</h2>
    <div class="card"><h3>Device &amp; app</h3><div class="kv">
      ${kv("App", `${a.app?.name || "HopMap"} ${a.app?.version || "?"} (build ${a.app?.versionCode ?? "?"})`)}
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
      ${kv("Events", `${a.eventCount} (${Object.entries(a.evByType).map(([t2, c]) => `${t2}\xD7${c}`).join(", ") || "none"})`)}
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
    <div class="card implications"><h3>\u2192 What this means for HopMap results</h3><ul>
      ${implications.length ? implications.map((s) => `<li>${escHtml(s)}</li>`).join("") : "<li>Nothing abnormal detected.</li>"}
    </ul></div>`;
    showView("analysis");
  }
  function refreshBackupSelectors() {
    const names = Object.keys(backups);
    for (const id of ["backupSelect", "refSelect"]) {
      const sel = $(id);
      if (!sel) continue;
      sel.innerHTML = names.map((n) => `<option>${escHtml(n)}</option>`).join("");
    }
    if (names.length >= 2 && $("refSelect")) $("refSelect").value = names[0];
    if (names.length && $("backupSelect")) $("backupSelect").value = names[names.length - 1];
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
    if (!backups[name]) return;
    if (appMode === "import") setDevTitle(backupTitle(name, backups[name]));
    if ($("backupSelect")) $("backupSelect").value = name;
    renderAnalysis(name);
    const j = backups[name];
    const filtered = j.traceFiltered || [], raw = j.traceRaw || [];
    if (filtered.length || raw.length) drawTraceSets({ filtered, raw });
    else clearTrace();
    const badge = $("roleBadge");
    if (badge) badge.textContent = `displaying: ${role || roleOf(name)} \u2014 ${name}`;
    setStatus(`Displaying ${role || roleOf(name)}: ${name}${filtered.length || raw.length ? ` (trace ${filtered.length}/${raw.length} pts)` : " (no trace in this export)"}`, "ok");
  }
  function renderCompare() {
    const refName = $("refSelect")?.value;
    const cmpName = $("backupSelect")?.value;
    const host = $("compareTable");
    if (!host || !refName || !cmpName || !backups[refName] || !backups[cmpName]) return;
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
    <p class="hint">Cells highlighted in yellow differ between the two phones \u2014 these are the likely causes of different HopMap behavior.</p>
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
    const s = $("davStatus");
    if (!s) return;
    s.textContent = msg;
    s.className = "status " + (cls || "");
  }
  $("refreshBtn").onclick = () => {
    forcePoll = true;
    refreshScan();
  };
  $("backupFile").onchange = (e) => {
    const f = e.target.files[0];
    if (f) importBackup(f);
  };
  $("advCompareBtn").onclick = () => {
    $("comparePickers").hidden = false;
    showView("compare");
    if (Object.keys(backups).length < 2) {
      const ct = $("compareTable");
      if (ct) ct.innerHTML = '<p class="hint">Choose the 2 backup JSON files above (reference = dev phone, compared = other phone).</p>';
    }
  };
  async function loadCompareFile(input) {
    const f = input.files && input.files[0];
    if (!f) return;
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
    if (sealedSets && appMode === "murena") drawTraceSets(sealedSets);
  };
  $("modeFiltered").onclick = () => setViewMode("filtered");
  $("modeRaw").onclick = () => setViewMode("raw");
  $("deviceSelect").onchange = (e) => {
    if (e.target.value) selectStore(e.target.value);
  };
  async function doDavConnect(creds, { persist = true } = {}) {
    const st = $("davStatus");
    const say = (msg) => {
      if (st) st.textContent = msg;
      const modalSt = $("pairModalStatus");
      if (modalSt) modalSt.textContent = msg;
    };
    say("Connecting\u2026");
    try {
      const server = (creds.server || "https://murena.io").trim();
      const login = (creds.login || "").trim();
      const password = creds.password || "";
      if (!login || !password) throw new Error("e-mail and app password required");
      const r = await apiFetch("/api/webdav/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ server, login, password })
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(friendlyDavError(r.status, j.error));
      davConnected = true;
      lastDavCreds = { server, login, password };
      $("davDisconnectBtn").hidden = false;
      say("Connected \u2714 \u2014 " + login);
      if (persist && window.electronWebdav) await window.electronWebdav.set(JSON.stringify(lastDavCreds)).catch(() => {
      });
      updateForgetBtn();
      await refreshScan();
      if (paired) showFolders();
      return true;
    } catch (e) {
      say("Connection failed: " + e.message);
      return false;
    }
  }
  function friendlyDavError(status, err) {
    if (status === 401) return "Murena refused the e-mail / app password (wrong, or the app password was revoked). Create a new app password in Murena \u2192 Settings \u2192 Security.";
    if (status === 502) return "Murena could not be reached (" + (err || "network error") + "). Check your connection and retry.";
    return err || "HTTP " + status;
  }
  function showFolders() {
    const f = $("foldersSection");
    if (f) f.hidden = false;
  }
  function hideFolders() {
    const f = $("foldersSection");
    if (f) f.hidden = true;
  }
  function updateDeviceButtons() {
    const b = $("forgetDeviceBtn");
    if (b) b.hidden = !(activeStore && pairingFor(activeStore));
  }
  function updatePairHint() {
    const h = $("pairHint");
    if (h) h.hidden = !!paired;
    updateEmptyState();
    updateDeviceButtons();
    renderDeviceList();
    const b = $("pairBtn");
    if (b) b.textContent = paired ? "\u{1F517} Pair another phone" : "\u{1F517} Pair this desktop with my phone";
  }
  function updateForgetBtn() {
    const b = $("forgetSecretBtn");
    if (b) b.hidden = !(window.electronSecret && (paired || lastDavCreds));
  }
  async function davDeleteFile(p) {
    const r = await apiFetch("/api/webdav/file?path=" + encodeURIComponent(p), { method: "DELETE" });
    if (!r.ok && r.status !== 404) throw new Error("DELETE " + p + " \u2192 HTTP " + r.status);
  }
  var PAIR_TTL_SEC = 540;
  var PAIR_POLL_MS = 3e3;
  var SEAL_WAIT_MS = 10 * 60 * 1e3;
  var pairing = null;
  function openPairModal() {
    lastFocus = document.activeElement;
    $("pairModal").hidden = false;
    $("pairModalClose").hidden = true;
    $("pairModalCancel").hidden = false;
    setModalBusy(false);
    if (davConnected) startPairSession();
    else renderConnectStep();
    focusModal();
  }
  async function closePairModal(cancelled) {
    stopPairing();
    $("pairModal").hidden = true;
    if (lastFocus && lastFocus.focus) lastFocus.focus();
    if (cancelled && !paired) {
      hideFolders();
      try {
        await apiFetch("/api/webdav/logout");
      } catch (e) {
      }
      davConnected = false;
      lastDavCreds = null;
      if (window.electronWebdav) window.electronWebdav.clear().catch(() => {
      });
      $("davDisconnectBtn").hidden = true;
      $("davStatus").textContent = "Disconnected.";
      updateForgetBtn();
    }
  }
  function renderConnectStep(prefill = {}) {
    $("pairModalBody").innerHTML = `
    <p class="pair-step-title">Step 1 of 4 \u2014 Connect to your Murena account</p>
    <p class="hint">Murena e-mail + <b>app password</b> (Murena \u2192 Settings \u2192 Security). Used only to
    reach your own workspace over TLS${window.electronWebdav ? "; kept in this computer\u2019s keychain" : "; kept in memory only"}.</p>
    <input type="text" id="davEmail" placeholder="Murena e-mail" autocomplete="username" aria-label="Murena e-mail">
    <input type="password" id="davPassword" placeholder="App password" autocomplete="off" aria-label="Murena app password">
    <details><summary class="hint">Advanced: another Nextcloud server</summary>
      <input type="text" id="davServer" placeholder="https://murena.io" autocomplete="off" aria-label="Server URL">
    </details>
    <p><button id="pairConnectBtn" class="primary">Connect</button></p>
    <span id="pairModalStatus" class="status" role="status"></span>`;
    $("davEmail").value = prefill.login || "";
    $("davServer").value = prefill.server && prefill.server !== "https://murena.io" ? prefill.server : "";
    if (prefill.error) $("pairModalStatus").textContent = prefill.error;
    const go = async () => {
      const creds = {
        login: $("davEmail").value.trim(),
        password: $("davPassword").value,
        server: $("davServer").value.trim()
      };
      $("pairConnectBtn").disabled = true;
      renderCheckStep();
      const ok = await doDavConnect(creds);
      if ($("pairModal").hidden) return;
      if (ok) startPairSession();
      else renderConnectStep({ login: creds.login, server: creds.server, error: $("davStatus").textContent });
    };
    $("pairConnectBtn").onclick = go;
    $("davPassword").addEventListener("keydown", (e) => {
      if (e.key === "Enter") go();
    });
    (prefill.login ? $("davPassword") : $("davEmail")).focus();
  }
  function setModalBusy(busy) {
    document.querySelectorAll("#pairModal .modal-actions button").forEach((b) => {
      if (b.id !== "pairModalCancel") b.disabled = busy;
    });
  }
  function renderCheckStep() {
    setModalBusy(true);
    $("pairModalBody").innerHTML = `<p class="pair-step-title">Step 2 of 4 \u2014 Checking the connection\u2026</p>
     <p><span class="spinner"></span><span class="pair-wait-text">Contacting Murena and reading your workspace\u2026</span></p>
     <span id="pairModalStatus" class="status" role="status"></span>`;
  }
  var pairStartSeq = 0;
  async function startPairSession() {
    stopPairing();
    const seq = ++pairStartSeq;
    const sess = await newSession({ ttlSec: PAIR_TTL_SEC });
    if (seq !== pairStartSeq) {
      wipeSession(sess);
      return;
    }
    pairing = { sess, respPath: responsePath(DAV_ROOT, sess), phase: "wait-resp", timer: null, busy: false, tried: /* @__PURE__ */ new Map() };
    renderQrStep(pairing);
    pairing.timer = setInterval(pollPairing, PAIR_POLL_MS);
  }
  function stopPairing() {
    const pr = pairing;
    if (!pr) return;
    pairing = null;
    clearInterval(pr.timer);
    wipeSession(pr.sess);
    pr.passphrase = null;
    if (davConnected) davDeleteFile(pr.respPath).catch(() => {
    });
  }
  function renderQrStep(pr) {
    setModalBusy(false);
    $("pairModalBody").innerHTML = `
    <p class="pair-step-title">Step 3 of 4 \u2014 Scan this QR code with your phone</p>
    <p class="hint">On your phone: <b>HopMap \u2192 Settings \u2192 \u201CPair a desktop app\u2026\u201D \u2192 Scan</b>.
    Use the scanner inside HopMap (not the camera app). The phone must be signed in to the same
    Murena account.</p>
    <div id="pairQr" class="pair-qr" role="img" aria-label="Pairing QR code"></div>
    <p class="hint center" id="pairExpiry"></p>
    <p><span class="spinner"></span><span class="pair-wait-text">Waiting for your phone\u2026</span></p>
    <span id="pairModalStatus" class="status" role="status"></span>`;
    if (typeof qrcode === "function") {
      const qr = qrcode(0, "M");
      qr.addData(pr.sess.qr);
      qr.make();
      $("pairQr").innerHTML = qr.createImgTag(4, 8);
    }
    updateQrCountdown(pr);
  }
  function updateQrCountdown(pr) {
    const el = $("pairExpiry");
    if (!el || pr.phase !== "wait-resp") return;
    const left = Math.max(0, pr.sess.exp - Math.floor(Date.now() / 1e3));
    el.textContent = t("pair.countdown", { time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` });
  }
  function renderSasStep(pr) {
    $("pairModalBody").innerHTML = `
    <p class="pair-step-title">Step 4 of 4 \u2014 Compare the codes</p>
    <p>Check that your phone shows the same code:</p>
    <p class="pair-code" id="pairSas">${escHtml(pr.sas)}</p>
    <p class="hint">Same code \u2192 tap <b>Matches</b> on the phone.<br>
    Different code \u2192 tap <b>Doesn\u2019t match</b> on the phone, then <b>Codes differ</b> here: another
    phone may have scanned your QR code. Nothing is shared until you confirm on the phone.</p>
    <p class="center"><button id="pairSasMismatch" class="mini">\u2716 Codes differ</button></p>
    <p><span class="spinner"></span><span class="pair-wait-text">Waiting for your phone to publish the trace for this desktop\u2026</span></p>
    <span id="pairModalStatus" class="status" role="status"></span>`;
    $("pairSasMismatch").onclick = () => renderFailedStep(
      "Pairing stopped: the codes did not match. Nothing was shared with this desktop. Start again and make sure your own phone scans the QR code."
    );
  }
  function renderDoneStep() {
    setModalBusy(false);
    $("pairModalCancel").hidden = true;
    $("pairModalClose").hidden = false;
    $("pairModalClose").disabled = false;
    showFolders();
    const keep = window.electronSecret ? "The key is kept in this computer\u2019s keychain, so the trace opens again after a restart." : "Web version: the key is kept in memory only. Reloading the page means pairing again (the desktop app keeps it in the OS keychain).";
    $("pairModalBody").innerHTML = `<p class="pair-step-title">\u2714 Paired</p>
     <p class="pair-wait-text">Your phone sealed its trace for this desktop. The phone refreshes this copy
     regularly (HopMap \u2192 Settings \u2192 viewer re-seal interval). ${keep}</p>`;
    $("pairModalClose").focus();
  }
  function renderFailedStep(msg) {
    stopPairing();
    if (!paired) hideFolders();
    setModalBusy(false);
    $("pairModalCancel").hidden = true;
    $("pairModalClose").hidden = false;
    $("pairModalClose").disabled = false;
    $("pairModalBody").innerHTML = `<p class="pair-step-title">\u2716 Pairing failed</p>
     <p class="pair-wait-text">${escHtml(msg)}</p>
     <p><button id="pairRetryBtn">Try again</button></p>`;
    $("pairRetryBtn").onclick = () => {
      $("pairModalCancel").hidden = false;
      $("pairModalClose").hidden = true;
      if (davConnected) startPairSession();
      else renderConnectStep(lastDavCreds || {});
    };
    $("pairRetryBtn").focus();
  }
  async function pollPairing() {
    const pr = pairing;
    if (!pr || pr.busy) return;
    pr.busy = true;
    try {
      if (pr.phase === "wait-resp") await pollResponse(pr);
      else await pollSealed(pr);
    } catch (e) {
      if (pairing === pr) renderFailedStep(e.message);
    } finally {
      pr.busy = false;
    }
  }
  function noteServerClock(pr, r) {
    const t2 = Date.parse(r.headers.get("X-Dav-Date") || "");
    if (!isNaN(t2)) pr.skewMs = Date.now() - t2;
  }
  function clockSkewHint(skewMs) {
    if (typeof skewMs !== "number" || Math.abs(skewMs) < 6e4) return "";
    const min = Math.round(Math.abs(skewMs) / 6e4);
    return t(skewMs > 0 ? "pair.err.clockAhead" : "pair.err.clockBehind", { minutes: min });
  }
  async function pollResponse(pr) {
    updateQrCountdown(pr);
    if (Date.now() / 1e3 > pr.sess.exp) {
      try {
        noteServerClock(pr, await apiFetch("/api/webdav/file?path=" + encodeURIComponent(pr.respPath)));
      } catch (e) {
      }
      const skew = clockSkewHint(pr.skewMs);
      throw new Error((skew ? skew + " " : "") + t("pair.err.expired"));
    }
    let r;
    try {
      r = await apiFetch("/api/webdav/file?path=" + encodeURIComponent(pr.respPath));
    } catch (e) {
      return;
    }
    noteServerClock(pr, r);
    if (pairing !== pr || !r.ok) return;
    const text = await r.text();
    let resp;
    try {
      resp = JSON.parse(text);
    } catch (e) {
      throw new Error(t("pair.err.unreadable"));
    }
    const opened = await openResponse(pr.sess, resp);
    if (pairing !== pr) {
      opened.p.fill(0);
      return;
    }
    opened.p.fill(0);
    wipeSession(pr.sess);
    pr.passphrase = opened.passphrase;
    pr.sas = opened.sas;
    pr.phase = "wait-seal";
    pr.sealDeadline = Date.now() + SEAL_WAIT_MS;
    davDeleteFile(pr.respPath).catch(() => {
    });
    renderSasStep(pr);
  }
  async function pollSealed(pr) {
    if (Date.now() > pr.sealDeadline) {
      throw new Error(t("pair.err.sealTimeout", { minutes: SEAL_WAIT_MS / 6e4 }));
    }
    let tree;
    try {
      const r = await apiFetch("/api/webdav/scan?path=" + encodeURIComponent(DAV_ROOT + "/solo"));
      if (!r.ok) return;
      tree = (await r.json()).tree;
    } catch (e) {
      return;
    }
    for (const f of collectSealed(tree)) {
      if (pairing !== pr) return;
      if (pr.tried.get(f.path) === f.mtime) continue;
      pr.tried.set(f.path, f.mtime);
      try {
        await openSealed(f, pr.passphrase);
      } catch (e) {
        if (/HTTP/.test(e.message)) pr.tried.delete(f.path);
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
    if (prev) paired.style = prev.style;
    pairings = pairings.filter((x) => dirOf(x.sealedPath) !== dirOf(file.path)).concat(paired);
    assignStyles(pairings);
    clearInterval(pr.timer);
    pairing = null;
    pr.passphrase = null;
    await savePairings();
    updateForgetBtn();
    sealedSets = null;
    activeStore = dirOf(file.path);
    if (appMode === "murena") await refreshScan();
    renderDoneStep();
  }
  function parseSavedPairing(value) {
    const ok = (x) => x && typeof x.passphrase === "string" && typeof x.sealedPath === "string";
    try {
      const j = JSON.parse(value);
      if (j && j.v === 3 && Array.isArray(j.pairings)) return j.pairings.filter(ok).map((x) => ({ passphrase: x.passphrase, sealedPath: x.sealedPath, style: Number.isInteger(x.style) ? x.style : void 0 }));
      if (j && j.v === 2 && ok(j)) return [{ passphrase: j.passphrase, sealedPath: j.sealedPath }];
    } catch (e) {
    }
    return [];
  }
  var lastFocus = null;
  function focusModal() {
    const f = $("pairModal").querySelector("input, button:not([hidden]):not([disabled])");
    if (f) f.focus();
  }
  function dismissPairModal() {
    if ($("pairModal").hidden) return;
    closePairModal($("pairModalClose").hidden);
  }
  document.addEventListener("keydown", (e) => {
    if ($("pairModal").hidden) return;
    if (e.key === "Escape") {
      dismissPairModal();
      return;
    }
    if (e.key !== "Tab") return;
    const items = [...$("pairModal").querySelectorAll("button, input, summary, select")].filter((x) => !x.disabled && x.offsetParent !== null);
    if (!items.length) return;
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });
  $("pairModal").addEventListener("click", (e) => {
    if (e.target === e.currentTarget) dismissPairModal();
  });
  $("pairBtn").onclick = openPairModal;
  $("emptyPairBtn").onclick = openPairModal;
  $("emptyImportBtn").onclick = () => $("tabImport").click();
  $("pairModalCancel").onclick = () => closePairModal(true);
  $("pairModalClose").onclick = () => closePairModal(false);
  $("davDisconnectBtn").onclick = async () => {
    stopPairing();
    await apiFetch("/api/webdav/logout").catch(() => {
    });
    davConnected = false;
    lastDavCreds = null;
    if (window.electronWebdav) await window.electronWebdav.clear().catch(() => {
    });
    $("davDisconnectBtn").hidden = true;
    setDevTitle("\u{1F438} murena live");
    $("davStatus").textContent = "Disconnected.";
    updateForgetBtn();
    hideFolders();
    await refreshScan();
  };
  $("rejectedToggle").onclick = () => setRejectedVisible(!rejectedOn);
  $("showAllPtsToggle").onclick = () => {
    showAllPts = !showAllPts;
    $("showAllPtsToggle").classList.toggle("on", showAllPts);
    $("showAllPtsToggle").setAttribute("aria-pressed", String(showAllPts));
    redrawInPlace();
  };
  $("motionColorToggle").onclick = () => {
    colorByMotion = !colorByMotion;
    $("motionColorToggle").classList.toggle("on", colorByMotion);
    $("motionColorToggle").setAttribute("aria-pressed", String(colorByMotion));
    $("motionLegend").hidden = !colorByMotion;
    redrawInPlace();
  };
  function redrawInPlace() {
    const c = map.getCenter(), z = map.getZoom();
    const keepFollow = followPosition;
    followPosition = false;
    if (lastSets) drawTraceSets(lastSets);
    else if (filteredPtsArr.length && appMode === "import") drawFeatures(filteredPtsArr.map((q) => q.f));
    followPosition = keepFollow;
    map.setView(c, z, { animate: false });
  }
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
    if (window.electronStore) renderImportHistory();
    if (window.electronSecret) {
      try {
        const r = await window.electronSecret.get();
        if (r && r.available && r.value) {
          pairings = parseSavedPairing(r.value);
          assignStyles(pairings);
          paired = pairings[pairings.length - 1] || null;
        }
      } catch (e) {
      }
    }
    let connected = false;
    if (window.electronWebdav) {
      try {
        const r = await window.electronWebdav.get();
        if (r && r.available && r.value) {
          const c = JSON.parse(r.value);
          if (c && c.login && c.password) connected = await doDavConnect(c, { persist: false });
        }
      } catch (e) {
      }
    }
    updatePairHint();
    updateForgetBtn();
    if (!connected) await refreshScan();
  }
  async function forgetPhone(dir, doneMessage) {
    pairings = pairings.filter((x) => dirOf(x.sealedPath) !== dir);
    removeOverlay(dir);
    hiddenDevices.delete(dir);
    deviceInfo.delete(dir);
    if (paired && dirOf(paired.sealedPath) === dir) paired = pairings[pairings.length - 1] || null;
    for (const k of Object.keys(sealedCache)) if (dirOf(k) === dir) delete sealedCache[k];
    if (window.electronSecret) {
      if (pairings.length) await savePairings();
      else await window.electronSecret.clear().catch(() => {
      });
    }
    clearTrace();
    sealedSets = null;
    sealedMeta = null;
    activeStore = paired ? dirOf(paired.sealedPath) : null;
    updatePairHint();
    updateForgetBtn();
    await refreshScan();
    setStatus(doneMessage, "ok");
  }
  $("forgetDeviceBtn").onclick = () => {
    if (activeStore) return forgetPhone(activeStore, "Key of this phone removed from this computer.");
  };
  $("forgetSecretBtn").onclick = async () => {
    stopPairing();
    if (window.electronSecret) await window.electronSecret.clear().catch(() => {
    });
    if (window.electronWebdav) await window.electronWebdav.clear().catch(() => {
    });
    await apiFetch("/api/webdav/logout").catch(() => {
    });
    paired = null;
    pairings = [];
    clearOverlays();
    hiddenDevices.clear();
    deviceInfo.clear();
    davConnected = false;
    lastDavCreds = null;
    sealedSets = null;
    sealedMeta = null;
    activeStore = null;
    for (const k of Object.keys(sealedCache)) delete sealedCache[k];
    if (appMode === "murena") clearTrace();
    $("davDisconnectBtn").hidden = true;
    updateForgetBtn();
    await refreshScan();
    setStatus("Saved account forgotten: the pairing key and the Murena login were removed from this computer.", "ok");
  };
  var deviceIdOf = (dir) => dir.split("/").pop();
  var watch = { dir: null, lease: newLease(), lastTryAt: 0, notice: "" };
  var statusCache = /* @__PURE__ */ new Map();
  var forcePoll = false;
  var statusBusy = false;
  var watchMarker = null;
  var lastNewsMs = 0;
  var currentFrog = null;
  function applyCurrentDim(notCurrent) {
    const m = currentFrog;
    if (!m) return;
    const el = m.getElement && m.getElement();
    if (el) el.classList.toggle("not-current", !!notCurrent);
    const pop = m.getPopup && m.getPopup();
    if (pop) {
      if (m._origPopup === void 0) m._origPopup = pop.getContent();
      pop.setContent(notCurrent && typeof m._origPopup === "string" ? m._origPopup.replace("Current position", escHtml(t("status_not_current"))) : m._origPopup);
    }
  }
  function newsTimeOf(entry, file) {
    const env = entry.env;
    const base = Date.parse(env && env.exportedAt) || Date.parse(file.mtime) || 0;
    const deltas = entry.deltas.map((d) => Date.parse(d.exportedAt || "")).filter(Number.isFinite);
    return Math.max(base, ...deltas);
  }
  var watchPath = (dir) => dir + "/" + WATCH_FILE;
  async function watchWrite() {
    const dir = watch.dir, pr = pairingFor(dir);
    if (!pr) throw new Error("not paired");
    watch.lastTryAt = Date.now();
    const req = buildRequest(Date.now(), watch.lease.lastIssuedAt);
    const bytes = await sealWatchFile(KIND_REQUEST, req, pr.passphrase, deviceIdOf(dir));
    const r = await apiFetch("/api/webdav/file?path=" + encodeURIComponent(watchPath(dir)), { method: "PUT", body: bytes });
    if (!r.ok) throw new Error("HTTP " + r.status);
    watch.lease = leaseWritten(watch.lease, Date.now(), req);
  }
  async function watchDelete(dir, keepalive = false) {
    try {
      await apiFetch("/api/webdav/file?path=" + encodeURIComponent(watchPath(dir)), { method: "DELETE", keepalive });
    } catch (e) {
    }
  }
  async function watchStopNow(reason) {
    const r = leaseStop(watch.lease, reason);
    watch.lease = r.st;
    if (r.action === "delete") await watchDelete(watch.dir);
  }
  async function pollStatus(dir) {
    const pr = pairingFor(dir);
    const c = statusCache.get(dir) || { etag: null, status: null, lastPollAt: 0 };
    c.lastPollAt = Date.now();
    statusCache.set(dir, c);
    if (!pr) return;
    try {
      const r = await apiFetch("/api/webdav/file?path=" + encodeURIComponent(dir + "/" + STATUS_FILE), { cache: "no-store", headers: c.etag ? { "If-None-Match": c.etag } : {} });
      if (r.status === 304) return;
      if (r.status === 404) {
        c.status = null;
        c.etag = null;
        return;
      }
      if (!r.ok) return;
      const obj = await openWatchFile(new Uint8Array(await r.arrayBuffer()), KIND_STATUS, pr.passphrase, deviceIdOf(dir));
      c.etag = r.headers.get("ETag") || null;
      if (obj) c.status = pickStatus(c.status, obj);
    } catch (e) {
    }
  }
  var statusOf = (dir) => (statusCache.get(dir) || {}).status || null;
  function removeWatchMarker() {
    if (watchMarker) {
      map.removeLayer(watchMarker);
      watchMarker = null;
    }
  }
  function updateWatchMarker(dir, status) {
    const fix = dir === activeStore ? watchFix(status) : null;
    const lastPt = sealedSets && sealedSets.filtered.length ? Math.max(...sealedSets.filtered.map((f) => Date.parse(f.properties && f.properties.timestamp)).filter(Number.isFinite)) : 0;
    if (!fix || fix.t <= lastPt || appMode !== "murena" || mainHidden()) {
      removeWatchMarker();
      return;
    }
    if (watchMarker && watchMarker._fixT === fix.t) return;
    removeWatchMarker();
    const st = deviceStyle(dir);
    const acc = fix.accM ? `, \xB1${Math.round(fix.accM)} m` : "";
    const g = L.layerGroup();
    const m = L.marker([fix.lat, fix.lon], { icon: frogIcon(st), keyboard: false }).addTo(g);
    m.bindPopup(`<b>${escHtml(t("watch_fix_title"))}</b><br>${escHtml(t("watch_fix_popup", { at: fmtClock(fix.t), acc }))}`);
    if (fix.accM) L.circle([fix.lat, fix.lon], { radius: fix.accM, color: st.arc, opacity: 0.35, fillOpacity: 0.06 }).addTo(g);
    g.addTo(map);
    g._fixT = fix.t;
    watchMarker = g;
    if (followPosition) map.panTo([fix.lat, fix.lon]);
  }
  function watchLineText(view) {
    const now = Date.now();
    switch (view.name) {
      case "sent":
        return t("watch_sent", { at: fmtClock(view.sentAt, now), every: fmtSpan(5 * 6e4) }) + " " + t("watch_slow");
      case "answered":
        return t("watch_answered", { at: fmtClock(view.answeredAt || view.sentAt, now) }) + " " + t("watch_until", { until: fmtClock(view.until, now) });
      case "no_answer":
        return t("watch_no_answer", { minutes: Math.round(LEASE_MS / 6e4) });
      case "refused":
        return t("watch_refused");
      case "rate_limited":
        return t("watch_rate_limited");
      case "expired":
        return t("watch_expired");
      case "stopped":
        return t("watch_stopped");
      default:
        return "";
    }
  }
  function renderStatusBox() {
    const box = $("phoneStatus");
    const dir = activeStore;
    const show = appMode === "murena" && davConnected && !!dir && !!pairingFor(dir);
    box.hidden = !show;
    if (!show) {
      removeWatchMarker();
      return;
    }
    const status = statusOf(dir);
    const ev = evaluateStatus(status, { nowMs: Date.now(), lastNewsMs });
    const params = ev ? { ...ev.params } : {};
    if (params.laststate) params.laststate = t(params.laststate);
    $("statusSentence").textContent = ev ? t(ev.key, params) : "";
    box.className = "phone-status" + (ev && ev.tone === "warn" ? " warn" : ev && ev.tone === "overdue" ? " overdue" : "");
    applyCurrentDim(!!(ev && ev.notCurrent));
    const mine = watch.dir === dir;
    const answer = mine ? answerFor(watch.lease, status) : null;
    const view = mine ? leaseView(watch.lease, Date.now(), answer) : { name: "idle" };
    $("watchLine").textContent = watch.notice || watchLineText(view);
    const btn = $("watchBtn");
    const on = mine && watch.lease.active;
    btn.textContent = "\u{1F4CD} " + t(on ? "watch_button_stop" : "watch_button");
    btn.setAttribute("aria-pressed", String(on));
    btn.title = t("watch_button_hint");
    updateWatchMarker(dir, ev && ev.notCurrent ? null : status);
  }
  async function statusTick() {
    if (statusBusy) return;
    statusBusy = true;
    try {
      const dir = activeStore;
      const usable = appMode === "murena" && davConnected && !!dir && !!pairingFor(dir);
      if (watch.lease.active && (!usable || watch.dir !== dir)) await watchStopNow("stopped");
      if (usable) {
        const c = statusCache.get(dir) || { lastPollAt: 0 };
        const every = watch.lease.active ? POLL_WATCHING_MS : POLL_IDLE_MS;
        const now = Date.now();
        if (forcePoll && now - c.lastPollAt >= 4e3 || now - c.lastPollAt >= every) {
          forcePoll = false;
          await pollStatus(dir);
        }
        if (watch.lease.active) {
          const r = leaseTick(watch.lease, Date.now(), answerFor(watch.lease, statusOf(dir)));
          watch.lease = r.st;
          if (r.action === "delete") await watchDelete(watch.dir);
          else if (r.action === "write" && Date.now() - watch.lastTryAt >= MIN_WRITE_GAP_MS) {
            try {
              await watchWrite();
              watch.notice = "";
            } catch (e) {
              watch.notice = t("watch_write_failed");
            }
          }
        }
      }
      renderStatusBox();
    } finally {
      statusBusy = false;
    }
  }
  $("watchBtn").onclick = async () => {
    const dir = activeStore;
    if (watch.lease.active && watch.dir === dir) {
      watch.notice = "";
      await watchStopNow("stopped");
      renderStatusBox();
      return;
    }
    if (!dir || !pairingFor(dir)) return;
    const r = leaseStart(watch.lease, Date.now());
    if (r.tooSoon) {
      watch.notice = t("watch_too_soon");
      renderStatusBox();
      return;
    }
    watch.notice = "";
    watch.dir = dir;
    watch.lease = r.st;
    try {
      await watchWrite();
    } catch (e) {
      watch.lease = { ...newLease(), lastIssuedAt: watch.lease.lastIssuedAt, lastWriteAt: watch.lease.lastWriteAt };
      watch.notice = t("watch_write_failed");
    }
    const c = statusCache.get(dir);
    if (c) c.lastPollAt = Date.now();
    renderStatusBox();
  };
  setInterval(statusTick, 5e3);
  window.addEventListener("pagehide", () => {
    if (watch.lease.active && watch.dir) {
      watchDelete(watch.dir, true);
    }
  });
  boot();
})();
