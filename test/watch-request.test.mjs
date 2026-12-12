// V-F7 tests: watch request sealing (hopmap docs/WATCH-REQUEST.md section 2.1), lease timing. Synthetic data only.
// Run with Electron's node: ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe test/watch-request.test.mjs
import assert from 'assert';
import nodeCrypto from 'crypto';
import {
  sealWatchFile, openWatchFile, buildRequest, padJson, KIND_REQUEST, KIND_STATUS,
  newLease, leaseStart, leaseWritten, leaseStop, leaseTick, leaseView, answerFor, pickStatus, watchFix,
  LEASE_MS, MIN_WRITE_GAP_MS, SESSION_MAX_MS,
} from '../src/watch-request.mjs';

const PASS = 'q'.repeat(43);                       // the 43 base64url characters of a viewer passphrase
const DEV = '0123456789abcdef0123456789abcdef';    // device folder name (32 hex)

/* An independent implementation of the documented format (node:crypto, written from the spec text), playing the phone. */
function phoneSeal(kind, obj, pass, dev, nonce) {
  const key = Buffer.from(nodeCrypto.hkdfSync('sha256', Buffer.from(pass, 'utf8'), Buffer.from('HopMap-watch-v1', 'utf8'),
    Buffer.from((kind === 1 ? 'watch.req|' : 'status.sealed|') + dev, 'utf8'), 32));
  const n = nonce || nodeCrypto.randomBytes(12);
  const aad = Buffer.concat([Buffer.from('HMW1', 'ascii'), Buffer.from([kind]), Buffer.from(dev, 'ascii')]);
  const c = nodeCrypto.createCipheriv('aes-256-gcm', key, n);
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(Buffer.from(JSON.stringify(obj), 'utf8')), c.final(), c.getAuthTag()]);
  return new Uint8Array(Buffer.concat([Buffer.from('HMW1', 'ascii'), Buffer.from([kind]), n, ct]));
}
function phoneOpen(bytes, kind, pass, dev) {
  const b = Buffer.from(bytes);
  assert.strictEqual(b.subarray(0, 4).toString('ascii'), 'HMW1'); assert.strictEqual(b[4], kind);
  const key = Buffer.from(nodeCrypto.hkdfSync('sha256', Buffer.from(pass, 'utf8'), Buffer.from('HopMap-watch-v1', 'utf8'),
    Buffer.from((kind === 1 ? 'watch.req|' : 'status.sealed|') + dev, 'utf8'), 32));
  const d = nodeCrypto.createDecipheriv('aes-256-gcm', key, b.subarray(5, 17));
  d.setAAD(Buffer.concat([Buffer.from('HMW1', 'ascii'), Buffer.from([kind]), Buffer.from(dev, 'ascii')]));
  d.setAuthTag(b.subarray(b.length - 16));
  return JSON.parse(Buffer.concat([d.update(b.subarray(17, b.length - 16)), d.final()]).toString('utf8'));
}

// ---- 1. round trips against the independent implementation, both directions
{
  const req = buildRequest(1797000000000, 0);
  const sealed = await sealWatchFile(KIND_REQUEST, req, PASS, DEV);
  assert.strictEqual(Buffer.from(sealed.subarray(0, 5)).toString('latin1'), 'HMW1\x01');
  const seen = phoneOpen(sealed, 1, PASS, DEV);                       // the phone opens what the viewer wrote
  assert.strictEqual(seen.v, 1); assert.strictEqual(seen.kind, 'watch'); assert.strictEqual(seen.from, 'viewer');
  assert.strictEqual(seen.req, req.req); assert.strictEqual(seen.expiresAt - seen.issuedAt, 600000);
  assert.ok(/^[0-9a-f]{32}$/.test(seen.req));
  assert.strictEqual((sealed.length - 17 - 16) % 256, 0, 'plaintext padded to a multiple of 256 bytes');

  const status = { v: 1, kind: 'status', seq: 3, at: 1797000000000, state: 'still', declaredMs: 1800000, nextNewsBy: 1797003000000, mode: 'normal', reason: 'still' };
  const fromPhone = phoneSeal(2, status, PASS, DEV);
  assert.deepStrictEqual(await openWatchFile(fromPhone, KIND_STATUS, PASS, DEV), status); // the viewer opens what the phone wrote
}

