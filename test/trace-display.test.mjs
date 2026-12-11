import assert from 'assert';
import {
  sortByTime, numberPoints, findGaps, splitAtGaps, pointClass, drawnPoints, currentPosition,
  simplifyIndices, fmtDuration, distM, gapLabel, findStillPeriods, stillLabel,
} from '../src/trace-display.mjs';

// Synthetic points only (no real data). 0.001 deg of latitude is about 111 m.
const T0 = Date.parse('2026-01-01T08:00:00Z');
const P = (min, lat, lon, props = {}) => ({ lat, lon, t: T0 + min * 60000, f: { properties: { accuracy_m: 8, provider: 'gps', ...props } } });

// V-F2: ordering is by time, stable for equal times; numbering is 1-based
{
  const a = P(5, 1, 1), b = P(1, 1, 1), c = P(5, 2, 2), d = P(3, 1, 1);
  const s = sortByTime([a, b, c, d]);
  assert.deepStrictEqual(s, [b, d, a, c]);
  numberPoints(s);
  assert.deepStrictEqual(s.map((p) => p.num), [1, 2, 3, 4]);
  // a drawing filter or a date range never renumbers
  const sub = s.filter((p) => p !== d);
  assert.deepStrictEqual(sub.map((p) => p.num), [1, 3, 4]);
  // out-of-order input (zigzag) becomes monotonic in time
  const zig = [P(0, 0, 0), P(2, 0, 0.001), P(1, 0, 0.0005), P(3, 0, 0.0015)];
  const sz = sortByTime(zig);
  for (let i = 1; i < sz.length; i++) assert.ok(sz[i].t >= sz[i - 1].t);
}

// V-F1: gaps
{
  // 13 km in 20 min, no points between (train ride): time gap
  const train = [P(0, 48.0, 2.0), P(1, 48.0, 2.001), P(21, 48.1, 2.2), P(22, 48.1, 2.201)];
  const g = findGaps(train);
  assert.strictEqual(g.length, 1);
  assert.strictEqual(g[0].i, 2);
  assert.strictEqual(g[0].reason, 'time');
  assert.strictEqual(g[0].dtMs, 20 * 60000);
  const runs = splitAtGaps(train, g);
  assert.deepStrictEqual(runs.map((r) => r.length), [2, 2]);
  // exactly 10 min is NOT a gap, 10 min + 1 s is
  assert.strictEqual(findGaps([P(0, 1, 1), P(10, 1, 1)]).length, 0);
  assert.strictEqual(findGaps([{ ...P(0, 1, 1) }, { ...P(10, 1.002, 1), t: T0 + 600001 }]).length, 1); // 220 m away: displaced
  assert.strictEqual(findGaps([{ ...P(0, 1, 1) }, { ...P(10, 1, 1), t: T0 + 600001 }]).length, 0); // same place: not a gap
  // implausible speed within 10 min: 5 km in 30 s (167 m/s)
  const jump = [P(0, 1, 1), { ...P(0, 1.045, 1), t: T0 + 30000 }];
  const gj = findGaps(jump);
  assert.strictEqual(gj.length, 1);
  assert.strictEqual(gj[0].reason, 'speed');
  // a normal car (25 m/s) is not a gap; small jitter (100 m in 1 s) is not a gap either
  assert.strictEqual(findGaps([P(0, 1, 1), { ...P(0, 1.0135, 1), t: T0 + 60000 }]).length, 0); // ~1.5 km/min
  assert.strictEqual(findGaps([P(0, 1, 1), { ...P(0, 1.0009, 1), t: T0 + 1000 }]).length, 0);
  assert.strictEqual(findGaps([]).length, 0);
  assert.strictEqual(splitAtGaps([], []).length, 0);
  assert.strictEqual(fmtDuration(20 * 60000), '20 min');
  assert.strictEqual(fmtDuration(80 * 60000), '1 h 20 min');
  assert.strictEqual(fmtDuration(45000), '45 s');
}

