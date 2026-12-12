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
};
