'use strict';
/**
 * WCAG AA contrast audit, run inside the page: every visible text element against its effective
 * background (backgrounds composited up the tree, opacity applied). 4.5:1, or 3:1 for large text.
 * Fully transparent elements (effective opacity < 0.01, e.g. idle/fading Leaflet tooltips) are not visible,
 * so skipped; partly visible ones are still checked against the full threshold.
 * Disabled controls are exempt (WCAG), as is the Leaflet attribution (third-party markup).
 * Returns the list of failures (empty = all good). Used by test/e2e-pairing.cjs.
 */
module.exports = `(() => {
  const parse = (c) => { const m = c.match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const a = m[1].split(/[ ,\\/]+/).filter(Boolean).map(Number); return { r: a[0], g: a[1], b: a[2], a: a.length > 3 ? a[3] : 1 }; };
  const over = (top, bot) => ({ r: top.r * top.a + bot.r * (1 - top.a), g: top.g * top.a + bot.g * (1 - top.a), b: top.b * top.a + bot.b * (1 - top.a), a: 1 });
  const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  const lum = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const bgOf = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      if (c && c.a > 0) { layers.push(c); if (c.a >= 1) break; }
    }
    let bg = { r: 255, g: 255, b: 255, a: 1 };
    for (const l of layers.reverse()) bg = over(l, bg);
    return bg;
  };
  const out = [];
  const seen = new Set();
  for (const el of document.querySelectorAll('body *')) {
    if (['SCRIPT', 'STYLE', 'svg', 'path', 'circle', 'ellipse', 'g'].includes(el.tagName)) continue;
    const own = [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim()).map((n) => n.textContent.trim()).join(' ');
    if (!own) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') continue;
    if (el.closest('[hidden], .leaflet-control-attribution')) continue;
    if (el.disabled || el.closest('button:disabled')) continue;
    let op = 1; for (let e = el; e; e = e.parentElement) op *= parseFloat(getComputedStyle(e).opacity);
    if (op < 0.01) continue; // fully transparent = not visible (e.g. Leaflet tooltips at opacity 0 outside their fade)
    const bg = bgOf(el);
    let fg = parse(cs.color); if (!fg) continue;
    fg = over({ ...fg, a: fg.a * op }, bg);
    const size = parseFloat(cs.fontSize), bold = parseInt(cs.fontWeight, 10) >= 700;
    const need = (size >= 24 || (size >= 18.66 && bold)) ? 3 : 4.5;
    const cr = ratio(fg, bg);
    if (cr < need) {
      const key = el.tagName + '.' + el.className + '|' + cs.color + '|' + cr.toFixed(2);
      if (seen.has(key)) continue; seen.add(key);
      out.push(el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className ? '.' + el.className.split(' ').join('.') : '') +
        ' "' + own.slice(0, 40) + '" ' + cr.toFixed(2) + ' < ' + need + ' (' + cs.color + (op < 1 ? ', opacity ' + op.toFixed(2) : '') + ')');
    }
  }
  return out;
})()`;
