# HopMap Viewer — What's new

Per-release novelties, by category. Newest first.

## Unreleased

### Fixes

- CI e2e contrast audit no longer flags invisible (opacity 0) Leaflet tooltips; threshold unchanged for visible text (test only)

### Improvements

- When the phone unpairs this desktop, the viewer now forgets that phone by itself (its key, cached trace and pairing record; other phones are untouched) and shows "This phone unpaired this desktop; its data was removed. Pair again with the link button". Only when the unpair is certain (the sealed file is gone and a direct request answers 404), never on a network error or a transient failure. Advanced > "Forget this phone" still works

- Pairing uses the browser's native X25519 (WebCrypto); the hand-written `src/x25519.mjs` is gone. Same wire format: the RFC 7748 and PAIRING-V2 section 13 vector tests pass unchanged, and the e2e pairing passes
- Phase analysis: the motion-type table adds the median accuracy over all points of each type and the min-max range between its phases
- Linux release: AppImage only (the .deb target is dropped)
- When the pairing QR expires and this PC's clock differs from the server's by a minute or more, the message now says so (the phone refuses a code with a wrong time); the local proxy forwards the WebDAV `Date` header as `X-Dav-Date`
- Marker details show "last seen" and "position measured" (heartbeat last_fix_ts, hopmap dev23+); older phones without the field show last seen only

### New features

- i18n scaffold (message catalogue `src/i18n/en.mjs`, loader, locale negotiation from the browser languages); the UI stays English, no translation shipped yet
- Process aligned with the HopMap app: `WORKPLAN.md`, `WHATSNEW.md`, `checklist.md` (no product change).
