/**
 * Message catalogue, English (the reference locale and the fallback).
 * Keys are stable ids; values may contain {name} placeholders. A new locale is a file with the
 * same keys (see src/i18n/index.mjs and test/i18n.test.mjs), e.g. fr.mjs; none is shipped yet.
 * Migrate UI strings here progressively; strings not migrated yet stay inline in src/main.js.
 */
export default {
  'pair.err.expired': 'The QR code expired before the phone answered. On the phone, open HopMap → Settings → “Pair a desktop app…”, check that it is signed in to the same Murena account, then try again.',
  'pair.err.unreadable': 'Pairing failed: unreadable answer from the phone. Try again.',
  'pair.err.sealTimeout': 'The phone did not publish the trace for this desktop within {minutes} minutes. On the phone, tap “Matches” when both codes are equal, and check that it is online. Then try again.',
  'pair.err.clockAhead': "This computer's clock is about {minutes} min ahead of the server's: the phone refuses a code with a wrong time. Fix the date and time (enable automatic time) and try again.",
  'unpair.autoForgotten': 'This phone unpaired this desktop; its data was removed. Pair again with the link button (🔗).',
  'unpair.unconfirmed': 'The viewer copy of this phone could not be found on the server. If the phone unpaired this desktop, it will be removed here at the next refresh; otherwise check the connection.',
  'pair.err.clockBehind': "This computer's clock is about {minutes} min behind the server's: the phone refuses a code with a wrong time. Fix the date and time (enable automatic time) and try again.",
  'pair.countdown': 'This code expires in {time}',
  // V-F7: watch request (hopmap docs/WATCH-REQUEST.md, STATUS-REPORT.md section 5). PROPOSAL wording, owner decision q3 pending.
  'watch_sent': 'Request sent at {at}; the phone checks at the latest every {every}.',
  'watch_answered': 'Answered at {at}.',
  'watch_no_answer': 'No answer after {minutes} min. The phone may be asleep, offline or running an older version.',
  'watch_refused': 'This phone refuses watch requests (setting on the phone).',
  'watch_rate_limited': 'The phone limits how long it can be watched; try again later.',
  // Viewer-only keys (not in the shared doc)
  'watch_button': 'Request position now',
  'watch_button_stop': 'Stop requesting',
  'watch_button_hint': 'Asks the phone for frequent updates for about 10 minutes (renewed while this window stays open). Nothing is sent in clear; the first answer can take a few minutes.',
  'watch_slow': 'Asked the phone for frequent updates; the first answer can take a few minutes.',
  'watch_until': 'Frequent updates until {until}.',
  'watch_expired': 'The request ended; the phone is back to its normal schedule.',
  'watch_stopped': 'Request withdrawn.',
  'watch_too_soon': 'Wait a minute before asking again.',
  'watch_write_failed': 'Could not send the request. Check the connection and try again.',
  'watch_fix_title': 'Position asked from the phone',
  'watch_fix_popup': 'At {at}{acc}.',
  // V-F9: status sentences (hopmap docs/STATUS-REPORT.md section 5). PROPOSAL wording, owner decision q3 pending.
  'status_still': 'Probably here: still since {since}. Checked {at}, next news expected by {next}.',
  'status_night_quiet': 'Probably here: night mode, still since {since}. Checked {at}, next news expected by {next}.',
  'status_moving': 'Moving, updated {ago} ago.',
  'status_overdue': 'No news since {at} (expected every {every}). Last known: {laststate}. It may be in a tunnel or without network. Do not assume this is the current position.',
  'status_overdue_still': 'No news since {at} (expected every {every}). Last known: still at this place since {since}.',
  'status_location_off': 'Location is switched off on this phone since {since}.',
  'status_permission_missing': 'HopMap has no location permission on this phone since {since}.',
  'status_recording_disabled': 'Recording is switched off on this phone since {since}.',
  'status_battery_saver': 'Battery saver is on since {since}: updates may be late.',
  'status_no_network': 'The phone had no network from {since}; positions are kept on the phone and sent when it reconnects.',
  'status_last_gasp_battery_low': 'Last message at {at}: battery low (about {pct} %). The phone may have switched off.',
  'status_last_gasp_battery_low_nopct': 'Last message at {at}: battery low. The phone may have switched off.',
  'status_last_gasp_shutdown': 'Last message at {at}: the phone was shutting down.',
  'status_last_gasp_location_off': 'Last message at {at}: location was switched off.',
  'status_last_gasp_permission_revoked': 'Last message at {at}: the location permission was revoked.',
  'status_unknown_old_phone': 'Last seen {at}. (This phone does not announce its status.)',
  // Viewer-only keys (not in the shared doc): the "last known" state words and the dimmed marker
  'status_state_still': 'still',
  'status_state_walking': 'walking',
  'status_state_vehicle': 'in a vehicle',
  'status_state_moving': 'moving',
  'status_not_current': 'Last known position (not necessarily current)',
};
