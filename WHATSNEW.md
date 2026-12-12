# HopMap Viewer — What's new

Per-release novelties, by category. Newest first.

## 0.1.0-beta1 (first tagged release; works with phone app 0.1.0-beta30)

### New features

- A sentence under the position says why it is not updated (V-F9), from the status the phone announces (`status.sealed`, read with a conditional request): "Probably here: still since 02:10. Checked 09:40, next news expected by 10:32" (announced quiet period), "No news since 09:40 (expected every ~30 min). Last known: still at this place since 02:10" or "... Do not assume this is the current position" (the phone missed its promise: it is only known to be silent), and the problems the phone reports itself: location switched off, no location permission, recording off, battery saver, no network, last message with battery low or shutdown (in a warning colour). The three cases are distinct and an overdue or problem phone's marker is dimmed and called "Last known position (not necessarily current)". A phone that sends no status (older version) shows "Last seen 09:00. (This phone does not announce its status.)", never "phone dead", and keeps the old stale-copy warning; with a status the old warning is not repeated. Wording is a proposal (owner decision pending); texts are in `src/i18n/en.mjs` (keys `status_*`, `watch_*`)

- Request position now (V-F7): for a paired phone, the right panel has a button "Request position now". It writes a small sealed file `watch.req` next to the phone's data (HKDF-SHA256 + AES-256-GCM from the pairing key, nothing in clear), asks for 10 minutes of frequent updates, renews it about every 5 minutes while you keep it on, and deletes it when you stop, change phone or close the window. It says "Request sent at 14:03; the phone checks at the latest every 5 min. Asked the phone for frequent updates; the first answer can take a few minutes", then "Answered at 14:06", or "No answer after 10 min" (then it stops asking by itself), "refuses watch requests", "limits how long it can be watched". The fresh position the phone answers with is drawn as its own marker until the trace has something newer. The viewer never writes the request more than once a minute, stops after 30 minutes of one session, and reads the phone's `status.sealed` answer with a conditional request (If-None-Match, a 304 costs a few hundred bytes), every 30 s while a request is open and every minute otherwise. Needs the matching phone build; an older phone simply never answers

### Fixes

- Long stays are one marker, not a pile of pads (V-F5): when consecutive points stay within max(accuracy, 30 m) of each other for at least 20 minutes (and with no hole of more than 3 h; the phone records only every 15 to 30 min while stopped, so a same-place pause in the data does not break a stay), the map draws a single larger marker with "here from 02:10 to 06:40 (4 h 30 min)" on hover; its popup also gives the number of points and their #numbers. The dotted line no longer scribbles inside the stay. Point numbers are unchanged
- A hole in the data between two points at the same place (within max(accuracy, 100 m)) is no longer drawn as a grey gap line unless it lasts more than 12 h; gaps need real displacement (V-F1 relaxed)
- Gaps say how you moved (V-F10): when the phone stored `gap_movement` (vehicle or walking) on the point after a hole, the grey gap line reads "No data for 13 min, vehicle, about 60 km/h average (13.0 km between #811 and #812)", the average speed being computed from distance and time; without the field the plain text stays

- The viewer opens traces from the new phone build, which no longer uploads its raw measurements (V-F8): before, the sealed copy was refused ("Unknown sealed content (no trace)"). The Raw button now says "Raw measurements stay on the phone" and the status line "raw stays on the phone". Old copies with raw still work
- An old viewer copy is no longer reported as a stale phone too early (V-F8): the phone uploads at most once per slot and not at all when nothing is new. The warning appears after 6 h (26 h when the copy is a daily base without deltas), never before 30 minutes, and says the phone "may simply be idle or offline"

- No more straight line through a hole in the data (V-F1): when two consecutive points are more than 10 minutes apart, or the speed between them is implausible (above 55 m/s over more than 200 m), they are not joined by a hop; a grey long-dash line is drawn instead and its hover text says "No data for 20 min (13.2 km between #812 and #813)"
- Points are drawn and numbered in time order, so out-of-order points no longer zigzag (V-F2)
- Points the phone did not measure with GPS (provider network or fused) and coarse points (accuracy above 100 m) are hidden by default (V-F3); the new button "Show non-GPS / coarse points" draws them as grey hollow dashed pads. The "current position" is the latest usable point: a newer but worse fix is never promoted, and its popup says so (F8-4)
- Point numbers (#N) now appear on the map tooltips, in the current-position popup, in the point details and in the status line: 1-based, by time, the same as the phone; they stay those of the whole trace when a date range or the hidden points reduce what is drawn (V-F6)
- CI e2e contrast audit no longer flags invisible (opacity 0) Leaflet tooltips; threshold unchanged for visible text (test only)

### Improvements

- Small updates from the phone (V-F8): the viewer reads the base copy plus the `viewer-delta/<baseId>-<seq>.sealed` files, ignores deltas of another base, merges by point time, downloads each delta once and tolerates missing or late ones. Works the same when the phone setting is off (no deltas) or on. The viewer still does not read `hist/`

- Big traces stay fast (V-F4): above 1,500 points the line is simplified (about 10 m) when zoomed out and shows every point from zoom 16, and only the points of the visible area are drawn (at most 1,500 pads at once). Synthetic 30 days (25,000 points), hidden Electron window: showing the trace took about 1.2 s and 25,000 map elements before, now about 1 ms plus a 70 to 125 ms redraw after each pan or zoom with about 1,500 elements. Benchmark: `scripts/bench-trace.cjs`
- When the phone unpairs this desktop, the viewer now forgets that phone by itself (its key, cached trace and pairing record; other phones are untouched) and shows "This phone unpaired this desktop; its data was removed. Pair again with the link button". Only when the unpair is certain (the sealed file is gone and a direct request answers 404), never on a network error or a transient failure. Advanced > "Forget this phone" still works

- Pairing uses the browser's native X25519 (WebCrypto); the hand-written `src/x25519.mjs` is gone. Same wire format: the RFC 7748 and PAIRING-V2 section 13 vector tests pass unchanged, and the e2e pairing passes
- Phase analysis: the motion-type table adds the median accuracy over all points of each type and the min-max range between its phases
- Linux release: AppImage only (the .deb target is dropped)
- When the pairing QR expires and this PC's clock differs from the server's by a minute or more, the message now says so (the phone refuses a code with a wrong time); the local proxy forwards the WebDAV `Date` header as `X-Dav-Date`
- Marker details show "last seen" and "position measured" (heartbeat last_fix_ts, hopmap dev23+); older phones without the field show last seen only

### New features

- i18n scaffold (message catalogue `src/i18n/en.mjs`, loader, locale negotiation from the browser languages); the UI stays English, no translation shipped yet
- Process aligned with the HopMap app: `WORKPLAN.md`, `WHATSNEW.md`, `checklist.md` (no product change).
