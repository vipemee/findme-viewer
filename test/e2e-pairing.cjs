/**
 * End-to-end test of pairing v2 + relaunch, in the real Electron app, against an in-memory fake
 * WebDAV server (plain http on 127.0.0.1). The test plays the phone:
 *   1. connect in the pairing modal, wait for the QR code;
 *   2. answer HopMap/pairing/<id>.resp.json exactly like Pairing.kt does;
 *   3. check the SAS shown by the viewer, then publish keystore.sealed.viewer ("Matches");
 *   4. check the trace is displayed, the pairing is kept after a reload (W0-3) and a re-seal is picked up.
 * A stale keystore.sealed.viewer of another device is present: the viewer must skip it.
 *
 * The page's RNG and clock are pinned while the QR is generated, so the test can rebuild the
 * session (it cannot read the QR image). Nothing in the app exposes the QR secret.
 *
 *   npx electron test/e2e-pairing.cjs
 */
'use strict';

const { app, BrowserWindow } = require('electron');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const AUDIT = require('./contrast-audit.cjs');

// CI on Linux (see .github/workflows/ci.yml): no SUID sandbox, and a real keyring backend for safeStorage.
if (process.platform === 'linux' && process.env.CI) {
  app.commandLine.appendSwitch('no-sandbox');
  app.commandLine.appendSwitch('password-store', 'gnome-libsecret');
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hopmap-e2e-'));
app.setPath('userData', tmp); // own keychain files + own single-instance lock

const LOGIN = 'alice@example.org';
const APP_PASSWORD = 'app-pass-123';
const BASE = '/remote.php/webdav/';

/* ---------- fake WebDAV ---------- */

const davStats = { statusGets: 0, status304: 0 };
const files = new Map(); // 'HopMap/solo/x/pos.bin' -> { body, mtime }
const dirs = new Set(['']);
function addDirs(rel) {
  const segs = rel.split('/');
  for (let i = 1; i <= segs.length; i++) dirs.add(segs.slice(0, i).join('/'));
}
function putFile(rel, body) {
  addDirs(rel.split('/').slice(0, -1).join('/'));
  // Distinct, increasing mtimes even within the same second (WebDAV has 1 s resolution).
  const last = Math.max(0, ...[...files.values()].map((f) => f.mtime.getTime()));
  files.set(rel, { body: Buffer.from(body), mtime: new Date(Math.max(Date.now(), last + 1000)) });
}

function propEntry(rel, isDir) {
  const href = BASE + rel.split('/').filter(Boolean).map(encodeURIComponent).join('/') + (isDir ? '/' : '');
  const f = files.get(rel);
  return `<d:response><d:href>${href}</d:href><d:propstat><d:prop>` +
    (isDir ? '<d:resourcetype><d:collection/></d:resourcetype>' : `<d:resourcetype/><d:getcontentlength>${f.body.length}</d:getcontentlength><d:getlastmodified>${f.mtime.toUTCString()}</d:getlastmodified>`) +
    '</d:prop></d:propstat></d:response>';
}

function davServer() {
  return http.createServer((req, res) => {
    const auth = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString();
    if (auth !== LOGIN + ':' + APP_PASSWORD) { res.writeHead(401); res.end(); return; }
    const u = new URL(req.url, 'http://x');
    if (!u.pathname.startsWith(BASE.slice(0, -1))) { res.writeHead(404); res.end(); return; }
    const rel = decodeURIComponent(u.pathname.slice(BASE.length)).replace(/\/+$/, '');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const m = req.method;
      if (m === 'PROPFIND') {
        if (dirs.has(rel)) {
          const kids = new Set();
          for (const d of dirs) if (d && d !== rel && d.startsWith(rel ? rel + '/' : '') && !d.slice(rel ? rel.length + 1 : 0).includes('/')) kids.add(propEntry(d, true));
          for (const f of files.keys()) if (f.startsWith(rel ? rel + '/' : '') && !f.slice(rel ? rel.length + 1 : 0).includes('/')) kids.add(propEntry(f, false));
          const self = propEntry(rel, true);
          res.writeHead(207, { 'Content-Type': 'application/xml' });
          res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${self}${req.headers.depth === '0' ? '' : [...kids].join('')}</d:multistatus>`);
        } else if (files.has(rel)) {
          res.writeHead(207); res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${propEntry(rel, false)}</d:multistatus>`);
        } else { res.writeHead(404); res.end(); }
      } else if (m === 'GET') {
        const f = files.get(rel);
        if (!f) { res.writeHead(404); res.end(); return; }
        const etag = '"' + require('crypto').createHash('md5').update(f.body).digest('hex') + '"';
        if (rel.endsWith('/status.sealed')) davStats.statusGets++;
        if (req.headers['if-none-match'] === etag) { if (rel.endsWith('/status.sealed')) davStats.status304++; res.writeHead(304, { ETag: etag }); res.end(); return; }
        res.writeHead(200, { ETag: etag }); res.end(f.body);
      } else if (m === 'PUT') {
        if (!dirs.has(rel.split('/').slice(0, -1).join('/'))) { res.writeHead(409); res.end(); return; }
        putFile(rel, Buffer.concat(chunks)); res.writeHead(201); res.end();
      } else if (m === 'DELETE') {
        res.writeHead(files.delete(rel) ? 204 : 404); res.end();
      } else if (m === 'MKCOL') {
        if (dirs.has(rel)) { res.writeHead(405); res.end(); return; }
        addDirs(rel); res.writeHead(201); res.end();
      } else { res.writeHead(405); res.end(); }
    });
  });
}

