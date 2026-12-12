// V-F9 tests: sentence per case (hopmap docs/STATUS-REPORT.md section 5), old-phone tolerance, clock text. Synthetic data only.
// Run with Electron's node: ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe test/status-report.test.mjs
import assert from 'assert';
import { t } from '../src/i18n/index.mjs';
import en from '../src/i18n/en.mjs';
import { evaluateStatus, slackFor, DEFAULT_MOVING_DECLARED_MS } from '../src/status-report.mjs';
import { fmtClock, fmtSpan } from '../src/clock-text.mjs';

const M = 60000;
const at = (h, m = 0, day = 12) => new Date(2026, 11, day, h, m).getTime();   // local time: the clock text is local too
const NOW = at(10, 0);

// The sentence as the user reads it (the `laststate` key is resolved by the UI the same way)
const say = (ev) => { const p = { ...ev.params }; if (p.laststate) p.laststate = t(p.laststate); return t(ev.key, p); };
const status = (extra = {}) => ({ v: 1, kind: 'status', seq: 1, at: at(9, 40), state: 'still', stillSince: at(2, 10), declaredMs: 30 * M, nextNewsBy: at(9, 40) + 30 * M + slackFor(30 * M), mode: 'normal', reason: 'still', ...extra });

// ---- clock text
assert.strictEqual(fmtClock(at(2, 10), NOW), '02:10');
assert.strictEqual(fmtClock(at(23, 5, 11), NOW), '11.12 23:05');
assert.strictEqual(fmtClock(NaN, NOW), '');
assert.strictEqual(fmtSpan(20000), '20 s'); assert.strictEqual(fmtSpan(4 * M), '4 min');
assert.strictEqual(fmtSpan(15 * M, { approx: true }), '~15 min'); assert.strictEqual(fmtSpan(125 * M), '2 h 05');
assert.strictEqual(fmtSpan(-5), '0 s');

// ---- every key of the doc exists in the catalogue (the doc table, section 5)
for (const k of ['status_still', 'status_night_quiet', 'status_moving', 'status_overdue', 'status_overdue_still', 'status_location_off', 'status_permission_missing',
  'status_recording_disabled', 'status_battery_saver', 'status_no_network', 'status_last_gasp_battery_low', 'status_last_gasp_battery_low_nopct', 'status_last_gasp_shutdown',
  'status_last_gasp_location_off', 'status_last_gasp_permission_revoked', 'status_unknown_old_phone', 'watch_sent', 'watch_answered', 'watch_no_answer', 'watch_refused', 'watch_rate_limited']) {
  assert.ok(typeof en[k] === 'string' && en[k], 'missing key ' + k);
}

// ---- case 1: announced quiet period
{
  const ev = evaluateStatus(status(), { nowMs: NOW, lastNewsMs: at(9, 0) });
  assert.strictEqual(ev.key, 'status_still'); assert.strictEqual(ev.kind, 'quiet'); assert.strictEqual(ev.tone, 'ok'); assert.strictEqual(ev.notCurrent, false);
  assert.ok(/still since 02:10\. Checked 09:40, next news expected by \d\d:\d\d\./.test(say(ev)));
  // next news = at + 30 min + slack max(2 min, 75 %) = 09:40 + 30 + 22.5 min = 10:32:30
  assert.strictEqual(ev.params.next, fmtClock(at(9, 40) + 30 * M + 22.5 * M, NOW));
  const night = evaluateStatus(status({ reason: 'night_quiet', mode: 'night', declaredMs: 15 * M, nextNewsBy: at(9, 40) + 15 * M + slackFor(15 * M) }), { nowMs: NOW, lastNewsMs: at(9, 0) });
  assert.strictEqual(night.key, 'status_night_quiet'); assert.ok(/^Probably here: night mode/.test(say(night)));
}

