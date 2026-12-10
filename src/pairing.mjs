/**
 * Desktop ↔ phone pairing, protocol v2, viewer side.
 * Spec: HopMap repo, docs/PAIRING-V2.md (the phone implementation, Pairing.kt, is the contract).
 *
 *   1. The viewer makes an ephemeral X25519 key `vk`, a 128-bit secret `s`, a 16-byte id and an
 *      expiry, and shows them in a QR code. The QR goes to the phone camera only: the WebDAV
 *      server never sees `vk` or `s`.
 *   2. The phone answers with HopMap/pairing/<id>.resp.json = { v: 2, pk, nonce, ct, createdAt },
 *      where ct = AES-256-GCM(K_enc, P, aad = transcript hash) and P is the fresh viewer passphrase.
 *   3. Both screens show the same 6-digit SAS. The phone seals keystore.sealed.viewer with P only
 *      after the user confirmed the codes match.
 *
 * Nothing in this module logs or stores anything. The caller must keep the session in memory only
 * and drop it when pairing ends.
 */


const enc = new TextEncoder();
const LABEL = enc.encode('HopMap-pair-v2');
const LABEL_KEYS = enc.encode('HopMap-pair-v2 keys');
const LABEL_SAS = enc.encode('HopMap-pair-v2 sas');

export const QR_PREFIX = 'hopmap-pair:v2?';
export const PAIRING_FOLDER = 'pairing';
export const VIEWER_SEALED_NAME = 'keystore.sealed.viewer';

/* ---------- encodings ---------- */