// V-F3: classes, hidden by default, current position
{
  const gps = P(0, 1, 1), net = P(1, 1, 1, { provider: 'network', accuracy_m: 50 }), fus = P(2, 1, 1, { provider: 'fused' });
  const coarse = P(3, 1, 1, { accuracy_m: 500 }), old = P(4, 1, 1, { provider: undefined, accuracy_m: undefined });
  assert.deepStrictEqual(pointClass(gps), { coarse: false, nonGps: false });
  assert.strictEqual(pointClass(net).nonGps, true);
  assert.strictEqual(pointClass(fus).nonGps, true);
  assert.strictEqual(pointClass(coarse).coarse, true);
  assert.deepStrictEqual(pointClass(old), { coarse: false, nonGps: false }); // old data without provider
  const all = [gps, net, fus, coarse, old];
  assert.deepStrictEqual(drawnPoints(all, false), [gps, old]);
  assert.strictEqual(drawnPoints(all, true).length, 5);
  // F8-4: a newer, worse fix never becomes the current position
  const cur = currentPosition([gps, net, coarse], false);
  assert.strictEqual(cur.point, gps);
  assert.strictEqual(cur.newerIgnored, coarse);
  // coarse is never current even when non-GPS are shown; a non-GPS good one is, when shown
  assert.strictEqual(currentPosition([gps, net, coarse], true).point, net);
  assert.strictEqual(currentPosition([gps, net], false).point, gps);
  // nothing qualifies: fall back to the last point rather than nothing
  assert.strictEqual(currentPosition([coarse], false).point, coarse);
  assert.strictEqual(currentPosition([], false).point, null);
  // the last point is fine: nothing ignored
  assert.strictEqual(currentPosition([net, gps], false).newerIgnored, null);
}

// V-F4: simplification keeps endpoints and shape
{
  // straight line of 1000 points: only the endpoints remain
  const line = Array.from({ length: 1000 }, (_, i) => ({ lat: 48 + i * 1e-5, lon: 2 }));
  assert.deepStrictEqual(simplifyIndices(line, 10), [0, 999]);
  // an L shape: the corner is kept, and every dropped point is within the tolerance of the result
  const L = [];
  for (let i = 0; i <= 200; i++) L.push({ lat: 48 + i * 1e-4, lon: 2 + (i % 2) * 2e-6 }); // north, tiny noise
  for (let i = 1; i <= 200; i++) L.push({ lat: 48.02, lon: 2 + i * 1e-4 });               // then east
  const k = simplifyIndices(L, 10);
  assert.strictEqual(k[0], 0);
  assert.strictEqual(k[k.length - 1], L.length - 1);
  assert.ok(k.includes(200), 'corner kept');
  assert.ok(k.length < 10, 'strongly reduced: ' + k.length);
  // max deviation of the dropped points from the simplified polyline <= tolerance (plus projection slack)
  const kept = k.map((i) => L[i]);
  for (let i = 0; i < L.length; i++) {
    let best = Infinity;
    for (let j = 1; j < kept.length; j++) {
      const a = kept[j - 1], b = kept[j];
      for (let s = 0; s <= 4000; s++) { const q = { lat: a.lat + (b.lat - a.lat) * s / 4000, lon: a.lon + (b.lon - a.lon) * s / 4000 }; best = Math.min(best, distM(L[i], q)); }
    }
    assert.ok(best < 10 + 3, `point ${i} deviates ${best.toFixed(1)} m`);
  }
  // a detour bigger than the tolerance is kept; the same detour is dropped with a larger tolerance
  const D = [{ lat: 48, lon: 2 }, { lat: 48.0005, lon: 2.0005 }, { lat: 48.001, lon: 2 }];
  assert.deepStrictEqual(simplifyIndices(D, 10), [0, 1, 2]);
  assert.deepStrictEqual(simplifyIndices(D, 100), [0, 2]);
  // degenerate input
  assert.deepStrictEqual(simplifyIndices([], 10), []);
  assert.deepStrictEqual(simplifyIndices([{ lat: 1, lon: 1 }], 10), [0]);
  assert.deepStrictEqual(simplifyIndices([{ lat: 1, lon: 1 }, { lat: 1, lon: 1 }, { lat: 1, lon: 1 }], 10), [0, 2]);
}

