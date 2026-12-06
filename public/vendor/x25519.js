/* Minimal RFC 7748 X25519 (Montgomery ladder, BigInt) for the desktop↔phone pairing.
 * Electron 33 (Chromium 130) has no WebCrypto X25519, so this is vendored.
 * Exposes window.X25519 = { generateKeyPair(), sharedKey(privBytes, peerPubBytes), BASE_POINT }.
 * Keys are raw 32-byte Uint8Arrays, base64 helpers left to the caller. */
(function () {
  'use strict';
  var P = (1n << 255n) - 19n;
  var A24 = 121665n;

  function leToInt(b) {
    var v = 0n;
    for (var i = 31; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
    return v;
  }
  function intToLe(v) {
    var out = new Uint8Array(32);
    for (var i = 0; i < 32; i++) { out[i] = Number(v & 255n); v >>= 8n; }
    return out;
  }
  function modPow(base, exp, m) {
    var result = 1n, b = base % m, e = exp;
    while (e > 0n) {
      if (e & 1n) result = (result * b) % m;
      b = (b * b) % m;
      e >>= 1n;
    }
    return result;
  }
  function cswap(swap, x2, x3) {
    // constant-time-ish swap via mask (BigInt)
    var mask = 0n - swap;
    var t = (x2 ^ x3) & mask;
    return [x2 ^ t, x3 ^ t];
  }

  function x25519(kBytes, uBytes) {
    var k = new Uint8Array(kBytes);
    k[0] &= 248; k[31] &= 127; k[31] |= 64;
    var kInt = leToInt(k);
    var u = new Uint8Array(uBytes);
    u[31] &= 127; // mask top bit per RFC 7748
    var x1 = leToInt(u) % P;
    var x2 = 1n, z2 = 0n, x3 = x1, z3 = 1n, swap = 0n;
    for (var t = 254; t >= 0; t--) {
      var kt = (kInt >> BigInt(t)) & 1n;
      var ns = swap ^ kt;
      var r = cswap(ns, x2, x3); x2 = r[0]; x3 = r[1];
      r = cswap(ns, z2, z3); z2 = r[0]; z3 = r[1];
      swap = kt;
      var A = (x2 + z2) % P;
      var AA = (A * A) % P;
      var B = (x2 - z2 + P) % P;
      var BB = (B * B) % P;
      var E = (AA - BB + P) % P;
      var C = (x3 + z3) % P;
      var D = (x3 - z3 + P) % P;
      var DA = (D * A) % P;
      var CB = (C * B) % P;
      x3 = ((DA + CB) * (DA + CB)) % P;
      z3 = (x1 * (((DA - CB + P) % P) * ((DA - CB + P) % P) % P)) % P;
      x2 = (AA * BB) % P;
      z2 = (E * ((AA + (A24 * E) % P) % P)) % P;
    }
    var r2 = cswap(swap, x2, x3); x2 = r2[0]; x3 = r2[1];
    r2 = cswap(swap, z2, z3); z2 = r2[0]; z3 = r2[1];
    return intToLe((x2 * modPow(z2, P - 2n, P)) % P);
  }

  var BASE = new Uint8Array(32); BASE[0] = 9;

  window.X25519 = {
    BASE_POINT: BASE,
    sharedKey: function (privBytes, peerPubBytes) { return x25519(privBytes, peerPubBytes); },
    generateKeyPair: function () {
      var priv = new Uint8Array(32);
      crypto.getRandomValues(priv);
      return { privateKey: priv, publicKey: x25519(priv, BASE) };
    },
  };
})();
