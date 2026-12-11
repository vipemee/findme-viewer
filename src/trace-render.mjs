/**
 * Draws the trace on a Leaflet layer: lily pads + dashed hop arcs (V-F1 gaps, V-F3 non-GPS style,
 * V-F4 big traces). Leaflet (L) and the map are passed in so the same code runs in the app and in
 * scripts/bench-trace.cjs. Points are { lat, lon, ts, dts, num, f } already sorted by time and
 * already filtered for display (see trace-display.mjs).
 */
import { findGaps, findStillPeriods, gapLabel, stillLabel, simplifyIndices, pointClass, SIMPLIFY_TOLERANCE_M } from './trace-display.mjs';

export const STATIC_MAX_POINTS = 1500;  // up to this many points: draw everything once (no zoom logic)
export const DETAIL_ZOOM = 16;          // from this zoom on: every point of the view, no simplification
export const MAX_PADS_IN_VIEW = 1500;   // pads drawn at once when zoomed out (evenly thinned beyond)

/** Quadratic arc a to b, bulging towards the north (east for a north-south hop), as lat/lon samples. */
export function hopArc(a, b, n) {
  const k = Math.cos(((a[0] + b[0]) / 2) * Math.PI / 180) || 1; // lon degrees to the same scale as lat
  const dx = (b[1] - a[1]) * k, dy = b[0] - a[0];
  const len = Math.hypot(dx, dy);
  if (len === 0) return [a, b];
  let px = -dy / len, py = dx / len;            // unit perpendicular
  if (py < 0 || (py === 0 && px < 0)) { px = -px; py = -py; }
  const h = 0.28 * len;                          // bulge height
  const c = [(a[0] + b[0]) / 2 + py * h, (a[1] + b[1]) / 2 + (px * h) / k];
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, u = 1 - t;
    out.push([u * u * a[0] + 2 * u * t * c[0] + t * t * b[0], u * u * a[1] + 2 * u * t * c[1] + t * t * b[1]]);
  }
  return out;
}

const BUCKETS = 6;

/** Motion of each point: its own movement stamp, else the previous point's. */
export function motionsOf(pts) {
  let prev = 'unknown';
  return pts.map((p) => { const m = p.f.properties?.movement; if (m) prev = m; return prev; });
}

/**
 * o: { style, byMotion, motionColors, onPadClick(p), label(p) -> tooltip text, fmtTime(ms, withDate) (still periods), still:false disables them }
 * Returns { gaps, update() , stats() }.
 */
