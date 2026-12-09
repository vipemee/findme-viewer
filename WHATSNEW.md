# HopMap Viewer — What's new

Per-release novelties, by category. Newest first.

## Unreleased

### Fixes

- CI e2e contrast audit no longer flags invisible (opacity 0) Leaflet tooltips; threshold unchanged for visible text (test only)

### Improvements

- When the pairing QR expires and this PC's clock differs from the server's by a minute or more, the message now says so (the phone refuses a code with a wrong time); the local proxy forwards the WebDAV `Date` header as `X-Dav-Date`
- Marker details show "last seen" and "position measured" (heartbeat last_fix_ts, hopmap dev23+); older phones without the field show last seen only

### New features

- Process aligned with the HopMap app: `WORKPLAN.md`, `WHATSNEW.md`, `checklist.md` (no product change).