// ---- case 2: overdue (the phone is silent past its promise)
{
  const late = at(11, 0);   // promise ran out at 10:32:30
  const ev = evaluateStatus(status(), { nowMs: late, lastNewsMs: at(9, 0) });
  assert.strictEqual(ev.key, 'status_overdue_still'); assert.strictEqual(ev.tone, 'overdue'); assert.strictEqual(ev.notCurrent, true);
  assert.strictEqual(say(ev), 'No news since 09:40 (expected every ~30 min). Last known: still at this place since 02:10.');
  const mov = evaluateStatus(status({ state: 'vehicle', reason: 'none', declaredMs: 5 * M, nextNewsBy: at(9, 40) + 5 * M + slackFor(5 * M) }), { nowMs: at(10, 0), lastNewsMs: at(9, 40) });
  assert.strictEqual(mov.key, 'status_overdue'); assert.strictEqual(mov.notCurrent, true);
  assert.strictEqual(say(mov), 'No news since 09:40 (expected every ~5 min). Last known: in a vehicle. It may be in a tunnel or without network. Do not assume this is the current position.');
  // only after the promise: right at the limit it is still "as announced"
  const edge = status();
  assert.strictEqual(evaluateStatus(edge, { nowMs: edge.nextNewsBy, lastNewsMs: at(9, 0) }).kind, 'quiet');
  assert.strictEqual(evaluateStatus(edge, { nowMs: edge.nextNewsBy + 30000, lastNewsMs: at(9, 0) }).kind, 'quiet', 'clock skew tolerated');
  assert.strictEqual(evaluateStatus(edge, { nowMs: edge.nextNewsBy + 2 * M, lastNewsMs: at(9, 0) }).kind, 'overdue');
}

// ---- case 3: reported problems, each with its own sentence and a warning tone
{
  const cases = [
    [{ reason: 'location_off', reasonSince: at(8, 15) }, 'status_location_off', 'Location is switched off on this phone since 08:15.', true],
    [{ reason: 'permission_missing', reasonSince: at(8, 15) }, 'status_permission_missing', 'HopMap has no location permission on this phone since 08:15.', true],
    [{ reason: 'recording_disabled', reasonSince: at(8, 15) }, 'status_recording_disabled', 'Recording is switched off on this phone since 08:15.', true],
    [{ reason: 'battery_saver', reasonSince: at(8, 15) }, 'status_battery_saver', 'Battery saver is on since 08:15: updates may be late.', false],
    [{ reason: 'no_network', reasonSince: at(7, 30) }, 'status_no_network', 'The phone had no network from 07:30; positions are kept on the phone and sent when it reconnects.', false],
    [{ reason: 'last_gasp', gasp: 'battery_low', battery: { pct: 14, charging: false } }, 'status_last_gasp_battery_low', 'Last message at 09:40: battery low (about 14 %). The phone may have switched off.', true],
    [{ reason: 'last_gasp', gasp: 'battery_low' }, 'status_last_gasp_battery_low_nopct', 'Last message at 09:40: battery low. The phone may have switched off.', true],
    [{ reason: 'last_gasp', gasp: 'shutdown' }, 'status_last_gasp_shutdown', 'Last message at 09:40: the phone was shutting down.', true],
    [{ reason: 'last_gasp', gasp: 'location_off' }, 'status_last_gasp_location_off', 'Last message at 09:40: location was switched off.', true],
    [{ reason: 'last_gasp', gasp: 'permission_revoked' }, 'status_last_gasp_permission_revoked', 'Last message at 09:40: the location permission was revoked.', true],
  ];
  for (const [extra, key, text, notCurrent] of cases) {
    const ev = evaluateStatus(status(extra), { nowMs: NOW, lastNewsMs: at(9, 0) });
    assert.strictEqual(ev.key, key, key); assert.strictEqual(ev.kind, 'reported'); assert.strictEqual(ev.tone, 'warn'); assert.strictEqual(say(ev), text); assert.strictEqual(ev.notCurrent, notCurrent, key);
  }
  // a reported reason wins over overdue (the phone said why it is silent)
  assert.strictEqual(evaluateStatus(status({ reason: 'location_off', reasonSince: at(8, 15) }), { nowMs: at(15, 0), lastNewsMs: at(9, 0) }).kind, 'reported');
  // ... but a problem announced BEFORE the last news is old: the phone has recovered and uploaded since
  const old = evaluateStatus(status({ reason: 'location_off', at: at(8, 20) }), { nowMs: NOW, lastNewsMs: at(9, 55) });
  assert.strictEqual(old.kind, 'moving');
  // an unknown reason or gasp (a newer phone) never crashes and never invents a sentence
  assert.strictEqual(evaluateStatus(status({ reason: 'something_new' }), { nowMs: NOW, lastNewsMs: at(9, 0) }).kind, 'quiet');
  assert.strictEqual(evaluateStatus(status({ reason: 'last_gasp', gasp: 'zzz' }), { nowMs: NOW, lastNewsMs: at(9, 0) }).kind, 'quiet');
}

