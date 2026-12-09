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
};