export function addHopTrace(L, map, layer, pts, o) {
  const n = pts.length;
  const style = o.style;
  const motions = o.byMotion ? motionsOf(pts) : null;
  const idxOf = new Map(pts.map((p, i) => [p, i]));
  const gaps = findGaps(pts);
  // V-F5: still-here periods (a long stay is ONE marker, no pile of pads, no scribble inside)
  const stills = o.still === false ? [] : findStillPeriods(pts);
  const hidePad = new Set();   // points that get no pad (inside or at the ends of a still period)
  const cutBefore = new Set(gaps.map((g) => g.i));
  const skipInside = new Set();
  stills.forEach((s) => {
    for (let k = s.from; k <= s.to; k++) hidePad.add(pts[k]);
    for (let k = s.from + 1; k < s.to; k++) skipInside.add(pts[k]);
    cutBefore.add(s.to);   // the line stops at the first point of the stay and resumes at its last point
  });
  const runs = [];
  {
    let cur = [];
    for (let i = 0; i < n; i++) {
      if (skipInside.has(pts[i])) continue;
      if (cutBefore.has(i) && cur.length) { runs.push(cur); cur = []; }
      cur.push(pts[i]);
    }
    if (cur.length) runs.push(cur);
  }
  const dyn = L.layerGroup().addTo(layer);
  const stat = { vertices: 0, pads: 0, lines: 0 };

  // V-F1: no hop between two points of a gap, a faint long-dash line with its duration on hover
  // (V-F10: and the movement the phone stored after it, with the average speed)
  gaps.forEach((g) => {
    const a = pts[g.i - 1], b = pts[g.i];
    const ll = [[a.lat, a.lon], [b.lat, b.lon]];
    const text = gapLabel(g, a, b);
    L.polyline(ll, { color: '#6b7280', weight: 2, opacity: 0.6, dashArray: '10 8', interactive: false }).addTo(layer);
    L.polyline(ll, { color: '#6b7280', weight: 14, opacity: 0 }).bindTooltip(text, { sticky: true }).addTo(layer);
  });

  stills.forEach((s) => {
    const label = stillLabel(s, o.fmtTime);
    const detail = `${s.count} points` + (s.numFrom ? ` (#${s.numFrom} to #${s.numTo})` : '');
    L.circleMarker([s.lat, s.lon], { radius: 10, color: style.stroke, weight: 3, fillColor: style.pad, fillOpacity: 0.9, opacity: 1 })
      .bindTooltip(`${label}<br>${detail}`, { direction: 'top', offset: [0, -8] })
      .bindPopup(`<b>${label}</b><br>${detail}`)
      .addTo(layer);
  });

  function lineStyle(motion, b) {
    return {
      color: (motions && o.motionColors && o.motionColors[motion]) || style.arc, weight: 3, dashArray: '2 7', lineCap: 'round',
      opacity: 0.3 + 0.7 * (b / (BUCKETS - 1)), interactive: false,
    };
  }

  function drawLines(runPts, samples) {
    const buckets = new Map();
    for (let k = 1; k < runPts.length; k++) {
      const i = idxOf.get(runPts[k]);
      const age = Math.min(BUCKETS - 1, Math.floor(((i - 1) / Math.max(1, n - 1)) * BUCKETS));
      const key = (motions ? motions[i] : '') + '|' + age;
      if (!buckets.has(key)) buckets.set(key, []);
      const arc = hopArc([runPts[k - 1].lat, runPts[k - 1].lon], [runPts[k].lat, runPts[k].lon], samples);
      stat.vertices += arc.length;
      buckets.get(key).push(arc);
    }
    buckets.forEach((lines, key) => {
      const [motion, ageStr] = key.split('|');
      L.polyline(lines, lineStyle(motion, +ageStr)).addTo(dyn);
      stat.lines++;
    });
  }

  const radius = n > 5000 ? 3 : 5;
  function drawPad(p) {
    const i = idxOf.get(p);
    const fade = n > 1 ? i / (n - 1) : 1;
    const c = pointClass(p);
    const odd = c.coarse || c.nonGps;
    const pad = L.circleMarker([p.lat, p.lon], odd
      ? { radius, color: '#6b7280', weight: 1.5, dashArray: '2 2', fillColor: '#ffffff', fillOpacity: 0.15, opacity: 0.8 }
      : { radius, color: style.stroke, weight: 1, fillColor: style.pad, fillOpacity: 0.35 + 0.65 * fade, opacity: 0.4 + 0.6 * fade })
      .bindTooltip(o.label(p), { direction: 'top', offset: [0, -6] });
    if (o.onPadClick) pad.on('click', () => o.onPadClick(p));
    pad.addTo(dyn);
    stat.pads++;
  }

  function render() {
    dyn.clearLayers();
    stat.vertices = 0; stat.pads = 0; stat.lines = 0;
    if (n <= STATIC_MAX_POINTS) {
      runs.forEach((r) => drawLines(r, 10));
      pts.forEach((p) => { if (!hidePad.has(p)) drawPad(p); });
      return;
    }
    const detail = map.getZoom() >= DETAIL_ZOOM;
    const view = map.getBounds().pad(0.25);
    const inView = (p) => view.contains([p.lat, p.lon]);
    const shown = [];   // points that get a pad
    runs.forEach((r) => {
      let use = r;
      if (!detail) use = (r._simp || (r._simp = simplifyIndices(r, SIMPLIFY_TOLERANCE_M).map((k) => r[k])));
      // keep the segments touching the view (a point inside, or its neighbour inside)
      const vis = use.map(inView);
      const part = [];
      for (let k = 0; k < use.length; k++) {
        const touches = vis[k] || (k > 0 && vis[k - 1]) || (k < use.length - 1 && vis[k + 1]);
        if (touches) part.push(use[k]);
        else if (part.length) { drawLines(part.slice(), detail ? 6 : 4); part.length = 0; }
        if (vis[k] && !hidePad.has(use[k])) shown.push(use[k]);
      }
      if (part.length) drawLines(part, detail ? 6 : 4);
    });
    const step = shown.length > MAX_PADS_IN_VIEW ? shown.length / MAX_PADS_IN_VIEW : 1;
    for (let k = 0; k < shown.length; k += step) drawPad(shown[Math.floor(k)]);
  }

  let timer = null;
  const schedule = () => { clearTimeout(timer); timer = setTimeout(render, 80); };
  if (n > STATIC_MAX_POINTS) {
    layer.on('add', () => { map.on('moveend zoomend', schedule); schedule(); });
    layer.on('remove', () => { clearTimeout(timer); map.off('moveend zoomend', schedule); });
  }
  if (n <= STATIC_MAX_POINTS || map.hasLayer(layer)) render();
  return { gaps, stills, update: render, stats: () => ({ ...stat, n, gaps: gaps.length, stills: stills.length }) };
}
