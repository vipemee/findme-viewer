/**
 * Pure helpers that decide WHAT the map draws from a trace (no DOM, no Leaflet): time order and
 * numbering (V-F2, V-F6), gaps (V-F1), non-GPS / coarse points and the current position (V-F3,
 * F8-4), line simplification (V-F4).
 * A point is { lat, lon, t (epoch ms, 0 when unparseable), f (GeoJSON feature), num? }.
 * Feature properties used: timestamp, accuracy_m, provider (gps|network|fused).
 */

export const GAP_MAX_MS = 10 * 60 * 1000;   // longer than this between two points AND displaced: no line
export const GAP_SAME_PLACE_MIN_M = 100;    // a time hole is a gap only if the points are farther apart than max(accuracies, this) ...
export const GAP_SAME_PLACE_MAX_MS = 12 * 3600 * 1000; // ... or if the hole is longer than this (phone off or dead)
export const STILL_MAX_HOLE_MS = 3 * 3600 * 1000;      // a still period goes on across a same-place hole up to this long
export const GAP_MAX_SPEED_MPS = 55;        // ~200 km/h: faster is not a real movement ...
export const GAP_MIN_DIST_M = 200;          // ... unless it is only GPS jitter over a short distance
export const COARSE_ACCURACY_M = 100;       // accuracy above this: coarse, never a position
export const SIMPLIFY_TOLERANCE_M = 10;

const R = 6371000;
const rad = Math.PI / 180;

