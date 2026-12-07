/**
 * Minimal RFC 7748 X25519 (Montgomery ladder over BigInt), for desktop ↔ phone pairing v2.
 *
 * Electron 33 (Chromium 130) has no WebCrypto X25519, so the function is implemented here.
 * Keys are raw 32-byte Uint8Arrays. The pairing keys are ephemeral and used once, so the
 * BigInt timing (not constant-time) leaks nothing reusable.
 *
 * Checked against RFC 7748 §6.1 and the PAIRING-V2.md §13 vectors (test/pairing-v2.test.js).
 */

const P = (1n << 255n) - 19n;
const A24 = 121665n;

function leToInt(b) {
  let v = 0n;
  for (let i = 31; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
  return v;
}

function intToLe(v) {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) { out[i] = Number(v & 255n); v >>= 8n; }
  return out;
}

function modPow(base, exp, m) {
  let result = 1n, b = base % m, e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return result;
}

function cswap(swap, a, b) {
  const mask = 0n - swap;
  const t = (a ^ b) & mask;
  return [a ^ t, b ^ t];
}

function ladder(kBytes, uBytes) {
  if (kBytes.length !== 32 || uBytes.length !== 32) throw new Error('X25519: keys must be 32 bytes');
  const k = new Uint8Array(kBytes);
  k[0] &= 248; k[31] &= 127; k[31] |= 64;
  const kInt = leToInt(k);
  const u = new Uint8Array(uBytes);
  u[31] &= 127; // RFC 7748: mask the top bit of the u-coordinate
  const x1 = leToInt(u) % P;
  let x2 = 1n, z2 = 0n, x3 = x1, z3 = 1n, swap = 0n;
  for (let t = 254; t >= 0; t--) {
    const kt = (kInt >> BigInt(t)) & 1n;
    const ns = swap ^ kt;
    [x2, x3] = cswap(ns, x2, x3);
    [z2, z3] = cswap(ns, z2, z3);
    swap = kt;
    const A = (x2 + z2) % P;
    const AA = (A * A) % P;
    const B = (x2 - z2 + P) % P;
    const BB = (B * B) % P;
    const E = (AA - BB + P) % P;
    const C = (x3 + z3) % P;
    const D = (x3 - z3 + P) % P;
    const DA = (D * A) % P;
    const CB = (C * B) % P;
    x3 = ((DA + CB) * (DA + CB)) % P;
    const diff = (DA - CB + P) % P;
    z3 = (x1 * ((diff * diff) % P)) % P;
    x2 = (AA * BB) % P;
    z2 = (E * ((AA + (A24 * E) % P) % P)) % P;
  }
  [x2, x3] = cswap(swap, x2, x3);
  [z2, z3] = cswap(swap, z2, z3);
  return intToLe((x2 * modPow(z2, P - 2n, P)) % P);
}

export const BASE_POINT = (() => { const b = new Uint8Array(32); b[0] = 9; return b; })();

/** X25519(priv, peerPub). Refuses an all-zero result (low-order peer key, PAIRING-V2 §6). */
export function x25519(priv, peerPub) {
  const out = ladder(priv, peerPub);
  if (out.every((b) => b === 0)) throw new Error('X25519: low-order public key refused');
  return out;
}

/** Public key of a raw 32-byte private scalar. */
export function x25519Public(priv) {
  return ladder(priv, BASE_POINT);
}