export function hex(b) {
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export function unhex(h) {
  if (!/^([0-9a-f]{2})*$/i.test(h)) throw new Error('bad hex');
  return Uint8Array.from(h.match(/../g) || [], (x) => parseInt(x, 16));
}

export function b64(b) {
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

export function unb64(s) {
  return Uint8Array.from(atob(String(s)), (c) => c.charCodeAt(0));
}

/** base64url without padding (QR fields, SealedKey passphrase). */
export function b64u(b) {
  return b64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(s) {
  return unb64(String(s).replace(/-/g, '+').replace(/_/g, '/'));
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function be64(v) {
  const out = new Uint8Array(8);
  let x = BigInt(v);
  for (let i = 7; i >= 0; i--) { out[i] = Number(x & 255n); x >>= 8n; }
  return out;
}

/* ---------- X25519 (native WebCrypto, raw 32-byte keys on the wire as before) ---------- */

// RFC 8410 PrivateKeyInfo prefix for a raw X25519 private key.
const PKCS8_X25519 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);

function importPriv(priv, subtle) {
  if (!priv || priv.length !== 32) throw new Error('X25519: keys must be 32 bytes');
  return subtle.importKey('pkcs8', concat(PKCS8_X25519, priv), { name: 'X25519' }, true, ['deriveBits']);
}

/** Public key (32 bytes) of a raw private key. */
export async function x25519Public(priv, subtle = globalThis.crypto.subtle) {
  const jwk = await subtle.exportKey('jwk', await importPriv(priv, subtle));
  return unb64u(jwk.x);
}

/** Shared secret (32 bytes). An all-zero result (low-order peer key) is refused (§6). */
export async function x25519(priv, pub, subtle = globalThis.crypto.subtle) {
  if (!pub || pub.length !== 32) throw new Error('X25519: keys must be 32 bytes');
  let bits;
  try {
    const peer = await subtle.importKey('raw', pub, { name: 'X25519' }, true, []);
    bits = new Uint8Array(await subtle.deriveBits({ name: 'X25519', public: peer }, await importPriv(priv, subtle), 256));
  } catch (e) {
    throw new Error('Pairing failed: low-order or invalid public key');
  }
  if (bits.every((b) => b === 0)) throw new Error('Pairing failed: low-order public key');
  return bits;
}

/* ---------- session ---------- */

/**
 * A pairing session. Random by default; tests pass fixed values to reproduce the §13 vectors.
 * Returns { id, idHex, vkPriv, vk, s, exp, qr }.
 */
export async function newSession({ nowSec, ttlSec = 600, vkPriv, id, s, exp, cryptoImpl = globalThis.crypto } = {}) {
  const rnd = (n) => cryptoImpl.getRandomValues(new Uint8Array(n));
  const sess = {
    vkPriv: vkPriv || rnd(32),
    id: id || rnd(16),
    s: s || rnd(16),
    exp: exp != null ? exp : Math.floor((nowSec != null ? nowSec : Date.now() / 1000)) + ttlSec,
  };
  sess.vk = await x25519Public(sess.vkPriv);
  sess.idHex = hex(sess.id);
  sess.qr = `${QR_PREFIX}id=${sess.idHex}&vk=${b64u(sess.vk)}&s=${b64u(sess.s)}&exp=${sess.exp}`;
  return sess;
}

/** Overwrites the session secrets (call when pairing ends, success or not). */
export function wipeSession(sess) {
  if (!sess) return;
  for (const k of ['vkPriv', 's']) if (sess[k]) sess[k].fill(0);
  sess.qr = '';
}

/** Response file path relative to the WebDAV root folder (HopMap/). */
export function responsePath(root, sess) {
  return `${root}/${PAIRING_FOLDER}/${sess.idHex}.resp.json`;
}

/* ---------- key schedule (§6, §8) ---------- */

/** th = SHA-256("HopMap-pair-v2" || id || vk || pk || be64(exp)). */
export async function transcriptHash(sess, pk, subtle = globalThis.crypto.subtle) {
  return new Uint8Array(await subtle.digest('SHA-256', concat(LABEL, sess.id, sess.vk, pk, be64(sess.exp))));
}

/** HKDF-SHA256(ikm = shared, salt = s, info = "HopMap-pair-v2 keys" || th, 64) → { kEnc, kSas }. */
export async function deriveKeys(shared, s, th, subtle = globalThis.crypto.subtle) {
  const ikm = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
  const okm = new Uint8Array(await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: s, info: concat(LABEL_KEYS, th) }, ikm, 512));
  return { kEnc: okm.slice(0, 32), kSas: okm.slice(32, 64) };
}

/** SAS = be32(HMAC-SHA256(K_sas, "HopMap-pair-v2 sas")[0..4)) mod 1 000 000, shown "123 456". */
export async function sasOf(kSas, subtle = globalThis.crypto.subtle) {
  const key = await subtle.importKey('raw', kSas, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const h = new Uint8Array(await subtle.sign('HMAC', key, LABEL_SAS));
  const v = ((h[0] << 24) >>> 0) + (h[1] << 16) + (h[2] << 8) + h[3];
  const n = String(v % 1000000).padStart(6, '0');
  return n.slice(0, 3) + ' ' + n.slice(3);
}

/** SealedKey passphrase derived from P: base64url without padding (43 characters). */
export function passphraseOf(p) {
  return b64u(p);
}

/**
 * Opens the phone's response (§7): checks the shape, derives the keys, decrypts P with the
 * transcript as AAD. Throws "Pairing failed" on any mismatch: the caller never retries with
 * another file.
 * Returns { p, sas, passphrase }.
 */
export async function openResponse(sess, resp, subtle = globalThis.crypto.subtle) {
  if (!resp || resp.v !== 2) throw new Error('Pairing failed: the phone answered with an unsupported version. Update both apps and try again.');
  let pk, nonce, ct;
  try {
    pk = unb64(resp.pk); nonce = unb64(resp.nonce); ct = unb64(resp.ct);
  } catch (e) {
    throw new Error('Pairing failed: malformed answer from the phone. Try again.');
  }
  if (pk.length !== 32 || nonce.length !== 12 || ct.length !== 32 + 16) {
    throw new Error('Pairing failed: malformed answer from the phone. Try again.');
  }
  const th = await transcriptHash(sess, pk, subtle);
  const { kEnc, kSas } = await deriveKeys(await x25519(sess.vkPriv, pk, subtle), sess.s, th, subtle);
  const aes = await subtle.importKey('raw', kEnc, 'AES-GCM', false, ['decrypt']);
  let p;
  try {
    p = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: th, tagLength: 128 }, aes, ct));
  } catch (e) {
    throw new Error('Pairing failed: the answer does not match this QR code (tampered or from another session). Try again.');
  }
  kEnc.fill(0);
  const sas = await sasOf(kSas, subtle);
  kSas.fill(0);
  return { p, sas, passphrase: passphraseOf(p) };
}
