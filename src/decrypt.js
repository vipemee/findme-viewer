/**
 * Decryption in the browser (no data ever leaves the page).
 *
 * keystore.sealed.viewer = "FNDMKEY1" || salt(16) || iv(12) || AES-256-GCM(envelope JSON)
 *   key = PBKDF2-HMAC-SHA256(passphrase, salt, 600,000 iterations, 32 bytes) — WebCrypto.
 *   (Same format as the app's SealedKey; the magic kept its historical value after the rename.)
 * The passphrase is the one the phone handed over at pairing (base64url of 32 random bytes).
 * The decrypted envelope is the plaintext trace exported by the Android app:
 *   { v, kind: "hopmap-trace", exportedAt: "…", baseId?: "…", filtered: [...], raw?: [...] }
 *   (raw is absent since the phone build with F9-3: raw measurements stay on the phone)
 *   (older files: kind "findme-trace", and v1 with a single "features" list).
 */

const MAGIC = 'FNDMKEY1';
const PBKDF2_ITERATIONS = 600000;
const TRACE_KINDS = ['hopmap-trace', 'findme-trace']; // findme-trace: written by the app before its rename

function toU8(x) {
  return x instanceof Uint8Array ? x : new Uint8Array(x);
}

/** Decrypts a sealed trace with the passphrase → parsed JSON envelope. */
export async function unsealKeystore(sealedBytes, passphrase) {
  const buf = toU8(sealedBytes);
  const magic = new TextDecoder().decode(buf.slice(0, 8));
  if (magic !== MAGIC) throw new Error('Unknown sealed file format');
  const salt = buf.slice(8, 24);
  const iv = buf.slice(24, 36);
  const ciphertext = buf.slice(36);

  const keyMaterial = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']);
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  } catch (e) {
    // AES-GCM tag mismatch: this file was sealed for another pairing (another desktop, an
    // older pairing, or the phone unpaired this desktop).
    throw new Error('This trace was sealed for another pairing. Pair this desktop again: HopMap → Settings → “Pair a desktop app…”.');
  }
  const text = new TextDecoder().decode(plain);
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error('Decrypted, but the content is not a trace (old format). Update the phone app and pair again.');
  }
}

/**
 * Returns BOTH histories from the decrypted envelope:
 *  - filtered: the displayed trace (PositionPolicy applied on the app side)
 *  - raw: every measured point, unfiltered (investigation)
 * v1 envelopes (single "features") are returned as both filtered and raw.
 */
export function traceSets(envelope) {
  if (!envelope || !TRACE_KINDS.includes(envelope.kind)) {
    throw new Error('Unknown sealed content (kind=' + (envelope && envelope.kind) + ')');
  }
  if (Array.isArray(envelope.filtered)) {
    // New phones (hopmap F9-3) no longer upload raw: raw = [] and noRaw tells the UI why it is empty.
    const hasRaw = Array.isArray(envelope.raw);
    return { filtered: envelope.filtered, raw: hasRaw ? envelope.raw : [], noRaw: !hasRaw };
  }
  if (Array.isArray(envelope.features)) {
    return { filtered: envelope.features, raw: envelope.features, noRaw: false };
  }
  throw new Error('Unknown sealed content (no trace)');
}
