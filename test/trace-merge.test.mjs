// V-F8 tests: envelope without raw, base + deltas, freshness. Synthetic data only.
// Run with Electron's node (WebCrypto): ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe test/trace-merge.test.mjs
import assert from 'assert';
import { webcrypto } from 'crypto';
import { unsealKeystore, traceSets } from '../src/decrypt.js';
import {
  parseDeltaName, deltaFilesFor, deltaFeatures, mergeFeatures, combineSets, staleLimitMs, freshnessWarning, NO_RAW_MESSAGE,
} from '../src/trace-merge.mjs';

const T0 = Date.parse('2026-01-01T08:00:00Z');
const F = (min, extra = {}) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] }, properties: { timestamp: new Date(T0 + min * 60000).toISOString(), ...extra } });
const ts = (list) => list.map((f) => Date.parse(f.properties.timestamp) - T0).map((x) => x / 60000);

// ---- 1. traceSets: old, new, empty, malformed
{
  const old = traceSets({ v: 2, kind: 'hopmap-trace', filtered: [F(0), F(1)], raw: [F(0), F(0.5), F(1)] });
  assert.strictEqual(old.filtered.length, 2); assert.strictEqual(old.raw.length, 3); assert.strictEqual(old.noRaw, false);

  const neu = traceSets({ v: 2, kind: 'hopmap-trace', exportedAt: 'x', baseId: '1', filtered: [F(0), F(1)] });
  assert.strictEqual(neu.filtered.length, 2); assert.deepStrictEqual(neu.raw, []); assert.strictEqual(neu.noRaw, true);

  const empty = traceSets({ v: 2, kind: 'hopmap-trace', filtered: [] });
  assert.deepStrictEqual(empty.filtered, []); assert.strictEqual(empty.noRaw, true);

  const findme = traceSets({ v: 2, kind: 'findme-trace', filtered: [F(0)], raw: [] });
  assert.strictEqual(findme.noRaw, false); // an explicit empty raw list is still "raw present"

  const v1 = traceSets({ v: 1, kind: 'findme-trace', features: [F(0)] });
  assert.strictEqual(v1.raw.length, 1);

  for (const bad of [null, undefined, {}, { kind: 'other', filtered: [] }, { kind: 'hopmap-trace' },
    { kind: 'hopmap-trace', filtered: 'nope' }, { kind: 'hopmap-trace', raw: [] }]) {
    assert.throws(() => traceSets(bad), /Unknown sealed content/);
  }
  assert.ok(/stay on the phone/.test(NO_RAW_MESSAGE));
  console.log('traceSets: old / new / empty / malformed OK');
}

// ---- 2. delta names and file selection
{
  assert.deepStrictEqual(parseDeltaName('1765440000000-000012.sealed'), { baseId: '1765440000000', seq: 12 });
  for (const n of ['x.sealed', '1765440000000-12.bin', '1765440000000.sealed', '-1.sealed', '', null, '1-2.sealed.tmp']) assert.strictEqual(parseDeltaName(n), null, String(n));
  const file = (name) => ({ type: 'file', name, path: 'viewer-delta/' + name, mtime: 'm' });
  const store = { type: 'dir', name: 'dev', children: [
    { type: 'file', name: 'pos.bin' },
    { type: 'dir', name: 'viewer-delta', children: [
      file('222-000001.sealed'), file('111-000000.sealed'), file('111-000003.sealed'), file('111-000001.sealed'), file('junk.txt'),
    ] },
  ] };
  assert.deepStrictEqual(deltaFilesFor(store, '111').map((f) => f.name), ['111-000000.sealed', '111-000001.sealed', '111-000003.sealed']);
  assert.deepStrictEqual(deltaFilesFor(store, 222).map((f) => f.name), ['222-000001.sealed']);
  assert.deepStrictEqual(deltaFilesFor(store, '333'), []);
  assert.deepStrictEqual(deltaFilesFor(store, undefined), []);              // base without baseId: deltas are ignored
  assert.deepStrictEqual(deltaFilesFor({ type: 'dir', children: [] }, '111'), []); // setting OFF: no folder
  assert.deepStrictEqual(deltaFilesFor(null, '111'), []);
  console.log('delta names / selection OK');
}

