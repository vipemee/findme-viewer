# HopMap Viewer — What's new

Per-release novelties, by category. Newest first.

## Unreleased

### Fixes

- CI e2e contrast audit no longer flags invisible (opacity 0) Leaflet tooltips; threshold unchanged for visible text (test only)

### Improvements

- Pairing uses the browser's native X25519 (WebCrypto); the hand-written `src/x25519.mjs` is gone. Same wire format: the RFC 7748 and PAIRING-V2 section 13 vector tests pass unchanged, and the e2e pairing passes
- Marker details show "last seen" and "position measured" (heartbeat last_fix_ts, hopmap dev23+); older phones without the field show last seen only

### New features

- Process aligned with the HopMap app: `WORKPLAN.md`, `WHATSNEW.md`, `checklist.md` (no product change).