// ---- 2. fixed vector: same key, nonce, plaintext -> byte for byte what the spec formula gives
{
  const nonce = Uint8Array.from({ length: 12 }, (_, i) => i + 1);
  const obj = { v: 1, kind: 'watch', req: 'a'.repeat(32), issuedAt: 1, expiresAt: 600001, from: 'viewer' };
  const mine = await sealWatchFile(KIND_REQUEST, obj, PASS, DEV, { random: () => nonce, pad: false });
  assert.deepStrictEqual(Buffer.from(mine), Buffer.from(phoneSeal(1, obj, PASS, DEV, Buffer.from(nonce))));
}

// ---- 3. other device, other kind, other passphrase, tampering, junk: all null, never a throw
{
  const sealed = await sealWatchFile(KIND_REQUEST, { v: 1, kind: 'watch' }, PASS, DEV);
  assert.ok(await openWatchFile(sealed, KIND_REQUEST, PASS, DEV));
  assert.strictEqual(await openWatchFile(sealed, KIND_REQUEST, PASS, 'f'.repeat(32)), null, 'copied into another phone folder');
  assert.strictEqual(await openWatchFile(sealed, KIND_STATUS, PASS, DEV), null, 'a request is not a status');
  assert.strictEqual(await openWatchFile(sealed, KIND_REQUEST, 'z'.repeat(43), DEV), null);
  for (const pos of [0, 4, 6, 20, sealed.length - 1]) {
    const bad = sealed.slice(); bad[pos] ^= 1;
    assert.strictEqual(await openWatchFile(bad, KIND_REQUEST, PASS, DEV), null, 'tamper at ' + pos);
  }
  assert.strictEqual(await openWatchFile(new Uint8Array(0), KIND_REQUEST, PASS, DEV), null);
  assert.strictEqual(await openWatchFile(new Uint8Array(40), KIND_REQUEST, PASS, DEV), null);
  assert.strictEqual(await openWatchFile(sealed.slice(0, 30), KIND_REQUEST, PASS, DEV), null);
  // a fresh nonce for every file
  const again = await sealWatchFile(KIND_REQUEST, { v: 1, kind: 'watch' }, PASS, DEV);
  assert.notDeepStrictEqual(Buffer.from(sealed.subarray(5, 17)), Buffer.from(again.subarray(5, 17)));
}

// ---- 4. request builder: issuedAt strictly increasing even when the clock stalls or goes back
{
  const a = buildRequest(1000, 0);
  const b = buildRequest(1000, a.issuedAt);
  const c = buildRequest(500, b.issuedAt);
  assert.ok(a.issuedAt < b.issuedAt && b.issuedAt < c.issuedAt);
  assert.strictEqual(c.expiresAt, c.issuedAt + LEASE_MS);
  assert.notStrictEqual(a.req, b.req);
  assert.ok(padJson({ a: 1 }).length >= 256);
}

// ---- 5. lease timing: write at start, renew when less than half is left, never closer than 60 s
{
  const T = 1797000000000;
  let st = newLease();
  let r = leaseStart(st, T); assert.strictEqual(r.action, 'write'); st = r.st;
  const q1 = buildRequest(T, st.lastIssuedAt);
  st = leaseWritten(st, T, q1);
  assert.strictEqual(leaseTick(st, T + 1000, null).action, null);
  assert.strictEqual(leaseTick(st, T + 240000, null).action, null, 'half of the lease is still left');
  assert.strictEqual(leaseTick(st, T + 301000, { state: 'active', answeredAt: T + 30000 }).action, 'write', 'renew after about 5 min');
  const q2 = buildRequest(T + 301000, st.lastIssuedAt);
  st = leaseWritten(st, T + 301000, q2);
  assert.strictEqual(leaseTick(st, T + 302000, null).action, null);
  assert.ok(q2.issuedAt > q1.issuedAt);
  // write rate: a tick right after a write never writes again, whatever the lease says
  const stShort = { ...st, leaseEnd: T + 301500, lastWriteAt: T + 301000 };
  assert.strictEqual(leaseTick(stShort, T + 301000 + MIN_WRITE_GAP_MS - 1, null).action, null);
  assert.strictEqual(leaseTick(stShort, T + 301000 + MIN_WRITE_GAP_MS, null).action, 'write');
  // stop: one delete, then idle; restart too soon is refused
  const s = leaseStop(st); assert.strictEqual(s.action, 'delete'); assert.strictEqual(s.st.active, false);
  assert.strictEqual(leaseStop(s.st).action, null);
  assert.strictEqual(leaseStart(s.st, T + 301000 + 1000).action, null);
  assert.strictEqual(leaseStart(s.st, T + 301000 + MIN_WRITE_GAP_MS).action, 'write');
}

