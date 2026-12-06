/**
 * End-to-end test of the HTTP server (must be running: npm start).
 *   node test/http.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

function get(path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: process.env.FINDME_PORT || 8787, path }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

(async () => {
  // Local-mirror endpoints are gone: only the WebDAV proxy remains.
  const scan = await get('/api/scan');
  assert.strictEqual(scan.status, 404, 'local /api/scan removed');
  console.log('GET /api/scan → 404 (local mirror removed): OK');

  const davScan = await get('/api/webdav/scan?path=FindMe');
  assert.strictEqual(davScan.status, 401, 'webdav requires login');
  console.log('GET /api/webdav/scan without login → 401: OK');

  const idx = await get('/');
  assert.strictEqual(idx.status, 200);
  assert.ok(idx.body.toString('utf8').includes('FindMe Viewer'));
  console.log('GET /: OK');

  const bundle = await get('/bundle.js');
  assert.strictEqual(bundle.status, 200);
  console.log('GET /bundle.js: OK (', bundle.body.length, 'bytes )');

  const file = await get('/api/file?path=solo/pos.bin');
  assert.strictEqual(file.status, 404, 'local /api/file removed');
  console.log('GET /api/file → 404 (local mirror removed): OK');
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