// ---- case 4: moving, and a status made stale by newer uploads
{
  const mv = status({ state: 'walking', reason: 'none', at: at(9, 58), declaredMs: 5 * M, nextNewsBy: at(9, 58) + 5 * M + slackFor(5 * M) });
  const ev = evaluateStatus(mv, { nowMs: NOW, lastNewsMs: at(9, 55) });
  assert.strictEqual(ev.key, 'status_moving'); assert.strictEqual(say(ev), 'Moving, updated 2 min ago.');
  // positions keep arriving after an old "still" status: not overdue, not "still"
  const stale = evaluateStatus(status(), { nowMs: NOW, lastNewsMs: at(9, 57) });
  assert.strictEqual(stale.key, 'status_moving'); assert.strictEqual(stale.params.ago, '3 min');
  // ... and when those uploads stop, the usual moving slot (5 min + slack) is the promise
  assert.strictEqual(evaluateStatus(status(), { nowMs: at(9, 58), lastNewsMs: at(9, 50) }).kind, 'moving');
  const stale2 = evaluateStatus(status(), { nowMs: at(10, 20), lastNewsMs: at(9, 50) });
  assert.strictEqual(stale2.kind, 'overdue'); assert.ok(/Last known: moving\./.test(say(stale2)));
  assert.strictEqual(DEFAULT_MOVING_DECLARED_MS, 5 * M);
}

// ---- old phones and unusable status: "Last seen", never "phone dead", never a position claim
{
  for (const bad of [null, undefined, {}, { v: 2, kind: 'status', seq: 1, at: at(9, 0) }, 'junk', { v: 1, kind: 'status', seq: 1 }]) {
    const ev = evaluateStatus(bad, { nowMs: NOW, lastNewsMs: at(9, 0) });
    assert.strictEqual(ev.key, 'status_unknown_old_phone', JSON.stringify(bad));
    assert.strictEqual(say(ev), 'Last seen 09:00. (This phone does not announce its status.)');
    assert.strictEqual(ev.notCurrent, false); assert.strictEqual(ev.tone, 'info');
    assert.ok(!/dead|lost/i.test(say(ev)));
  }
  assert.strictEqual(evaluateStatus(null, { nowMs: NOW, lastNewsMs: 0 }), null, 'nothing known: nothing said');
  // a status with no promise at all says nothing about silence
  const nop = evaluateStatus({ v: 1, kind: 'status', seq: 1, at: at(9, 40), state: 'still' }, { nowMs: at(23, 0), lastNewsMs: at(9, 0) });
  assert.strictEqual(nop.key, 'status_unknown_old_phone');
  // declared interval without nextNewsBy: computed from the formula
  const calc = evaluateStatus({ v: 1, kind: 'status', seq: 1, at: at(9, 40), state: 'still', declaredMs: 30 * M, reason: 'still' }, { nowMs: NOW, lastNewsMs: at(9, 0) });
  assert.strictEqual(calc.kind, 'quiet');
  // unknown extra fields are harmless
  assert.strictEqual(evaluateStatus(status({ future: { a: 1 } }), { nowMs: NOW, lastNewsMs: at(9, 0) }).kind, 'quiet');
}

console.log('status-report test OK');
