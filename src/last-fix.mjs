/**
 * Heartbeat contract (hopmap PositionPolicy.PROP_LAST_FIX_TS, dev23): position property
 * `last_fix_ts` = time of the last REAL GPS fix. The phone writes ISO-8601 UTC text (same as
 * `replaced_timestamp`); epoch milliseconds (number) are tolerated too. Absent on older phones.
 */

/** ISO-8601 string of the last real fix, or '' when absent / unparseable. */
export function lastFixIso(props) {
  const v = props && props.last_fix_ts;
  if (v === undefined || v === null || v === '') return '';
  const d = new Date(typeof v === 'number' ? v : String(v));
  return isNaN(d) ? '' : d.toISOString();
}
