# HopMap Viewer

**Local and open source** desktop viewer for the trace recorded by the **HopMap** Android app
([`vipemee/hopmap`](https://github.com/vipemee/hopmap), formerly FindMe). The phone publishes
its trace, end-to-end encrypted, to the user's own Murena workspace; this viewer reads it over
WebDAV and decrypts it **on your computer only**.

Released as an **Electron desktop app** on this repository's
[Releases](https://github.com/vipemee/hopmap-viewer/releases) page (Windows / Linux / macOS),
so no Node.js install is needed on the user's machine. The same UI also runs as a local web page.

- Server: pure Node.js, no dependencies, listens on `127.0.0.1` only (embedded in-process by the
  Electron shell, on a random free port). It proxies WebDAV calls to your Murena account and
  decrypts nothing. Its local API refuses other hosts and cross-site requests.
- Map: [Leaflet](https://leafletjs.com) + [OpenStreetMap](https://www.openstreetmap.org) tiles.
  The only network traffic is OSM tiles and the WebDAV calls to your own Murena account.
- Decryption: 100% in the window (WebCrypto). No Google services, no analytics, no tracker.
- License: AGPL-3.0-only (see `LICENSE`).
- **No HopMap server**: neither the app nor this viewer talks to a HopMap service. Everything goes
  through *your own* Murena workspace (WebDAV), which only ever stores ciphertext. See
  [`docs/THREAT-MODEL.md`](docs/THREAT-MODEL.md) for who can see what, and
  [`docs/ADR-0001-sealed-copy.md`](docs/ADR-0001-sealed-copy.md) for why the viewer reads a sealed
  copy instead of joining the phone's encrypted group.

## Run: desktop (Electron)

```bash
npm install
npm run electron   # builds the bundle, then opens the desktop window
```

## Run: web version

```bash
npm install
npm run build      # browser bundle (public/bundle.js)
npm start          # http://127.0.0.1:8787   (HOPMAP_PORT=8080 to change the port)
```

The web version keeps everything in memory: reloading the page means pairing again.

## Usage

1. Click **🔗 Pair this desktop with my phone**.
2. Sign in with your Murena e-mail and an **app password** (Murena → Settings → Security).
3. A QR code appears. On the phone: **HopMap → Settings → “Pair a desktop app…” → Scan**.
4. Both screens show the same 6-digit code. If they match, tap **Matches** on the phone.
   The phone then seals its trace for this desktop (`HopMap/solo/<device>/keystore.sealed.viewer`)
   and the viewer opens it.
5. The desktop app keeps the key and the Murena login in the OS keychain (Electron `safeStorage`),
   so the trace opens again at the next launch. **⚙ Advanced → Forget saved account** removes both.

<p>
<img src="docs/screenshots/pairing-1-qr.png" alt="Step 3: scan the QR code with the phone" width="32%">
<img src="docs/screenshots/pairing-2-codes.png" alt="Step 4: compare the 6-digit codes" width="32%">
<img src="docs/screenshots/pairing-3-done.png" alt="Paired" width="32%">
</p>

*The pairing steps: QR code, code comparison, done (demo session; the QR code shown is a throwaway test one).*

The phone re-seals the desktop copy periodically (HopMap setting “viewer re-seal interval”), so the
viewer shows the trace **as of** that time, not live positions.

![First run: the pairing call to action on the map](docs/screenshots/first-run.png)

**Several phones.** Pair each phone the same way (**Pair another phone**). The **Phones** list in the
left panel shows them all, each with its own animal and colour (frog, toad, tadpole, tree frog) on the
map. The eye shows or hides a phone; clicking a phone selects it for details, ← → stepping and phase
analysis. **⚙ Advanced → Forget this phone** removes the key of the selected phone only.

![Two phones on the map, each with its own animal](docs/screenshots/two-phones.png)

*Screenshots use made-up demo data. Map © OpenStreetMap contributors.*

**Import backup** (left panel): load a `hopmap-backup-*.json` export from the app (or
`findme-backup-*.json` from the old FindMe app) to analyse its logs and events, or a plaintext
GeoJSON trace. Imports are read locally and never uploaded.

## Pairing (protocol v2)

Specification: `docs/PAIRING-V2.md` in the HopMap repository. In short:

- The QR code carries an ephemeral X25519 key of the viewer, a 128-bit secret and an expiry. It
  goes from your screen to the phone camera, so the Murena server never sees it.
- The phone answers in `HopMap/pairing/<id>.resp.json` with a fresh 32-byte viewer passphrase `P`,
  encrypted with AES-256-GCM under keys derived (HKDF-SHA256) from X25519 + the QR secret, bound to
  the whole exchange.
- Both screens show a short code derived from the same keys; the phone shares nothing until you
  confirm they match. This stops a server, or another phone that scanned your QR, from taking part.
- Implementation: `src/pairing.mjs`, `src/x25519.mjs` (Electron 33 has no WebCrypto X25519).

## Sealed trace format (`keystore.sealed.viewer`)

```
"FNDMKEY1" (8 bytes) || salt (16) || iv (12) || ciphertext AES-256-GCM
key   = PBKDF2-HMAC-SHA256(passphrase, salt, 600,000 iterations, 32 bytes)
        passphrase = base64url(P) without padding (43 characters)
plain = JSON { v: 2, kind: "hopmap-trace", exportedAt: "…", filtered: [Feature…], raw: [Feature…] }
```

Files written by the old FindMe app (`kind: "findme-trace"`) are still accepted. The Android side is
`mls/SealedKey.kt` and `sync/SoloSync.kt` in the HopMap repository.

## Tests

```bash
npm run test:unit   # sealed format + pairing v2 (PAIRING-V2.md §13 vectors, RFC 7748); Node >= 20
npm start & npm test   # the same + the local HTTP API (needs the server running)
npm run test:e2e    # whole pairing + relaunch in the real Electron app, against a fake WebDAV server
```

Supported way to run them: **Node 22.12 or newer** (what CI uses; Electron 45's installer also needs it).
If your system Node is older, run a test with Electron's own Node, which needs no separate install:
`ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron test/pairing-v2.test.mjs`
(Windows: `electron.exe`). CI (`.github/workflows/ci.yml`) builds the bundle and fails if the committed
`public/bundle.js` differs, runs `test:unit`, `npm audit --omit=dev`, and `test:e2e` on Windows.

## Release builds

```bash
npm run dist           # installers in release/ (AppImage/deb, NSIS, dmg)
npm run dist:publish   # same + upload as a draft GitHub Release (needs GH_TOKEN)
```

Assets are named `HopMap-Viewer-<version>-<os>-<arch>.<ext>`. Pushing a tag such as `v0.1.0` runs
`.github/workflows/release.yml`, which builds the Windows installer and a Linux AppImage and attaches
them to a **draft** GitHub Release for review. **No auto-update**: the app makes no network call of its
own, so new versions are downloaded by hand from the Releases page.

## Known limitations

- Only the phone's own trace is shown. The `pos/` and `hist/` blobs stay MLS-encrypted
  (the phone's keys never leave it); the viewer reads the copy the phone seals for it.
- After the phone switched from FindMe to HopMap, pair again: the old app's copy was sealed by
  the old app, in the old `FindMe/` folder.