// ---- 6. giving up: no answer after one lease, session cap, refused, rate limited
{
  const T = 1797000000000;
  const begin = () => { let st = leaseStart(newLease(), T).st; st = leaseWritten(st, T, buildRequest(T, 0)); return st; };
  let st = begin();
  assert.strictEqual(leaseView(st, T + 1000, null).name, 'sent');
  let r = leaseTick(st, T + LEASE_MS, null);
  assert.strictEqual(r.action, 'delete'); assert.strictEqual(r.st.end, 'no_answer');
  assert.strictEqual(leaseView(r.st, T + LEASE_MS, null).name, 'no_answer');
  // answered: keeps going until the session cap
  st = begin();
  const ans = { state: 'active', answeredAt: T + 25000, req: st.reqs[0] };
  assert.strictEqual(leaseView(st, T + 30000, ans).name, 'answered');
  assert.strictEqual(leaseView(st, T + 30000, ans).answeredAt, T + 25000);
  r = leaseTick({ ...st, leaseEnd: T + SESSION_MAX_MS + 600000, lastWriteAt: T + SESSION_MAX_MS }, T + SESSION_MAX_MS, ans);
  assert.strictEqual(r.st.end, 'session_cap'); assert.strictEqual(leaseView(r.st, T + SESSION_MAX_MS, null).name, 'expired');
  assert.strictEqual(leaseTick(st, T + 5000, { state: 'refused', req: st.reqs[0] }).st.end, 'refused');
  assert.strictEqual(leaseTick(st, T + 5000, { state: 'rate_limited', req: st.reqs[0] }).st.end, 'rate_limited');
  assert.strictEqual(leaseView(leaseStop(st).st, T + 5000, null).name, 'stopped');
  assert.strictEqual(leaseView(leaseStop(st).st, T + LEASE_MS + 5000, null).name, 'expired');
}

// ---- 7. status handling: only our requests count, highest seq wins, replays and junk ignored, fix only while active
{
  const st = leaseWritten(leaseStart(newLease(), 1).st, 1, { req: 'r1', issuedAt: 1, expiresAt: 600001 });
  const mk = (seq, extra) => ({ v: 1, kind: 'status', seq, at: 1000 + seq, state: 'still', ...extra });
  assert.strictEqual(answerFor(st, mk(1, { watch: { req: 'other', state: 'active' } })), null);
  assert.strictEqual(answerFor(st, mk(1, {})), null);
  assert.strictEqual(answerFor(st, mk(1, { watch: { req: 'r1', state: 'active' } })).state, 'active');
  let cur = pickStatus(null, mk(5));
  assert.strictEqual(pickStatus(cur, mk(4)).seq, 5, 'older seq (replayed file) ignored');
  assert.strictEqual(pickStatus(cur, mk(6)).seq, 6);
  assert.strictEqual(pickStatus(cur, { ...mk(9), v: 2 }).seq, 5, 'a higher version is ignored');
  assert.strictEqual(pickStatus(cur, { ...mk(9), kind: 'x' }).seq, 5);
  assert.strictEqual(pickStatus(cur, { v: 1, kind: 'status' }).seq, 5, 'no seq');
  assert.strictEqual(pickStatus(null, null), null);
  const f = { t: 5, lat: 10, lon: 20, accM: 4 };
  assert.deepStrictEqual(watchFix(mk(1, { watch: { req: 'r1', state: 'active' }, fix: f })), { t: 5, lat: 10, lon: 20, accM: 4 });
  assert.strictEqual(watchFix(mk(1, { watch: { req: 'r1', state: 'ended' }, fix: f })), null);
  assert.strictEqual(watchFix(mk(1, { fix: f })), null);
  assert.strictEqual(watchFix(mk(1, { watch: { state: 'active' }, fix: { t: 5, lat: 99, lon: 0 } })), null);
}

console.log('watch-request test OK');
