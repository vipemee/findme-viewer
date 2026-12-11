/**
 * V-F8: pure helpers for the new upload layout (hopmap docs/UPLOAD-LAYOUT.md, sections 1, 5, 7).
 * No DOM, no network, no crypto: the caller downloads and unseals, these decide what to read
 * and how to merge.
 *
 *  - the base envelope (keystore.sealed.viewer) may carry `baseId`; it never carries `raw` any more
 *  - viewer-delta/<baseId>-<seq 6 digits>.sealed hold the new filtered points since the previous delta
 *  - a delta of another baseId is ignored; names are immutable, so a name is a cache key;
 *    seq gaps and late deltas are tolerated (the merge is by properties.timestamp, not by seq)
 */

export const DELTA_DIR = 'viewer-delta';
export const DELTA_KIND = 'hopmap-trace-delta';
export const NO_RAW_MESSAGE = 'Raw measurements stay on the phone: this phone no longer uploads them, so there is nothing to show in the raw view.';

/** "<baseId>-<seq>.sealed" -> { baseId, seq } or null (any other name is ignored). */
export function parseDeltaName(name) {
  const m = /^(\d+)-(\d+)\.sealed$/.exec(String(name || ''));
  return m ? { baseId: m[1], seq: parseInt(m[2], 10) } : null;
}

/** The delta files (tree nodes of the viewer-delta folder of a store) that belong to this base, by seq. */
export function deltaFilesFor(storeNode, baseId) {
  if (baseId == null || !storeNode) return [];
  const dir = (storeNode.children || []).find((c) => c.type === 'dir' && c.name === DELTA_DIR);
  if (!dir) return [];
  return (dir.children || [])
    .filter((c) => c.type === 'file')
    .map((c) => ({ node: c, id: parseDeltaName(c.name) }))
    .filter((x) => x.id && x.id.baseId === String(baseId))
    .sort((a, b) => a.id.seq - b.id.seq)
    .map((x) => x.node);
}

/** A decrypted delta envelope is usable for this base? Returns its filtered list, else null. */
export function deltaFeatures(env, baseId) {
  if (!env || env.kind !== DELTA_KIND || !Array.isArray(env.filtered)) return null;
  if (String(env.baseId) !== String(baseId)) return null;
  return env.filtered;
}

/** Epoch ms of a GeoJSON feature (properties.timestamp: number or ISO string), NaN when unusable. */
export function featureTime(f) {
  const raw = f && f.properties && f.properties.timestamp;
  return typeof raw === 'number' ? raw : Date.parse(raw || '');
}

/**
 * Union of feature lists keyed by properties.timestamp (a point present twice keeps its FIRST copy:
 * the base wins over a later delta), sorted by time. Features without a usable timestamp are kept
 * as they come (cannot be deduplicated).
 */
export function mergeFeatures(...lists) {
  const seen = new Set();
  const dated = [];
  const undated = [];
  for (const list of lists) {
    for (const f of list || []) {
      if (!f || typeof f !== 'object') continue;
      const t = featureTime(f);
      if (!Number.isFinite(t)) { undated.push(f); continue; }
      if (seen.has(t)) continue;
      seen.add(t);
      dated.push({ t, f });
    }
  }
  dated.sort((a, b) => a.t - b.t); // stable
  return dated.map((x) => x.f).concat(undated);
}

/**
 * Sets for display from the base sets and the decrypted deltas (list of filtered arrays).
 * `noRaw` is true when the phone does not send raw measurements (nothing to show in the raw view).
 */
export function combineSets(baseSets, deltaLists) {
  return {
    filtered: deltaLists && deltaLists.length ? mergeFeatures(baseSets.filtered, ...deltaLists) : baseSets.filtered,
    raw: baseSets.raw || [],
    noRaw: !!baseSets.noRaw,
  };
}

const MIN_STALE_MS = 30 * 60000;   // never call anything stale before 30 minutes
const OLD_BASE_STALE_MS = 6 * 3600000;   // old layout: the base was re-sealed every hour
const NEW_BASE_STALE_MS = 26 * 3600000;  // new layout: the base is re-sealed once a day (24 h + margin)

/**
 * V-F8 (4): from when is the viewer copy worth a warning? The phone uploads at most once per slot
 * (5 min, 15 min at night) and not at all while nothing is new, so an old copy is NOT "phone dead".
 * declaredIntervalMs: the upload interval when the phone declares one (not in the contract yet: absent
 * today), else a generous default. With deltas the newest update is a delta (fromDelta): the 6 h limit applies again,
 * so a phone that really stopped is not hidden for a day; a base alone (new layout) is up to a day old by design.
 */
export function staleLimitMs({ hasBaseId = false, fromDelta = false, declaredIntervalMs = null } = {}) {
  const base = hasBaseId && !fromDelta ? NEW_BASE_STALE_MS : OLD_BASE_STALE_MS;
  const declared = Number.isFinite(declaredIntervalMs) && declaredIntervalMs > 0 ? declaredIntervalMs * 3 : 0;
  return Math.max(MIN_STALE_MS, declared, base);
}

/** Wording of the freshness of the viewer copy. lastUpdateMs = newest of base / delta exportedAt. */
export function freshnessWarning({ lastUpdateMs, nowMs, hasBaseId = false, fromDelta = false, declaredIntervalMs = null }) {
  if (!Number.isFinite(lastUpdateMs)) return '';
  const age = nowMs - lastUpdateMs;
  if (age <= staleLimitMs({ hasBaseId, fromDelta, declaredIntervalMs })) return '';
  const h = Math.round(age / 3600000);
  return ` ⚠ last update from the phone ${h} h ago (the phone only uploads when it has something new, so it may simply be idle or offline)`;
}