/* ---------- phone side ---------- */

const nodeCrypto = require('crypto');
function watchKey(kind, dev, pass) {
  return Buffer.from(nodeCrypto.hkdfSync('sha256', Buffer.from(pass, 'utf8'), Buffer.from('HopMap-watch-v1', 'utf8'),
    Buffer.from((kind === 1 ? 'watch.req|' : 'status.sealed|') + dev, 'utf8'), 32));
}
const watchAad = (kind, dev) => Buffer.concat([Buffer.from('HMW1', 'ascii'), Buffer.from([kind]), Buffer.from(dev, 'ascii')]);
function phoneSealWatch(kind, obj, dev, pass) {
  const n = nodeCrypto.randomBytes(12);
  const c = nodeCrypto.createCipheriv('aes-256-gcm', watchKey(kind, dev, pass), n); c.setAAD(watchAad(kind, dev));
  const ct = Buffer.concat([c.update(Buffer.from(JSON.stringify(obj), 'utf8')), c.final(), c.getAuthTag()]);
  return Buffer.concat([Buffer.from('HMW1', 'ascii'), Buffer.from([kind]), n, ct]);
}
function phoneOpenWatch(b, kind, dev, pass) {
  if (b.subarray(0, 4).toString('ascii') !== 'HMW1' || b[4] !== kind) throw new Error('bad magic/kind');
  const d = nodeCrypto.createDecipheriv('aes-256-gcm', watchKey(kind, dev, pass), b.subarray(5, 17)); d.setAAD(watchAad(kind, dev));
  d.setAuthTag(b.subarray(b.length - 16));
  return JSON.parse(Buffer.concat([d.update(b.subarray(17, b.length - 16)), d.final()]).toString('utf8'));
}


async function seal(text, passphrase) { // SealedKey.seal: FNDMKEY1 || salt || iv || AES-GCM(PBKDF2 600k)
  const subtle = globalThis.crypto.subtle;
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const km = await subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  const key = await subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' }, km, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text)));
  return Buffer.concat([Buffer.from('FNDMKEY1'), salt, iv, ct]);
}

function trace(n) {
  const pt = (i) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [2.35 + i / 1000, 48.85] }, properties: { timestamp: new Date(Date.UTC(2026, 11, 7, 10, i)).toISOString(), accuracy_m: 8, movement: i < 2 ? 'walking' : 'vehicle' } });
  const filtered = Array.from({ length: n }, (_, i) => pt(i));
  return JSON.stringify({ v: 2, kind: 'hopmap-trace', exportedAt: new Date().toISOString(), filtered, raw: [...filtered, pt(n)] });
}

/* ---------- helpers ---------- */

/** E2E_SHOT_DIR=<folder>: also saves a PNG of the pairing modal at the main steps (README screenshots). */
async function modalShot(name) {
  const dir = process.env.E2E_SHOT_DIR;
  if (!dir) return;
  await new Promise((r) => setTimeout(r, 400));
  const r = await win.webContents.executeJavaScript(`(() => { const b = document.querySelector('.modal-card').getBoundingClientRect(); return { x: Math.floor(b.x) - 12, y: Math.floor(b.y) - 12, width: Math.ceil(b.width) + 24, height: Math.ceil(b.height) + 24 }; })()`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name + '.png'), (await win.webContents.capturePage(r)).toPNG());
}

