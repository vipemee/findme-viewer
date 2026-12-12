/**
 * V-F7: the "watch request" of the solo mode (hopmap docs/WATCH-REQUEST.md, SPEC v1) and the sealing
 * shared with the status answer (docs/STATUS-REPORT.md).
 *
 * Pure module: no DOM, no network. The caller does the HTTP (PUT / DELETE watch.req, conditional GET of
 * status.sealed) and the timers; this file only knows
 *   - the file format  "HMW1" || kind || nonce(12) || AES-256-GCM(HKDF-SHA256(passphrase), aad)
 *   - the request plaintext and its rules (issuedAt strictly increasing, lease of 10 minutes)
 *   - the lease timing (renew when less than half is left, never write too often, when to give up)
 *   - how the status answer is read for this purpose (highest seq wins, its `watch` part)
 * Nothing here logs the passphrase, the plaintext or the file content.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

export const MAGIC = 'HMW1';
export const KIND_REQUEST = 0x01;
export const KIND_STATUS = 0x02;
export const WATCH_FILE = 'watch.req';
export const STATUS_FILE = 'status.sealed';

export const HKDF_SALT = 'HopMap-watch-v1';
const INFO_PREFIX = { [KIND_REQUEST]: 'watch.req|', [KIND_STATUS]: 'status.sealed|' };
const PAD_BLOCK = 256;

/* ---- lease timing (viewer decisions inside the contract, section 2.3) ---- */
export const LEASE_MS = 600000;                 // the contract: ask for 10 minutes
export const RENEW_WHEN_LEFT_MS = LEASE_MS / 2; // renew when less than half of the lease remains
export const MIN_WRITE_GAP_MS = 60000;          // never two writes closer than this (the phone checks every 60 s while leased)
export const SESSION_MAX_MS = 30 * 60000;       // viewer-side cap of one "request" session (the phone grants 30 min per hour)
export const POLL_WATCHING_MS = 30000;          // status.sealed while a request is open
export const POLL_IDLE_MS = 60000;              // otherwise

const hexOf = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

async function aesKey(passphrase, kind, deviceId, usage, subtle) {
  const base = await subtle.importKey('raw', enc.encode(passphrase), 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode(HKDF_SALT), info: enc.encode(INFO_PREFIX[kind] + deviceId) },
    base, { name: 'AES-GCM', length: 256 }, false, [usage]);
}

function aadOf(kind, deviceId) {
  const id = enc.encode(deviceId);
  const out = new Uint8Array(MAGIC.length + 1 + id.length);
  out.set(enc.encode(MAGIC), 0);
  out[MAGIC.length] = kind;
  out.set(id, MAGIC.length + 1);
  return out;
}

/** JSON text padded with trailing spaces to a multiple of 256 bytes (the size leaks nothing). */
export function padJson(obj) {
  const base = JSON.stringify({ ...obj, _pad: '' });
  const n = enc.encode(base).length;
  const fill = (PAD_BLOCK - (n % PAD_BLOCK)) % PAD_BLOCK;
  return JSON.stringify({ ...obj, _pad: ' '.repeat(fill) });
}

/** Seals `obj` (a JSON object) as a file of `kind` for the device folder `deviceId`. Returns Uint8Array. */
export async function sealWatchFile(kind, obj, passphrase, deviceId, { subtle = globalThis.crypto.subtle, random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)), pad = true } = {}) {
  if (!INFO_PREFIX[kind]) throw new Error('unknown kind');
  const nonce = random(12);
  const key = await aesKey(passphrase, kind, deviceId, 'encrypt', subtle);
  const text = pad ? padJson(obj) : JSON.stringify(obj);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aadOf(kind, deviceId) }, key, enc.encode(text)));
  const out = new Uint8Array(4 + 1 + 12 + ct.length);
  out.set(enc.encode(MAGIC), 0);
  out[4] = kind;
  out.set(nonce, 5);
  out.set(ct, 17);
  return out;
}

/**
 * Opens a file of `kind` for `deviceId`. Returns the parsed JSON object, or null for anything that is not
 * a valid file of this kind for this device (unknown magic or kind: ignored without error, per the contract;
 * wrong device, tampering, wrong key: null as well). Never throws on bad content.
 */
export async function openWatchFile(bytes, kind, passphrase, deviceId, { subtle = globalThis.crypto.subtle } = {}) {
  try {
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (b.length < 17 + 16) return null;
    if (dec.decode(b.subarray(0, 4)) !== MAGIC || b[4] !== kind) return null;
    const key = await aesKey(passphrase, kind, deviceId, 'decrypt', subtle);
    const pt = await subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(5, 17), additionalData: aadOf(kind, deviceId) }, key, b.subarray(17));
    const obj = JSON.parse(dec.decode(pt));
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch (e) {
    return null;
  }
}

/** The request plaintext. `prevIssuedAt`: the highest issuedAt this viewer ever wrote (strictly increasing). */
export function buildRequest(nowMs, prevIssuedAt, { random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)), leaseMs = LEASE_MS } = {}) {
  const issuedAt = Math.max(nowMs, (Number.isFinite(prevIssuedAt) ? prevIssuedAt : 0) + 1);
  return { v: 1, kind: 'watch', req: hexOf(random(16)), issuedAt, expiresAt: issuedAt + leaseMs, from: 'viewer' };
}

