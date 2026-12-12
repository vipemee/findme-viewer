/**
 * Small text helpers for times and durations in the status sentences (V-F7 / V-F9).
 * Pure: the local time zone of the process is used, as everywhere else in the viewer.
 */

const two = (n) => String(n).padStart(2, '0');

/** "02:10" for a time of today, "11.12 02:10" (day.month) for another day. Empty text for a non-finite input. */
export function fmtClock(ms, nowMs = Date.now()) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms), n = new Date(nowMs);
  const hm = two(d.getHours()) + ':' + two(d.getMinutes());
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  return sameDay ? hm : two(d.getDate()) + '.' + two(d.getMonth() + 1) + ' ' + hm;
}

/** "20 s", "4 min", "2 h 05"; `approx` puts "~" in front ("~15 min"). Negative or non-finite: "0 s". */
export function fmtSpan(ms, { approx = false } = {}) {
  const v = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const s = Math.round(v / 1000);
  let out;
  if (s < 90) out = s + ' s';
  else if (v < 90 * 60000) out = Math.round(v / 60000) + ' min';
  else { const m = Math.round(v / 60000); out = Math.floor(m / 60) + ' h ' + two(m % 60); }
  return (approx ? '~' : '') + out;
}