let win;
const js = (code) => win.webContents.executeJavaScript(code, true);
async function waitFor(code, what, ms = 60000) {
  const t0 = Date.now();
  for (;;) {
    const v = await js(code).catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > ms) {
      const st = await js(`(document.getElementById('davStatus')||{}).textContent + ' | ' + (document.getElementById('pairModalBody')||{}).textContent`).catch(() => '');
      throw new Error('timeout waiting for ' + what + ' — page: ' + st.replace(/\s+/g, ' ').slice(0, 400));
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}
const ok = (msg) => console.log(msg + ': OK');

/* The test plays the phone. beginPairing: open the modal, connect, wait for the QR, and rebuild the
 * session from the pinned RNG/clock. phoneResponse: write HopMap/pairing/<id>.resp.json like Pairing.kt. */
let Pair, x25519, x25519Public, davUrl;

async function beginPairing() {
  // Pin RNG + clock BEFORE the modal opens: when already connected it goes straight to the QR.
  await js(`(() => {
    window.__rng = []; window.__realRng = crypto.getRandomValues.bind(crypto); window.__realNow = Date.now;
    const T = Date.now(); window.__T = T; Date.now = () => T;
    crypto.getRandomValues = (a) => { window.__realRng(a); window.__rng.push(Array.from(a)); return a; };
    document.getElementById('pairBtn').click();
  })()`);
  await waitFor(`!!document.getElementById('davEmail') || !!document.querySelector('#pairQr img')`, 'connect step or QR');
  await js(`(() => {
    const e = document.getElementById('davEmail');
    if (!e) return;
    e.value = ${JSON.stringify(LOGIN)};
    document.getElementById('davPassword').value = ${JSON.stringify(APP_PASSWORD)};
    document.getElementById('davServer').value = ${JSON.stringify(davUrl)};
    document.getElementById('pairConnectBtn').click();
  })()`);
  await waitFor(`!!document.querySelector('#pairQr img')`, 'QR code');
  const [rng, T] = await js(`(() => { const r = window.__rng; crypto.getRandomValues = window.__realRng; Date.now = window.__realNow; return [r, window.__T]; })()`);
  const [vkPriv, id, s] = rng.slice(-3).map((a) => Uint8Array.from(a));
  return Pair.newSession({ vkPriv, id, s, exp: Math.floor(T / 1000) + 540 });
}

async function phoneResponse(sess, { tamper = false } = {}) {
  const subtle = globalThis.crypto.subtle;
  const phonePriv = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const P = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const pk = await x25519Public(phonePriv);
  const th = await Pair.transcriptHash(sess, pk);
  const { kEnc, kSas } = await Pair.deriveKeys(await x25519(phonePriv, sess.vk), sess.s, th);
  const aes = await subtle.importKey('raw', kEnc, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: th }, aes, P));
  if (tamper) ct[0] ^= 0xff;
  const sas = await Pair.sasOf(kSas);
  const respRel = `HopMap/pairing/${sess.idHex}.resp.json`;
  addDirs('HopMap/pairing');
  putFile(respRel, JSON.stringify({ v: 2, pk: Pair.b64(pk), nonce: Pair.b64(nonce), ct: Pair.b64(ct), createdAt: Date.now() }));
  return { sas, P, respRel };
}