/* ---------------- lease state machine ----------------
 * state = { active, sessionStart, firstSentAt, lastWriteAt, lastIssuedAt, leaseEnd, reqs[], end }
 * `end` is why a session ended (null while active): 'stopped' | 'no_answer' | 'session_cap' | 'refused' | 'rate_limited'.
 * The functions return a new state plus the action the caller must perform ('write' | 'delete' | null). */

export function newLease() {
  return { active: false, sessionStart: 0, firstSentAt: 0, lastWriteAt: 0, lastIssuedAt: 0, leaseEnd: 0, reqs: [], end: null };
}

/** The owner asks for the position now. Always writes (a user click), but not more often than MIN_WRITE_GAP_MS. */
export function leaseStart(st, nowMs) {
  if (st.active) return { st, action: null };
  if (st.lastWriteAt && nowMs - st.lastWriteAt < MIN_WRITE_GAP_MS) return { st: { ...st }, action: null, tooSoon: true };
  return { st: { ...st, active: true, sessionStart: nowMs, firstSentAt: 0, reqs: [], end: null }, action: 'write' };
}

/** Records a request written by the caller. */
export function leaseWritten(st, nowMs, req) {
  return { ...st, lastWriteAt: nowMs, lastIssuedAt: req.issuedAt, leaseEnd: req.expiresAt, firstSentAt: st.firstSentAt || nowMs, reqs: [...st.reqs, req.req].slice(-50) };
}

/** The owner closes the request (or changes phone, or leaves): delete the file (best effort). */
export function leaseStop(st, reason = 'stopped') {
  if (!st.active) return { st, action: null };
  return { st: { ...st, active: false, end: reason }, action: 'delete' };
}

/** Whether the phone answered one of OUR requests of this session (by the echoed `watch.req`). */
export function answerFor(st, status) {
  const w = status && status.watch;
  if (!w || typeof w !== 'object' || typeof w.req !== 'string' || !st.reqs.includes(w.req)) return null;
  return w;
}

/**
 * What to do now. `answer` = answerFor(...) (or null). Order: give up (refused / rate limited / session
 * cap / no answer after one lease) with a delete, otherwise renew when less than half of the lease is left.
 */
export function leaseTick(st, nowMs, answer) {
  if (!st.active) return { st, action: null };
  if (answer && answer.state === 'refused') return leaseStop(st, 'refused');
  if (answer && answer.state === 'rate_limited') return leaseStop(st, 'rate_limited');
  if (nowMs - st.sessionStart >= SESSION_MAX_MS) return leaseStop(st, 'session_cap');
  const answered = !!(answer && (answer.state === 'active' || answer.answeredAt));
  if (!answered && st.firstSentAt && nowMs - st.firstSentAt >= LEASE_MS) return leaseStop(st, 'no_answer');
  const left = st.leaseEnd - nowMs;
  if (left < RENEW_WHEN_LEFT_MS && nowMs - st.lastWriteAt >= MIN_WRITE_GAP_MS) return { st, action: 'write' };
  return { st, action: null };
}

/**
 * Display state of the request, for the sentence keys (watch_*): one of
 * 'idle' | 'sent' | 'answered' | 'no_answer' | 'refused' | 'rate_limited' | 'expired' | 'stopped'.
 * `answeredAt` (ms) is present for 'answered'.
 */
export function leaseView(st, nowMs, answer) {
  if (st.active) {
    if (answer && (answer.state === 'active' || answer.answeredAt)) return { name: 'answered', answeredAt: answer.answeredAt || null, sentAt: st.firstSentAt, until: st.leaseEnd };
    return { name: 'sent', sentAt: st.firstSentAt, until: st.leaseEnd };
  }
  if (!st.end) return { name: 'idle' };
  if (st.end === 'refused' || st.end === 'rate_limited' || st.end === 'no_answer') return { name: st.end, sentAt: st.firstSentAt };
  if (st.end === 'session_cap') return { name: 'expired', sentAt: st.firstSentAt };
  return { name: nowMs > st.leaseEnd ? 'expired' : 'stopped', sentAt: st.firstSentAt };
}

/** Status files: keep the highest `seq`; a lower one (a replay) is ignored. Returns the status to use. */
export function pickStatus(current, incoming) {
  if (!incoming || typeof incoming !== 'object' || incoming.v !== 1 || incoming.kind !== 'status') return current || null;
  if (!Number.isFinite(incoming.seq) || !Number.isFinite(incoming.at)) return current || null;
  if (current && Number.isFinite(current.seq) && incoming.seq < current.seq) return current;
  return incoming;
}

/** The fresh position of a watch answer, only while `watch.state` is active and the coordinates are sane. */
export function watchFix(status) {
  const w = status && status.watch, f = status && status.fix;
  if (!w || w.state !== 'active' || !f) return null;
  if (![f.t, f.lat, f.lon].every(Number.isFinite) || Math.abs(f.lat) > 90 || Math.abs(f.lon) > 180) return null;
  return { t: f.t, lat: f.lat, lon: f.lon, accM: Number.isFinite(f.accM) ? f.accM : null };
}