// ---- 3. merge
{
  const base = [F(0), F(1), F(2)];
  const d1 = [F(3), F(4)], d2 = [F(2), F(6)];            // d2 repeats F(2) (re-upload) and skips F(5)
  const late = [F(5)];                                   // a late delta fills the gap in time order
  const m = mergeFeatures(base, d2, d1, late);
  assert.deepStrictEqual(ts(m), [0, 1, 2, 3, 4, 5, 6]);
  assert.strictEqual(m.filter((f) => f.properties.timestamp === F(2).properties.timestamp).length, 1);
  // base copy wins
  const b2 = [F(2, { src: 'base' })], dd = [F(2, { src: 'delta' })];
  assert.strictEqual(mergeFeatures(b2, dd)[0].properties.src, 'base');
  // numeric timestamps and ISO strings of the same instant are the same point
  const num = { properties: { timestamp: T0 } };
  assert.strictEqual(mergeFeatures([F(0)], [num]).length, 1);
  // undated points are kept, never crash
  assert.strictEqual(mergeFeatures([{ properties: {} }, {}], [null]).length, 2); // null entries are dropped, undated points kept
  // combineSets: no deltas keeps the very same base sets (no redraw), raw/noRaw preserved
  const bs = { filtered: base, raw: [], noRaw: true };
  assert.strictEqual(combineSets(bs, []).filtered, base);
  const cs = combineSets(bs, [d1]);
  assert.deepStrictEqual(ts(cs.filtered), [0, 1, 2, 3, 4]); assert.strictEqual(cs.noRaw, true); assert.deepStrictEqual(cs.raw, []);
  // delta envelope checks
  const denv = (o) => ({ v: 3, kind: 'hopmap-trace-delta', baseId: '111', seq: 0, filtered: [F(1)], ...o });
  assert.strictEqual(deltaFeatures(denv({}), '111').length, 1);
  assert.strictEqual(deltaFeatures(denv({ baseId: '112' }), '111'), null);   // other base
  assert.strictEqual(deltaFeatures(denv({ baseId: 111 }), '111').length, 1); // number vs string id
  assert.strictEqual(deltaFeatures(denv({ kind: 'hopmap-trace' }), '111'), null);
  assert.strictEqual(deltaFeatures(denv({ filtered: 'x' }), '111'), null);
  assert.strictEqual(deltaFeatures(null, '111'), null);
  console.log('merge OK');
}

// ---- 4. end to end with real sealing (the phone's format) of a base without raw and two deltas
{
  const enc = new TextEncoder();
  async function seal(obj, pass) {
    const salt = webcrypto.getRandomValues(new Uint8Array(16)), iv = webcrypto.getRandomValues(new Uint8Array(12));
    const km = await webcrypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']);
    const key = await webcrypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' }, km, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const ct = new Uint8Array(await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj))));
    const out = new Uint8Array(36 + ct.length);
    out.set(enc.encode('FNDMKEY1'), 0); out.set(salt, 8); out.set(iv, 24); out.set(ct, 36);
    return out;
  }
  const pass = 'test-passphrase';
  const base = await unsealKeystore(await seal({ v: 2, kind: 'hopmap-trace', exportedAt: '2026-01-01T08:00:00Z', baseId: '111', filtered: [F(0), F(1)] }, pass), pass);
  const d0 = await unsealKeystore(await seal({ v: 3, kind: 'hopmap-trace-delta', baseId: '111', seq: 0, exportedAt: 'e', filtered: [F(2)] }, pass), pass);
  const dOld = await unsealKeystore(await seal({ v: 3, kind: 'hopmap-trace-delta', baseId: '99', seq: 0, exportedAt: 'e', filtered: [F(50)] }, pass), pass);
  const d2 = await unsealKeystore(await seal({ v: 3, kind: 'hopmap-trace-delta', baseId: '111', seq: 2, exportedAt: 'e', filtered: [F(4)] }, pass), pass); // seq 1 missing
  const sets = combineSets(traceSets(base), [d0, dOld, d2].map((e) => deltaFeatures(e, base.baseId)).filter(Boolean));
  assert.deepStrictEqual(ts(sets.filtered), [0, 1, 2, 4]);
  assert.strictEqual(sets.noRaw, true);
  console.log('sealed base + deltas (other base ignored, seq gap tolerated) OK');
}

// ---- 5. freshness: an old file is not "phone dead"
{
  const H = 3600000, M = 60000, now = Date.parse('2026-01-02T12:00:00Z');
  assert.strictEqual(staleLimitMs() >= 30 * M, true);
  assert.strictEqual(staleLimitMs({ declaredIntervalMs: 1 * M }), 6 * H);   // old layout keeps its 6 h
  assert.ok(staleLimitMs({ hasBaseId: true }) >= 24 * H);                    // new base: re-sealed daily
  assert.ok(staleLimitMs({ hasBaseId: true, fromDelta: true }) === 6 * H);   // a delta was the last news: tight again
  assert.ok(staleLimitMs({ declaredIntervalMs: 4 * H }) === 12 * H);         // declared interval wins when larger
  assert.strictEqual(freshnessWarning({ lastUpdateMs: now - 20 * M, nowMs: now }), '');        // 20 min: no warning
  assert.strictEqual(freshnessWarning({ lastUpdateMs: now - 2 * H, nowMs: now }), '');         // 15 min slots, idle phone
  assert.ok(/9 h ago/.test(freshnessWarning({ lastUpdateMs: now - 9 * H, nowMs: now })));      // real staleness still shown
  assert.ok(!/dead|lost|offline phone/.test(freshnessWarning({ lastUpdateMs: now - 9 * H, nowMs: now })));
  assert.strictEqual(freshnessWarning({ lastUpdateMs: now - 20 * H, nowMs: now, hasBaseId: true }), '');
  assert.ok(freshnessWarning({ lastUpdateMs: now - 30 * H, nowMs: now, hasBaseId: true }) !== '');
  assert.strictEqual(freshnessWarning({ lastUpdateMs: NaN, nowMs: now }), '');
  console.log('freshness OK');
}
console.log('trace-merge tests: ALL OK');