async function run() {
  Pair = await import(pathToFileURL(path.join(__dirname, '../src/pairing.mjs')).href);
  ({ x25519, x25519Public } = Pair);
  const subtle = globalThis.crypto.subtle;

  const dav = davServer();
  await new Promise((r) => dav.listen(0, '127.0.0.1', r));
  davUrl = `http://127.0.0.1:${dav.address().port}`;
  putFile('HopMap/solo/aaaa-other/pos.bin', 'mls');
  putFile('HopMap/solo/aaaa-other/keystore.sealed.viewer', await seal(trace(9), 'another-pairing'));
  putFile('HopMap/solo/mydevice/pos.bin', 'mls');

  require('../electron/main.cjs');
  await new Promise((resolve) => {
    const check = () => {
      win = BrowserWindow.getAllWindows()[0];
      if (win && !win.webContents.isLoading() && win.webContents.getURL().startsWith('http')) resolve();
      else setTimeout(check, 100);
    };
    check();
  });
  await waitFor(`!!document.getElementById('pairBtn')`, 'page');
  ok('app window loaded');

  // Local API token: delivered over IPC, never in the served HTML; calls without it are refused.
  const tokenCheck = await js(`(async () => {
    const html = await (await fetch('/')).text();
    const noToken = await fetch('/api/webdav/scan?path=HopMap', { headers: { 'X-HopMap-Client': '1' } });
    const withToken = await fetch('/api/webdav/scan?path=HopMap', { headers: { 'X-HopMap-Client': '1', 'X-HopMap-Token': window.hopmapApiToken } });
    return { len: (window.hopmapApiToken || '').length, inHtml: html.includes(window.hopmapApiToken), emptyMeta: html.includes('name="hopmap-token" content=""'), noToken: noToken.status, withToken: withToken.status };
  })()`);
  if (tokenCheck.len < 32 || tokenCheck.inHtml || !tokenCheck.emptyMeta) throw new Error('API token delivery wrong: ' + JSON.stringify(tokenCheck));
  if (tokenCheck.noToken !== 403 || tokenCheck.withToken !== 401) throw new Error('API token enforcement wrong: ' + JSON.stringify(tokenCheck));
  ok('API token: delivered over IPC (not in the HTML), required by the API (403 without, 401 not-logged-in with)');

  // Not paired yet: the lost-phone warning is visible.
  await waitFor(`!document.getElementById('pairHint').hidden`, 'pair hint');
  ok('"not paired" warning shown');

  // 1-3/ connect, QR
  const sess = await beginPairing();
  ok('QR shown (session ' + sess.idHex.slice(0, 8) + '…)');
  await modalShot('pairing-1-qr');
  const bad1 = await js(AUDIT);
  if (bad1.length) throw new Error('contrast (pairing modal, QR step):\n  ' + bad1.join('\n  '));
  ok('contrast audit: pairing modal (QR step) passes WCAG AA');

  // Phone: Pairing.start → response file (create-only), keeps P.
  const { sas, P, respRel } = await phoneResponse(sess);

  // 4/ SAS
  const shown = await waitFor(`(document.getElementById('pairSas') || {}).textContent`, 'SAS');
  if (shown !== sas) throw new Error(`SAS mismatch: viewer ${shown}, phone ${sas}`);
  ok('viewer shows the same SAS as the phone (' + sas + ')');
  await modalShot('pairing-2-codes');
  await waitFor(`true`, 'tick', 1000);
  for (let i = 0; i < 50 && files.has(respRel); i++) await new Promise((r) => setTimeout(r, 100));
  if (files.has(respRel)) throw new Error('response file not deleted by the viewer');
  ok('response file deleted after use');

  // Phone: "Matches" → keystore.sealed.viewer sealed with P.
  const passphrase = Pair.passphraseOf(P);
  putFile('HopMap/solo/mydevice/keystore.sealed.viewer', await seal(trace(2), passphrase));
  await waitFor(`/Paired/.test(document.getElementById('pairModalBody').textContent)`, 'paired step', 90000);
  await waitFor(`/Trace 2 pt\\(s\\) \\/ raw 3 pt\\(s\\)/.test(document.getElementById('davStatus').textContent)`, 'trace displayed');
  ok('paired, the other device\'s stale copy skipped, trace displayed');
  await modalShot('pairing-3-done');
  if (!fs.existsSync(path.join(tmp, 'account.sealed'))) throw new Error('pairing key not stored in the OS keychain');
  ok('pairing key stored with safeStorage');
  await js(`document.getElementById('pairModalClose').click()`);
  await waitFor(`document.getElementById('pairModal').hidden && document.getElementById('pairHint').hidden`, 'modal closed');

  // W0-3: relaunch (reload) → reconnect from the keychain, open the viewer copy, no re-pairing.
  win.webContents.reload();
  await new Promise((r) => win.webContents.once('did-finish-load', r));
  await waitFor(`/Trace 2 pt\\(s\\)/.test((document.getElementById('davStatus')||{}).textContent)`, 'trace after reload');
  ok('reload: trace reopened from the saved pairing');

  // Periodic re-seal by the phone → picked up on refresh.
  putFile('HopMap/solo/mydevice/keystore.sealed.viewer', await seal(trace(5), passphrase));
  await js(`document.getElementById('refreshBtn').click()`);
  await waitFor(`/Trace 5 pt\\(s\\)/.test(document.getElementById('davStatus').textContent)`, 're-sealed trace');
  ok('re-sealed trace picked up on refresh');

  // V-F8: new phone build: base without raw + baseId, small deltas (one of an older base is ignored).
  {
    const feat = (i) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [2.35 + i / 1000, 48.85] }, properties: { timestamp: new Date(Date.UTC(2026, 11, 7, 10, i)).toISOString(), accuracy_m: 8, movement: 'walking' } });
    const noRawBase = (n) => JSON.stringify({ v: 2, kind: 'hopmap-trace', exportedAt: new Date().toISOString(), baseId: '777', filtered: Array.from({ length: n }, (_, i) => feat(i)) });
    const delta = (baseId, seq, idx) => JSON.stringify({ v: 3, kind: 'hopmap-trace-delta', baseId, seq, exportedAt: new Date().toISOString(), filtered: idx.map(feat) });
    putFile('HopMap/solo/mydevice/keystore.sealed.viewer', await seal(noRawBase(4), passphrase));
    await js(`document.getElementById('refreshBtn').click()`);
    await waitFor(`/Trace 4 pt\\(s\\) \\/ raw stays on the phone/.test(document.getElementById('davStatus').textContent)`, 'trace without raw (setting off, no deltas)');
    ok('envelope without raw displayed, no crash');
    await js(`document.getElementById('modeRaw').click()`);
    await waitFor(`/stay on the phone/.test(document.getElementById('davStatus').textContent)`, 'raw view message');
    ok('raw view says raw measurements stay on the phone');
    putFile('HopMap/solo/mydevice/viewer-delta/777-000000.sealed', await seal(delta('777', 0, [4, 5]), passphrase));
    putFile('HopMap/solo/mydevice/viewer-delta/777-000002.sealed', await seal(delta('777', 2, [7]), passphrase)); // seq 1 missing
    putFile('HopMap/solo/mydevice/viewer-delta/555-000000.sealed', await seal(delta('555', 0, [20, 21, 22]), passphrase)); // older base
    await js(`document.getElementById('refreshBtn').click()`);
    await waitFor(`/Trace 7 pt\\(s\\) \\/ raw stays on the phone/.test(document.getElementById('davStatus').textContent)`, 'base + deltas merged');
    ok('base + deltas merged (other base ignored, seq gap tolerated)');
    putFile('HopMap/solo/mydevice/keystore.sealed.viewer', await seal(trace(5), passphrase));
    files.delete('HopMap/solo/mydevice/viewer-delta/777-000000.sealed');
    files.delete('HopMap/solo/mydevice/viewer-delta/777-000002.sealed');
    files.delete('HopMap/solo/mydevice/viewer-delta/555-000000.sealed');
    await js(`document.getElementById('refreshBtn').click()`);
    await waitFor(`/Trace 5 pt\\(s\\) \\/ raw 6 pt\\(s\\)/.test(document.getElementById('davStatus').textContent)`, 'old envelope with raw again');
    ok('old envelope with raw still displayed');
  }

  // V-F7: "Request position now": the sealed watch.req the phone can open, the answer read with a conditional GET, delete on stop.
  {
    const DEV = 'mydevice', WREQ = 'HopMap/solo/mydevice/watch.req', SEALED_STATUS = 'HopMap/solo/mydevice/status.sealed';
    await waitFor(`!document.getElementById('phoneStatus').hidden`, 'status box');
    if (files.has(WREQ)) throw new Error('watch.req written before any request');
    // V-F9: a phone without status.sealed: "Last seen", nothing else, no warning colour
    await waitFor(`/Last seen .*does not announce its status/.test(document.getElementById('statusSentence').textContent)`, 'old-phone sentence');
    if (await js(`document.getElementById('phoneStatus').className`) !== 'phone-status') throw new Error('old phone shown with a warning tone');
    ok('old phone (no status.sealed): "Last seen", no "phone dead", no warning');
    const markers0 = await js(`document.querySelectorAll('.leaflet-marker-icon').length`);
    await js(`document.getElementById('watchBtn').click()`);
    await waitFor(`/Request sent at/.test(document.getElementById('watchLine').textContent)`, 'request sent line');
    if (!files.has(WREQ)) throw new Error('watch.req not written');
    const req = phoneOpenWatch(files.get(WREQ).body, 1, DEV, passphrase);
    if (req.v !== 1 || req.kind !== 'watch' || req.from !== 'viewer' || req.expiresAt - req.issuedAt !== 600000 || !/^[0-9a-f]{32}$/.test(req.req)) throw new Error('bad request: ' + JSON.stringify(req));
    if (Math.abs(req.issuedAt - Date.now()) > 60000) throw new Error('issuedAt not now');
    if (!/first answer can take a few minutes/.test(await js(`document.getElementById('watchLine').textContent`))) throw new Error('no slow-answer notice');
    ok('request: watch.req sealed (HKDF + AES-GCM), opens on the phone side, lease 10 min, "first answer can take a few minutes"');

    // the phone answers with a fresh fix; Refresh asks for a status read now
    const now = Date.now();
    const answer = { v: 1, kind: 'status', seq: 1, at: now, state: 'still', stillSince: now - 3600000, declaredMs: 1800000, nextNewsBy: now + 1800000 + 1350000, mode: 'watched', reason: 'none',
      watch: { req: req.req, state: 'active', until: now + 600000, answeredAt: now }, fix: { t: now, lat: 48.9, lon: 2.4, accM: 5 } };
    files.set('HopMap/solo/mydevice/status.sealed', { body: phoneSealWatch(2, answer, DEV, passphrase), mtime: new Date() }); addDirs('HopMap/solo/mydevice');
    await js(`document.getElementById('refreshBtn').click()`);
    await waitFor(`/Answered at/.test(document.getElementById('watchLine').textContent)`, 'answered line');
    await waitFor(`document.querySelectorAll('.leaflet-marker-icon').length > ${markers0}`, 'fresh position marker');
    ok('answer: status.sealed read, "Answered at", the fresh position is drawn');

    // conditional GET: the second read sends If-None-Match and gets a 304
    const before304 = davStats.status304;
    await new Promise((r) => setTimeout(r, 4500));
    await js(`document.getElementById('refreshBtn').click()`);
    for (let i = 0; i < 50 && davStats.status304 === before304; i++) await new Promise((r) => setTimeout(r, 100));
    if (davStats.status304 === before304) throw new Error('status.sealed not read with If-None-Match (no 304 seen)');
    ok('status.sealed read with a conditional GET (304 seen)');

    // V-F9: the sentence under the position, announced quiet period, then a reported problem (warning, marker dimmed), then back to normal
    await waitFor(`/^Probably here: still since \\d\\d:\\d\\d\\. Checked \\d\\d:\\d\\d, next news expected by/.test(document.getElementById('statusSentence').textContent)`, 'still sentence');
    if (await js(`document.getElementById('phoneStatus').className`) !== 'phone-status') throw new Error('announced quiet period shown with a warning tone');
    ok('announced quiet period: "Probably here: still since ..." (no warning)');
    const sendStatus = async (extra) => {
      const t0 = Date.now();
      seq += 1;
      files.set(SEALED_STATUS, { body: phoneSealWatch(2, { v: 1, kind: 'status', seq, at: t0, state: 'still', stillSince: t0 - 600000, declaredMs: 1800000, nextNewsBy: t0 + 3150000, mode: 'normal', reason: 'still', ...extra }, DEV, passphrase), mtime: new Date() });
      await new Promise((r) => setTimeout(r, 4500));
      await js(`document.getElementById('refreshBtn').click()`);
    };
    let seq = 1;
    await sendStatus({ reason: 'location_off', reasonSince: Date.now() - 300000 });
    await waitFor(`/^Location is switched off on this phone since/.test(document.getElementById('statusSentence').textContent)`, 'location off sentence');
    if (!/warn/.test(await js(`document.getElementById('phoneStatus').className`))) throw new Error('reported problem without warning tone');
    await waitFor(`!!document.querySelector('.frog-icon.not-current')`, 'dimmed marker');
    ok('reported problem (location off): own sentence, warning tone, the last position is dimmed as not current');
    await sendStatus({ reason: 'last_gasp', gasp: 'battery_low', battery: { pct: 14, charging: false } });
    await waitFor(`/battery low \\(about 14 %\\)/.test(document.getElementById('statusSentence').textContent)`, 'last gasp sentence');
    ok('last gasp (battery low) sentence');
    await sendStatus({});
    await waitFor(`/^Probably here: still since/.test(document.getElementById('statusSentence').textContent) && !document.querySelector('.frog-icon.not-current')`, 'back to normal');
    ok('problem over: normal sentence, marker back to normal');
    // an old, replayed status (lower seq) is ignored
    const keep = files.get(SEALED_STATUS);
    files.set(SEALED_STATUS, { body: phoneSealWatch(2, { v: 1, kind: 'status', seq: 1, at: Date.now(), state: 'still', declaredMs: 1800000, nextNewsBy: Date.now() + 3150000, mode: 'normal', reason: 'location_off' }, DEV, passphrase), mtime: new Date() });
    await new Promise((r) => setTimeout(r, 4500));
    await js(`document.getElementById('refreshBtn').click()`);
    await new Promise((r) => setTimeout(r, 1500));
    if (!/^Probably here: still since/.test(await js(`document.getElementById('statusSentence').textContent`))) throw new Error('a replayed lower seq was shown');
    files.set(SEALED_STATUS, keep);
    ok('replayed status with a lower seq ignored');

    // stop: watch.req deleted
    await js(`document.getElementById('watchBtn').click()`);
    for (let i = 0; i < 50 && files.has(WREQ); i++) await new Promise((r) => setTimeout(r, 100));
    if (files.has(WREQ)) throw new Error('watch.req not deleted on stop');
    await waitFor(`/withdrawn/.test(document.getElementById('watchLine').textContent)`, 'withdrawn line');
    ok('stop: watch.req deleted');
    files.delete(SEALED_STATUS);
  }

  // Colour hops by motion: one colour per phone by default, one per movement when switched on.
  const hopColours = () => js(`[...new Set([...document.querySelectorAll('.leaflet-overlay-pane path[stroke-dasharray]')].map((e) => e.getAttribute('stroke')))].sort()`);
  const before = await hopColours();
  await js(`document.getElementById('motionColorToggle').click()`);
  await waitFor(`!document.getElementById('motionLegend').hidden`, 'motion legend');
  const during = await hopColours();
  if (before.length !== 1 || during.length < 2) throw new Error('hop colours: ' + JSON.stringify({ before, during }));
  await js(`document.getElementById('motionColorToggle').click()`);
  await waitFor(`document.getElementById('motionLegend').hidden`, 'motion legend hidden');
  ok('colour hops by motion: ' + before.length + ' colour by default, ' + during.length + ' when on');

  // Date range filter: from 10:03 UTC keeps 2 of the 5 trace points (1 min apart); "All" restores them.
  await js(`(() => {
    const d = new Date(Date.UTC(2026, 11, 7, 10, 3));
    const i = document.getElementById('rangeFrom');
    i.value = new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    i.dispatchEvent(new Event('change'));
  })()`);
  await waitFor(`/^2 of 5 trace point/.test(document.getElementById('rangeInfo').textContent)`, 'date range applied');
  await js(`document.getElementById('rangeAll').click()`);
  await waitFor(`document.getElementById('rangeInfo').hidden`, 'date range reset');
  ok('date range filter: 2 of 5 points, then All');

  // Second phone on the same account: its own key, both stay paired.
  const selectDevice = (v) => js(`(() => { const e = document.getElementById('deviceSelect'); e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event('change')); })()`);
  const status = () => js(`document.getElementById('davStatus').textContent`);
  const animalOf = (dir) => js(`(document.querySelector('.dev-row[data-dir="${dir}"] svg') || {}).innerHTML`);
  const firstAnimal = await animalOf('HopMap/solo/mydevice');
  if (!firstAnimal) throw new Error('first phone has no animal in the Phones list');
  const s3 = await beginPairing();
  const second = await phoneResponse(s3);
  await waitFor(`!!document.getElementById('pairSas')`, 'second phone SAS');
  putFile('HopMap/solo/phone2/keystore.sealed.viewer', await seal(trace(4), Pair.passphraseOf(second.P)));
  await waitFor(`/Paired/.test(document.getElementById('pairModalBody').textContent)`, 'second phone paired', 90000);
  await js(`document.getElementById('pairModalClose').click()`);
  await waitFor(`document.getElementById('pairModal').hidden && /Trace 4 pt/.test(document.getElementById('davStatus').textContent)`, 'second phone trace shown');
  await selectDevice('HopMap/solo/mydevice');
  await waitFor(`/Trace 5 pt/.test(document.getElementById('davStatus').textContent)`, 'first phone still opens');
  await selectDevice('HopMap/solo/aaaa-other');
  await waitFor(`/not paired with/.test(document.getElementById('davStatus').textContent)`, 'unpaired phone message');
  ok('several phones: second pairing keeps the first, an unpaired phone is not shown');

  // Both keys survive a reload (v3 keychain format).
  win.webContents.reload();
  await new Promise((r) => win.webContents.once('did-finish-load', r));
  await waitFor(`/Trace 4 pt/.test((document.getElementById('davStatus')||{}).textContent)`, 'latest phone after reload');
  await selectDevice('HopMap/solo/mydevice');
  await waitFor(`/Trace 5 pt/.test(document.getElementById('davStatus').textContent)`, 'first phone after reload');
  ok('several phones: both keys reopened after a reload');

  // Both phones on the map at once, each with its own animal; the eye hides one or the other.
  const frogs = () => js(`document.querySelectorAll('.frog-icon').length`);
  await waitFor(`document.querySelectorAll('.dev-row').length === 2`, 'two phones listed');
  await waitFor(`document.querySelectorAll('.frog-icon').length === 2`, 'both phones drawn');
  const designs = await js(`[...document.querySelectorAll('.frog-icon svg')].map((e) => e.innerHTML)`);
  if (designs.length !== 2 || designs[0] === designs[1]) throw new Error('the two phones have the same marker design');
  const eye = (dir) => js(`document.querySelector('.dev-row[data-dir="${dir}"] .dev-eye').click()`);
  await eye('HopMap/solo/phone2');
  await waitFor(`document.querySelectorAll('.frog-icon').length === 1`, 'phone2 hidden');
  await eye('HopMap/solo/mydevice');
  await waitFor(`document.querySelectorAll('.frog-icon').length === 0`, 'both hidden');
  await eye('HopMap/solo/phone2');
  await eye('HopMap/solo/mydevice');
  await waitFor(`document.querySelectorAll('.frog-icon').length === 2`, 'both shown again');
  await js(`document.getElementById('advancedMenu').open = true`);
  const bad2 = await js(AUDIT);
  if (bad2.length) throw new Error('contrast (two phones view):\n  ' + bad2.join('\n  '));
  ok('contrast audit: two-phone view (Phones list, folders, point info, Advanced) passes WCAG AA');
  await js(`document.getElementById('advancedMenu').open = false`);
  if (process.env.E2E_SHOT) { // optional: screenshot of the two-phone view
    win.setSize(1400, 850); win.showInactive();
    await new Promise((r) => setTimeout(r, 2500));
    fs.writeFileSync(process.env.E2E_SHOT, (await win.webContents.capturePage()).toPNG());
  }
  if ((await animalOf('HopMap/solo/mydevice')) !== firstAnimal) throw new Error('the first phone changed animal after pairing a second one');
  if ((await animalOf('HopMap/solo/phone2')) === firstAnimal) throw new Error('both phones share one animal');
  ok('several phones: both on the map with different animals, hide/show per phone, animals stay put');

  // Forget one phone: the other stays paired.
  await selectDevice('HopMap/solo/phone2');
  await waitFor(`/Trace 4 pt/.test(document.getElementById('davStatus').textContent)`, 'phone2 selected');
  await js(`document.getElementById('forgetDeviceBtn').click()`);
  await waitFor(`/Key of this phone removed/.test(document.getElementById('davStatus').textContent)`, 'forget this phone');
  await waitFor(`/Trace 5 pt/.test(document.getElementById('davStatus').textContent)`, 'back on the first phone');
  ok('several phones: "Forget this phone" removes one key only');

  // Phone re-paired with another desktop: the copy is sealed with a different key.
  putFile('HopMap/solo/mydevice/keystore.sealed.viewer', await seal(trace(3), 'another-desktop-key'));
  await js(`document.getElementById('refreshBtn').click()`);
  await waitFor(`/no longer opens/.test(document.getElementById('davStatus').textContent)`, 'wrong-key message');
  ok('unhappy path: key no longer opens the file → clear message');

  // Phone unpaired this desktop: the viewer copy is deleted.
  files.delete('HopMap/solo/mydevice/keystore.sealed.viewer');
  await js(`document.getElementById('refreshBtn').click()`);
  await waitFor(`/its data was removed/.test(document.getElementById('davStatus').textContent)`, 'unpaired message');
  await waitFor(`!document.getElementById('pairHint').hidden`, 'pairing offered again');
  if (fs.existsSync(path.join(tmp, 'account.sealed'))) throw new Error('key left after the phone unpaired');
  ok('unhappy path: viewer copy deleted → viewer forgets that phone by itself and offers pairing');

  // Forget saved account → keychain files removed, warning back.
  await js(`document.getElementById('forgetSecretBtn').click()`);
  await waitFor(`/Saved account forgotten/.test(document.getElementById('davStatus').textContent)`, 'forgotten');
  if (fs.existsSync(path.join(tmp, 'account.sealed')) || fs.existsSync(path.join(tmp, 'webdav.sealed'))) throw new Error('keychain files left after Forget');
  ok('"Forget saved account" removes the key and the login');
  // ---- unhappy paths (pairing modal) ----
  const closeModal = async () => {
    await js(`document.getElementById('pairModalClose').click()`);
    await waitFor(`document.getElementById('pairModal').hidden`, 'modal closed');
  };

  // Tampered response from a "phone": refused, clear failure, nothing paired.
  let s2 = await beginPairing();
  await phoneResponse(s2, { tamper: true });
  await waitFor(`/Pairing failed/.test(document.getElementById('pairModalBody').textContent)`, 'tampered response refused');
  await closeModal();
  if (fs.existsSync(path.join(tmp, 'account.sealed'))) throw new Error('a key was stored after a tampered response');
  ok('unhappy path: tampered response refused, nothing stored');

  // "Codes differ": the user aborts at the SAS step.
  s2 = await beginPairing();
  await phoneResponse(s2);
  await waitFor(`!!document.getElementById('pairSasMismatch')`, 'SAS step');
  await js(`document.getElementById('pairSasMismatch').click()`);
  await waitFor(`/codes did not match/.test(document.getElementById('pairModalBody').textContent)`, 'codes differ message');
  await closeModal();
  if (fs.existsSync(path.join(tmp, 'account.sealed'))) throw new Error('a key was stored after "Codes differ"');
  ok('unhappy path: "Codes differ" stops the pairing, nothing stored');

  // Cancel at the QR step, then re-open: a fresh session works.
  await beginPairing();
  await js(`document.getElementById('pairModalCancel').click()`);
  await waitFor(`document.getElementById('pairModal').hidden`, 'cancelled');
  s2 = await beginPairing();
  if (!s2.idHex) throw new Error('no session after cancel + re-open');
  await js(`document.getElementById('pairModalCancel').click()`);
  await waitFor(`document.getElementById('pairModal').hidden`, 'cancelled again');
  ok('unhappy path: Cancel then re-open gives a fresh QR session');

  // Wrong app password: refused with a clear message, no QR, nothing connected.
  await js(`document.getElementById('pairBtn').click()`);
  await waitFor(`!!document.getElementById('davEmail')`, 'connect step');
  await js(`(() => {
    document.getElementById('davEmail').value = ${JSON.stringify(LOGIN)};
    document.getElementById('davPassword').value = 'not-the-app-password';
    document.getElementById('davServer').value = ${JSON.stringify(davUrl)};
    document.getElementById('pairConnectBtn').click();
  })()`);
  await waitFor(`/refused the e-mail/.test(document.getElementById('pairModalBody').textContent)`, 'wrong password message');
  if (await js(`!!document.querySelector('#pairQr img')`)) throw new Error('a QR code was shown after a refused login');
  await js(`document.getElementById('pairModalCancel').click()`);
  await waitFor(`document.getElementById('pairModal').hidden`, 'cancelled after wrong password');
  ok('unhappy path: wrong app password refused with a clear message, no QR');

  // QR expiry: the page's clock jumps 11 minutes ahead; the viewer stops with the "expired" help text.
  await beginPairing();
  await js(`(() => { const real = window.__realNow; Date.now = () => real() + 11 * 60 * 1000; })()`);
  await waitFor(`/expired/.test(document.getElementById('pairModalBody').textContent)`, 'QR expiry message');
  if (!/clock is about 11 min ahead/.test(await js(`document.getElementById('pairModalBody').textContent`))) throw new Error('no clock-skew hint on the expired QR');
  await js(`void (Date.now = window.__realNow)`);
  await closeModal();
  ok('unhappy path: expired QR stops the pairing with help text');

  dav.close();
}

app.whenReady().then(() => run().then(
  () => { console.log('e2e pairing: ALL OK'); app.exit(0); },
  (e) => { console.error('FAIL:', e.message); app.exit(1); },
));
setTimeout(() => { console.error('FAIL: global timeout'); app.exit(1); }, 240000);
