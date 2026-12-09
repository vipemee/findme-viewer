# HopMap Viewer — What's new

Per-release novelties, by category. Newest first.

## Unreleased

### Fixes

- CI e2e contrast audit no longer flags invisible (opacity 0) Leaflet tooltips; threshold unchanged for visible text (test only)

### Improvements

- Marker details show "last seen" and "position measured" (heartbeat last_fix_ts, hopmap dev23+); older phones without the field show last seen only

### New features

- i18n scaffold (message catalogue `src/i18n/en.mjs`, loader, locale negotiation from the browser languages); the UI stays English, no translation shipped yet
- Process aligned with the HopMap app: `WORKPLAN.md`, `WHATSNEW.md`, `checklist.md` (no product change).