// V-F10: gap label with the movement stored on the point after the gap
{
  const a = P(0, 48.0, 2.0); a.num = 811;
  const b = P(13, 48.0, 2.0 + 0.0 , { gap_movement: 'vehicle' }); b.num = 812;
  b.lon = 2.0 + 13000 / (111195 * Math.cos(48 * Math.PI / 180)) * 1; // about 13 km east
  const g = findGaps([a, b])[0];
  assert.strictEqual(g.reason, 'time');
  const txt = gapLabel(g, a, b);
  assert.match(txt, /^No data for 13 min, vehicle, about 60 km\/h average \(13\.0 km between #811 and #812\)$/);
  // walking, distance and time
  const w = P(20, 48.0, 2.0, { gap_movement: 'Walking' }); w.num = 2; w.lat = 48.0 + 1600 / 111195;
  const g2 = findGaps([P(0, 48.0, 2.0), w])[0];
  assert.match(gapLabel(g2, { num: 1 }, w), /^No data for 20 min, walking, about 5 km\/h average/);
  // field absent, unknown word, wrong type: plain gap, nothing echoed
  for (const v of [undefined, '', 'rocket<b>', 5, null]) {
    const c = P(13, 48.0, 2.1, v === undefined ? {} : { gap_movement: v }); c.num = 3;
    const gg = findGaps([P(0, 48.0, 2.0), c])[0];
    const t = gapLabel(gg, { num: 2 }, c);
    assert.ok(/^No data for 13 min \(/.test(t), t);
    assert.ok(!/km\/h|rocket/.test(t));
  }
  // speed gap keeps its suffix
  const s1 = P(0, 1, 1), s2 = P(0, 1.01, 1); s2.t += 10000; s2.num = 2; s1.num = 1;
  const gs = findGaps([s1, s2])[0];
  assert.strictEqual(gs.reason, 'speed');
  assert.ok(gapLabel(gs, s1, s2).endsWith(', implausible speed'));
}

// V-F5: still-here periods
{
  const num = (arr) => { arr.forEach((p, i) => { p.num = i + 1; }); return arr; };
  const stay = (from, to, step, lat, lon, props) => { const o = []; for (let m = from; m <= to; m += step) o.push(P(m, lat + (o.length % 3) * 0.00005, lon, props)); return o; };
  // 02:10 to 06:40 at one place (4 h 30 min), a walk before and after
  const walkIn = [P(-10, 1.0, 1.0), P(-5, 1.001, 1.0)];
  const stayPts = stay(0, 270, 5, 1.002, 1.0);
  const walkOut = [P(275, 1.003, 1.0), P(280, 1.004, 1.0)];
  const all = num([...walkIn, ...stayPts, ...walkOut]);
  const st = findStillPeriods(all);
  assert.strictEqual(st.length, 1);
  assert.strictEqual(st[0].from, 2);
  assert.strictEqual(st[0].to, 2 + stayPts.length - 1);
  assert.strictEqual(st[0].count, stayPts.length);
  assert.strictEqual(st[0].t1 - st[0].t0, 270 * 60000);
  assert.strictEqual(st[0].numFrom, 3);
  assert.strictEqual(st[0].numTo, 2 + stayPts.length);
  assert.ok(Math.abs(st[0].lat - 1.002) < 0.0002);
  const fmt = (ms) => { const d = new Date(ms); return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'); };
  const shifted = { ...st[0], t0: Date.parse('2026-01-01T02:10:00Z'), t1: Date.parse('2026-01-01T06:40:00Z') };
  // same local day in most zones; the formatter is injected, only the day test depends on the zone
  assert.ok(/^here from .* to .* \(4 h 30 min\)$/.test(stillLabel(shifted, fmt)));
  assert.strictEqual(stillLabel({ t0: new Date(2026, 0, 1, 2, 10).getTime(), t1: new Date(2026, 0, 1, 6, 40).getTime() }), 'here from 02:10 to 06:40 (4 h 30 min)');
  assert.ok(/2026-01-01 22:30 to 2026-01-02 05:49/.test(stillLabel({ t0: new Date(2026, 0, 1, 22, 30).getTime(), t1: new Date(2026, 0, 2, 5, 49).getTime() })));

  // too short (19 min) is not a still period, 20 min is
  assert.strictEqual(findStillPeriods(num(stay(0, 19, 1, 1, 1))).length, 0);
  assert.strictEqual(findStillPeriods(num(stay(0, 20, 1, 1, 1))).length, 1);
  // a lone point or empty
  assert.deepStrictEqual(findStillPeriods([]), []);
  assert.deepStrictEqual(findStillPeriods(num([P(0, 1, 1)])), []);

  // radius = max(accuracy, 30 m): 25 m away stays, 45 m away leaves with accuracy 8, joins with accuracy 50
  const near = num([P(0, 1, 1), P(10, 1 + 25 / 111195, 1), P(20, 1, 1)]);
  assert.strictEqual(findStillPeriods(near).length, 1);
  const far = num([P(0, 1, 1), P(10, 1 + 45 / 111195, 1), P(20, 1, 1)]);
  assert.strictEqual(findStillPeriods(far).length, 0);
  const farBad = num([P(0, 1, 1), P(10, 1 + 45 / 111195, 1, { accuracy_m: 50 }), P(20, 1, 1)]);
  assert.strictEqual(findStillPeriods(farBad).length, 1);
  // the radius is capped at 100 m (a 500 m accuracy does not swallow a 300 m move)
  const huge = num([P(0, 1, 1), P(10, 1 + 300 / 111195, 1, { accuracy_m: 500 }), P(20, 1, 1)]);
  assert.strictEqual(findStillPeriods(huge).length, 0);

  // a 30 min same-place hole no longer splits the stay (phone records rarely while stopped)
  const withHole = num([...stay(0, 30, 5, 1, 1), ...stay(60, 90, 5, 1, 1)]);
  assert.strictEqual(findStillPeriods(withHole).length, 1);
  // movement in the middle splits stays and keeps order
  const two = num([...stay(0, 30, 5, 1, 1), P(31, 1.01, 1.01), ...stay(32, 70, 5, 1.02, 1.02)]);
  const s2 = findStillPeriods(two);
  assert.strictEqual(s2.length, 2);
  assert.ok(s2[0].t1 < s2[1].t0);

  // hidden non-GPS / coarse points are not part of the stay when the caller filters them first
  const noisy = num([...stay(0, 30, 5, 1, 1)]);
  noisy.splice(3, 0, P(12, 1.01, 1.01, { provider: 'network', accuracy_m: 50 }));
  noisy.forEach((p, i) => { p.num = i + 1; });
  assert.strictEqual(findStillPeriods(noisy).length, 0);               // unfiltered: the network jump breaks it
  const shown = drawnPoints(noisy, false);
  assert.strictEqual(shown.length, noisy.length - 1);
  const sn = findStillPeriods(shown);
  assert.strictEqual(sn.length, 1);
  assert.strictEqual(sn[0].count, shown.length);
  assert.ok(shown.every((p) => p.num !== 4));                          // numbers keep the hole where the hidden point was
  assert.ok(sn[0].numTo - sn[0].numFrom + 1 > sn[0].count);

  // phone stopped: points 15 min and 30 min apart at the same place are ONE stay and no gap line
  for (const step of [15, 30]) {
    const sp = num(stay(0, step * 8, step, 1, 1));
    assert.strictEqual(findGaps(sp).length, 0);
    const r = findStillPeriods(sp);
    assert.strictEqual(r.length, 1);
    assert.strictEqual(r[0].count, sp.length);
  }
  // same-place hole: 2 h keeps the stay and is no gap; 5 h is no gap but splits the stay (two markers); 13 h is a gap
  const hole = (h) => num([...stay(0, 30, 10, 1, 1), ...stay(30 + h * 60, 60 + h * 60, 10, 1, 1)]);
  assert.strictEqual(findGaps(hole(2)).length, 0);
  assert.strictEqual(findStillPeriods(hole(2)).length, 1);
  assert.strictEqual(findGaps(hole(5)).length, 0);
  assert.strictEqual(findStillPeriods(hole(5)).length, 2);
  assert.strictEqual(findGaps(hole(13)).length, 1);
  assert.strictEqual(findStillPeriods(hole(13)).length, 2);
  // a hole WITH displacement stays a gap (and never joins a stay): 300 m away after 20 min, or accuracy-sized jitter below 100 m is not
  const disp = num([...stay(0, 30, 10, 1, 1), ...stay(50, 80, 10, 1.003, 1)]);
  assert.strictEqual(findGaps(disp).length, 1);
  assert.strictEqual(findStillPeriods(disp).length, 2);
  assert.strictEqual(findGaps([P(0, 1, 1), P(30, 1 + 80 / 111195, 1)]).length, 0);
  assert.strictEqual(findGaps([P(0, 1, 1), P(30, 1 + 120 / 111195, 1)]).length, 1);
  assert.strictEqual(findGaps([P(0, 1, 1), P(30, 1 + 120 / 111195, 1, { accuracy_m: 150 })]).length, 0);

  // missing accuracy is fine (30 m radius)
  const noAcc = num(stay(0, 30, 5, 1, 1)); noAcc.forEach((p) => { delete p.f.properties.accuracy_m; });
  assert.strictEqual(findStillPeriods(noAcc).length, 1);
}

console.log('trace-display test OK');
