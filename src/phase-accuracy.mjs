/** Accuracy per phase category: median of the phases' medians, the median over every point of the
 *  category (pooled), and the spread between phases (min / max of the phase medians). */
export function median(arr) {
  const a = arr.filter((v) => typeof v === 'number' && isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return null;
  return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
}

/** phases: [{ cat, accs: number[] }] -> { [cat]: { phases, medianOfMedians, pooled, min, max } } */
export function accuracyByCategory(phases) {
  const out = {};
  const meds = {}, pool = {};
  for (const ph of phases) {
    const m = median(ph.accs);
    if (m === null) continue;
    (meds[ph.cat] = meds[ph.cat] || []).push(m);
    (pool[ph.cat] = pool[ph.cat] || []).push(...ph.accs.filter((v) => typeof v === 'number' && isFinite(v)));
  }
  for (const cat of Object.keys(meds)) {
    out[cat] = { phases: meds[cat].length, medianOfMedians: median(meds[cat]), pooled: median(pool[cat]), min: Math.min(...meds[cat]), max: Math.max(...meds[cat]) };
  }
  return out;
}
