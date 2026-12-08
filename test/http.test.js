/**
 * End-to-end test of the HTTP server (must be running: npm start).
 *   node test/http.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

const PORT = process.env.HOPMAP_PORT || process.env.FINDME_PORT || 8787;

let TOKEN = ''; // read from the page: the web version (npm start) injects it in <meta name="hopmap-token">

/** GET with optional extra headers; the local API needs X-HopMap-Client + the token, sent by default. */
function get(path, headers = null) {
  if (headers === null) headers = { 'X-HopMap-Client': '1', 'X-HopMap-Token': TOKEN };
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

(async () => {
  const home = await get('/', {});
  const m = home.body.toString('utf8').match(/<meta name="hopmap-token" content="([0-9a-f]+)">/);
  assert.ok(m, 'the page carries the per-launch API token (web version)');
  TOKEN = m[1];
  console.log('GET / carries the per-launch API token: OK');

  const foreign = await get('/', { Host: 'evil.example' });
  assert.ok(/<meta name="hopmap-token" content="">/.test(foreign.body.toString('utf8')), 'no token for a foreign Host');
  console.log('GET / with Host evil.example has no token: OK');

  // Local-mirror endpoints are gone: only the WebDAV proxy remains.
  const scan = await get('/api/scan');
  assert.strictEqual(scan.status, 404, 'local /api/scan removed');
  console.log('GET /api/scan → 404 (local mirror removed): OK');

  const davScan = await get('/api/webdav/scan?path=HopMap');
  assert.strictEqual(davScan.status, 401, 'webdav requires login');
  console.log('GET /api/webdav/scan without login → 401: OK');

  // Local API guard: no client header, or a foreign Host / Origin, is refused.
  const noHeader = await get('/api/webdav/scan?path=HopMap', { 'X-HopMap-Token': TOKEN });
  assert.strictEqual(noHeader.status, 403, 'API needs the client header');
  console.log('GET /api/... without X-HopMap-Client → 403: OK');

  const noToken = await get('/api/webdav/scan?path=HopMap', { 'X-HopMap-Client': '1' });
  assert.strictEqual(noToken.status, 403, 'API needs the token');
  console.log('GET /api/... without X-HopMap-Token → 403: OK');

  const wrongToken = await get('/api/webdav/scan?path=HopMap', { 'X-HopMap-Client': '1', 'X-HopMap-Token': '0'.repeat(TOKEN.length) });
  assert.strictEqual(wrongToken.status, 403, 'wrong token refused');
  const shortToken = await get('/api/webdav/scan?path=HopMap', { 'X-HopMap-Client': '1', 'X-HopMap-Token': 'abc' });
  assert.strictEqual(shortToken.status, 403, 'short token refused');
  console.log('GET /api/... with a wrong or short token → 403: OK');

  const rebind = await get('/api/webdav/scan?path=HopMap', { 'X-HopMap-Client': '1', 'X-HopMap-Token': TOKEN, Host: 'evil.example' });
  assert.strictEqual(rebind.status, 403, 'DNS-rebinding Host refused');
  console.log('GET /api/... with Host evil.example → 403: OK');

  const crossOrigin = await get('/api/webdav/scan?path=HopMap', { 'X-HopMap-Client': '1', 'X-HopMap-Token': TOKEN, Origin: 'https://evil.example' });
  assert.strictEqual(crossOrigin.status, 403, 'cross-origin request refused');
  console.log('GET /api/... with foreign Origin → 403: OK');

  // Static UI: page + CSP header; a malformed percent-encoding must not crash the server.
  const idx = await get('/', {});
  assert.strictEqual(idx.status, 200);
  assert.ok(idx.body.toString('utf8').includes('HopMap Viewer'));
  assert.ok(/default-src 'self'/.test(idx.headers['content-security-policy'] || ''), 'CSP header present');
  console.log('GET /: OK (with CSP)');

  const bad = await get('/%E0%A4%A', {});
  assert.strictEqual(bad.status, 400, 'malformed URL → 400');
  const still = await get('/', {});
  assert.strictEqual(still.status, 200, 'server still alive after malformed URL');
  console.log('GET /%E0%A4%A → 400, server still up: OK');

  const bundle = await get('/bundle.js', {});
  assert.strictEqual(bundle.status, 200);
  console.log('GET /bundle.js: OK (', bundle.body.length, 'bytes )');

  const file = await get('/api/file?path=solo/pos.bin');
  assert.strictEqual(file.status, 404, 'local /api/file removed');
  console.log('GET /api/file → 404 (local mirror removed): OK');
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