export function distM(a, b) {
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Stable sort by time (equal times keep their input order). Unparseable times (t = 0) come first, as before. */
export function sortByTime(pts) {
  return pts.map((p, i) => [p, i]).sort((x, y) => (x[0].t - y[0].t) || (x[1] - y[1])).map((x) => x[0]);
}

/** V-F6: 1-based number of each point in the time-sorted trace, same as the phone. Mutates p.num. */
export function numberPoints(sortedPts) {
  sortedPts.forEach((p, i) => { p.num = i + 1; });
  return sortedPts;
}

/** Point class: coarse = accuracy above COARSE_ACCURACY_M; nonGps = provider network or fused (absent provider = old data, treated as GPS). */
export function pointClass(p) {
  const props = (p && p.f && p.f.properties) || {};
  const acc = props.accuracy_m;
  const prov = typeof props.provider === 'string' ? props.provider.toLowerCase() : '';
  return {
    coarse: typeof acc === 'number' && acc > COARSE_ACCURACY_M,
    nonGps: prov === 'network' || prov === 'fused',
  };
}

/** True when the point is part of the default display (a GPS point with usable accuracy). */
export function isDefinitive(p) {
  const c = pointClass(p);
  return !c.coarse && !c.nonGps;
}

/** Points to draw: all of them with showAll, else only definitive ones. The numbers (p.num) are untouched. */
export function drawnPoints(pts, showAll) {
  return showAll ? pts : pts.filter(isDefinitive);
}

/**
 * V-F1: boundaries where no line must be drawn. Returns [{ i, dtMs, distM, reason }] meaning
 * "between pts[i-1] and pts[i]"; reason is 'time' (longer than maxMs) or 'speed' (implausible).
 */
export function findGaps(pts, opts = {}) {
  const maxMs = opts.maxMs ?? GAP_MAX_MS, maxSpeed = opts.maxSpeedMps ?? GAP_MAX_SPEED_MPS, minDist = opts.minDistM ?? GAP_MIN_DIST_M;
  const sp = opts.samePlaceM ?? GAP_SAME_PLACE_MIN_M, longMs = opts.samePlaceMaxMs ?? GAP_SAME_PLACE_MAX_MS;
  const gaps = [];
  for (let i = 1; i < pts.length; i++) {
    const dt = pts[i].t - pts[i - 1].t;
    const d = distM(pts[i - 1], pts[i]);
    if (dt > maxMs) {
      // V-F5 relaxed: the phone records only every 15 to 30 min while stopped; a hole between two points at the
      // same place (within max(accuracies, 100 m)) is normal, not a gap, unless it is very long
      const same = d <= Math.max(accOf(pts[i - 1]), accOf(pts[i]), sp);
      if (!same || dt > longMs) gaps.push({ i, dtMs: dt, distM: d, reason: 'time' });
    }
    else if (d > minDist && d / Math.max(dt, 1000) * 1000 > maxSpeed) gaps.push({ i, dtMs: dt, distM: d, reason: 'speed' });
  }
  return gaps;
}

/** V-F10: movement the phone stored on the point after a gap (only known words are ever shown). */
export function gapMovement(b) {
  const m = b && b.f && b.f.properties && b.f.properties.gap_movement;
  const s = typeof m === 'string' ? m.toLowerCase() : '';
  return s === 'vehicle' || s === 'walking' ? s : '';
}

/**
 * V-F1 + V-F10: hover text of a gap g (an item of findGaps) between a = pts[g.i-1] and b = pts[g.i].
 * "No data for 13 min, vehicle, about 60 km/h average (13.2 km between #812 and #813)"; without the
 * phone's gap_movement: "No data for 13 min (13.2 km between #812 and #813)".
 */
export function gapLabel(g, a, b) {
  const km = g.distM >= 1000 ? (g.distM / 1000).toFixed(1) + ' km' : Math.round(g.distM) + ' m';
  const mv = gapMovement(b);
  let avg = '';
  if (mv && g.dtMs > 0 && g.distM > 0) {
    const kmh = Math.round(g.distM / g.dtMs * 3600);   // m/ms * 3.6e6 / 1000
    avg = `, about ${kmh} km/h average`;
  }
  return `No data for ${fmtDuration(g.dtMs)}${mv ? ', ' + mv : ''}${avg} (${km} between #${a.num} and #${b.num})` +
    (g.reason === 'speed' ? ', implausible speed' : '');
}

export const STILL_MIN_MS = 20 * 60 * 1000;   // a stay shorter than this is not collapsed
export const STILL_MIN_RADIUS_M = 30;         // radius = max(accuracy, this) ...
export const STILL_MAX_RADIUS_M = COARSE_ACCURACY_M; // ... never more than a coarse fix

function accOf(p) {
  const a = p && p.f && p.f.properties && p.f.properties.accuracy_m;
  return typeof a === 'number' && a > 0 ? a : 0;
}

/**
 * V-F5: "still here" periods in pts (sorted by time, the points that are DISPLAYED: hidden non-GPS or
 * coarse points must be filtered out before). A period = consecutive points that all lie within
 * max(accuracy, 30 m) (the larger accuracy of the first point and the tested one, capped at 100 m) of the
 * first point, with no hole longer than 3 h between two of them (a same-place hole up to 3 h keeps the stay going), lasting at least minMs (20 min).
 * Returns [{ from, to (indices in pts, inclusive), count, t0, t1 (epoch ms), lat, lon (centroid), numFrom, numTo }].
 * Greedy and linear in practice: a failed start restarts at the next point.
 */
export function findStillPeriods(pts, opts = {}) {
  const minMs = opts.minMs ?? STILL_MIN_MS, minR = opts.minRadiusM ?? STILL_MIN_RADIUS_M, maxR = opts.maxRadiusM ?? STILL_MAX_RADIUS_M;
  const gapMs = opts.gapMs ?? STILL_MAX_HOLE_MS;
  const n = pts.length, out = [];
  let i = 0;
  while (i < n) {
    const a = pts[i];
    const ka = Math.cos(a.lat * rad) * R * rad, ky = R * rad, accA = accOf(a);
    let j = i;
    while (j + 1 < n) {
      const q = pts[j + 1];
      if (q.t - pts[j].t > gapMs) break;
      const dx = (q.lon - a.lon) * ka, dy = (q.lat - a.lat) * ky;
      const r = Math.min(maxR, Math.max(minR, accA, accOf(q)));
      if (dx * dx + dy * dy > r * r) break;
      j++;
    }
    if (j > i && pts[j].t - a.t >= minMs) {
      let sl = 0, so = 0;
      for (let k = i; k <= j; k++) { sl += pts[k].lat; so += pts[k].lon; }
      const c = j - i + 1;
      let lo = Infinity, hi = -Infinity;
      for (let k = i; k <= j; k++) { const v = pts[k].num; if (typeof v === 'number') { if (v < lo) lo = v; if (v > hi) hi = v; } }
      out.push({ from: i, to: j, count: c, t0: a.t, t1: pts[j].t, lat: sl / c, lon: so / c, numFrom: lo === Infinity ? 0 : lo, numTo: hi === -Infinity ? 0 : hi });
      i = j + 1;
    } else i++;
  }
  return out;
}

/** "here from 02:10 to 06:40 (4 h 30 min)"; fmt(ms, withDate) formats a clock time (the date is added when the period spans days). */
export function stillLabel(s, fmt) {
  const f = fmt || ((ms, withDate) => {
    const d = new Date(ms), p2 = (x) => String(x).padStart(2, '0');
    return (withDate ? `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ` : '') + `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  });
  const d0 = new Date(s.t0), d1 = new Date(s.t1);
  const multi = d0.toDateString() !== d1.toDateString();
  return `here from ${f(s.t0, multi)} to ${f(s.t1, multi)} (${fmtDuration(s.t1 - s.t0)})`;
}

/** Splits pts into runs of consecutive points that are joined by a line (gaps are the cuts). */
export function splitAtGaps(pts, gaps) {
  const cuts = new Set(gaps.map((g) => g.i));
  const runs = [];
  let cur = [];
  pts.forEach((p, i) => {
    if (cuts.has(i) && cur.length) { runs.push(cur); cur = []; }
    cur.push(p);
  });
  if (cur.length) runs.push(cur);
  return runs;
}

/** "1 h 12 min" / "14 min" / "45 s" */
export function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  if (h < 48) return r ? `${h} h ${r} min` : `${h} h`;
  return `${Math.round(h / 24)} days`;
}

/**
 * V-F3 / F8-4: the position to show as "current": the latest point of the display (same filter as
 * drawnPoints) with a usable accuracy. A newer but worse fix is never promoted: it is reported in
 * `newerIgnored`. When nothing qualifies, falls back to the very last point (never an empty display).
 */
export function currentPosition(sortedPts, showAll) {
  for (let i = sortedPts.length - 1; i >= 0; i--) {
    const p = sortedPts[i];
    const c = pointClass(p);
    if (c.coarse) continue;
    if (!showAll && c.nonGps) continue;
    return { point: p, index: i, newerIgnored: i < sortedPts.length - 1 ? sortedPts[sortedPts.length - 1] : null };
  }
  const last = sortedPts[sortedPts.length - 1] || null;
  return { point: last, index: sortedPts.length - 1, newerIgnored: null };
}

/**
 * V-F4: Douglas-Peucker on one run of points, tolerance in metres (local equirectangular projection).
 * Returns the sorted indices to keep; the first and last point are always kept. Iterative (no deep recursion).
 */
export function simplifyIndices(pts, tolM = SIMPLIFY_TOLERANCE_M) {
  const n = pts.length;
  if (n <= 2) return pts.map((_, i) => i);
  const lat0 = pts[0].lat;
  const kx = Math.cos(lat0 * rad) * R * rad, ky = R * rad;
  const xs = new Float64Array(n), ys = new Float64Array(n);
  for (let i = 0; i < n; i++) { xs[i] = pts[i].lon * kx; ys[i] = pts[i].lat * ky; }
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [0, n - 1];
  while (stack.length) {
    const b = stack.pop(), a = stack.pop();
    if (b <= a + 1) continue;
    const dx = xs[b] - xs[a], dy = ys[b] - ys[a];
    const len2 = dx * dx + dy * dy;
    let maxD = -1, idx = -1;
    for (let i = a + 1; i < b; i++) {
      let d;
      if (len2 === 0) d = Math.hypot(xs[i] - xs[a], ys[i] - ys[a]);
      else {
        let t = ((xs[i] - xs[a]) * dx + (ys[i] - ys[a]) * dy) / len2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        d = Math.hypot(xs[i] - (xs[a] + t * dx), ys[i] - (ys[a] + t * dy));
      }
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tolM) { keep[idx] = 1; stack.push(a, idx, idx, b); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(i);
  return out;
}
