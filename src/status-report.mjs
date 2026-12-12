/**
 * V-F9: why a position is not updated (hopmap docs/STATUS-REPORT.md, SPEC v1, section 5 "Rules for the reader").
 * Pure: takes the status the phone announced (already opened and `pickStatus`-filtered by watch-request.mjs)
 * and the age of the last news, and says which sentence key (status_* in src/i18n/en.mjs) applies, with its
 * parameters, a tone for the colour, and whether the displayed position may be taken as the current one.
 *
 * Three distinct cases, never mixed up:
 *   - reported problem: the phone said so (location off, no permission, recording off, battery saver, no
 *     network, last gasp: low battery / shutdown);
 *   - overdue: the phone promised news by `nextNewsBy` and none came (the reader only knows it is silent);
 *   - announced quiet period: "Probably here, still since 02:10", inside the promise.
 * Without a status (old phone) or with a status this reader cannot use: "Last seen", never "phone dead".
 */
import { fmtClock, fmtSpan } from './clock-text.mjs';

export const SKEW_MS = 60000;                  // tolerated difference between the phone's clock and this one
export const DEFAULT_MOVING_DECLARED_MS = 300000; // the phone's usual slot while moving (docs section 3)
export const slackFor = (declaredMs) => Math.max(120000, 0.75 * declaredMs);

/** Reason codes that are NOT problems: normal operation and the announced quiet period. */
const CALM = new Set(['none', 'still', 'night_quiet']);
const PROBLEM_KEY = {
  location_off: 'status_location_off',
  permission_missing: 'status_permission_missing',
  recording_disabled: 'status_recording_disabled',
  battery_saver: 'status_battery_saver',
  no_network: 'status_no_network',
};
/** A reported problem after which the last position cannot be taken as the current one. */
const NOT_CURRENT_REASONS = new Set(['location_off', 'permission_missing', 'recording_disabled', 'last_gasp']);
const GASPS = new Set(['battery_low', 'shutdown', 'location_off', 'permission_revoked']);
const STATE_KEY = { still: 'status_state_still', walking: 'status_state_walking', vehicle: 'status_state_vehicle' };

const num = (x) => (Number.isFinite(x) ? x : null);

/**
 * @param status     the picked status object, or null (old phone, none yet)
 * @param opts       { nowMs, lastNewsMs } lastNewsMs = when the phone last uploaded trace data (0 / NaN if unknown)
 * @returns null (nothing to say) or { key, params, tone: 'info'|'ok'|'warn'|'overdue', kind, notCurrent }
 */
export function evaluateStatus(status, { nowMs, lastNewsMs } = {}) {
  const news = num(lastNewsMs) || 0;
  const at = (ms) => fmtClock(ms, nowMs);

  const usable = status && status.v === 1 && num(status.at) !== null;
  if (!usable) {
    if (!news) return null;
    return { key: 'status_unknown_old_phone', params: { at: at(news) }, tone: 'info', kind: 'old_phone', notCurrent: false };
  }

  const statusNewer = status.at >= news;
  const state = typeof status.state === 'string' ? status.state : null;

  // 1. A reported reason, announced after the last news.
  if (statusNewer && typeof status.reason === 'string' && !CALM.has(status.reason)) {
    const since = at(num(status.reasonSince) ?? status.at);
    if (status.reason === 'last_gasp' && GASPS.has(status.gasp)) {
      const pct = status.battery ? num(status.battery.pct) : null;
      const key = status.gasp === 'battery_low' ? (pct !== null ? 'status_last_gasp_battery_low' : 'status_last_gasp_battery_low_nopct') : 'status_last_gasp_' + status.gasp;
      return { key, params: { at: at(status.at), pct: pct !== null ? Math.round(pct) : '' }, tone: 'warn', kind: 'reported', notCurrent: true };
    }
    if (PROBLEM_KEY[status.reason]) {
      return { key: PROBLEM_KEY[status.reason], params: { since, at: at(status.at) }, tone: 'warn', kind: 'reported', notCurrent: NOT_CURRENT_REASONS.has(status.reason) };
    }
    // an unknown reason code (newer phone): fall through to what we can still say honestly
  }

  // 2. What the phone promised. A status older than the last news is stale: the phone moved on and uploaded since,
  //    so the promise restarts from that news (a still status is replaced by the usual moving slot).
  const lastNews = Math.max(news, status.at);
  let declared = num(status.declaredMs);
  let nextBy = num(status.nextNewsBy);
  if (!statusNewer) {
    if (state === 'still' || declared === null) declared = DEFAULT_MOVING_DECLARED_MS;
    nextBy = news + declared + slackFor(declared);
  } else if (nextBy === null && declared !== null) {
    nextBy = status.at + declared + slackFor(declared);
  }
  if (nextBy === null) {
    // a status without any promise says nothing about silence: the plain "last seen"
    return { key: 'status_unknown_old_phone', params: { at: at(lastNews) }, tone: 'info', kind: 'old_phone', notCurrent: false };
  }

  if (nowMs > nextBy + SKEW_MS) {
    const every = fmtSpan(declared ?? DEFAULT_MOVING_DECLARED_MS, { approx: true });
    if (statusNewer && state === 'still') {
      return { key: 'status_overdue_still', params: { at: at(lastNews), every, since: at(num(status.stillSince) ?? status.at) }, tone: 'overdue', kind: 'overdue', notCurrent: true };
    }
    const lastState = STATE_KEY[state] && statusNewer ? STATE_KEY[state] : 'status_state_moving';
    return { key: 'status_overdue', params: { at: at(lastNews), every, laststate: lastState }, tone: 'overdue', kind: 'overdue', notCurrent: true };
  }

  // 3. Announced quiet period.
  if (statusNewer && state === 'still') {
    const night = status.reason === 'night_quiet' || status.mode === 'night';
    return {
      key: night ? 'status_night_quiet' : 'status_still',
      params: { since: at(num(status.stillSince) ?? num(status.reasonSince) ?? status.at), at: at(status.at), next: at(nextBy) },
      tone: 'ok', kind: 'quiet', notCurrent: false,
    };
  }

  // 4. Moving, inside its promise.
  return { key: 'status_moving', params: { ago: fmtSpan(nowMs - lastNews) }, tone: 'ok', kind: 'moving', notCurrent: false };
}
