# Threat model: HopMap Viewer

What the viewer protects, against whom, and where the limits are.

## Assets

- The phone's location trace (plaintext only inside the viewer's renderer, in memory).
- The pairing key `P` (32 random bytes, base64url) that opens `keystore.sealed.viewer`.
- The Murena WebDAV login (e-mail + app password).

## Who sees what

| Party | Sees | Does not see |
|---|---|---|
| Murena / Nextcloud server | Ciphertext (`pos/`, `hist/`, `keystore.sealed.viewer`), file names, sizes, mtimes, your IP | Any position, `P` |
| Network observer | TLS to Murena; tile requests to `tile.openstreetmap.org` (tile coordinates, so roughly the area you look at) | Trace content |
| OpenStreetMap | Which map tiles you load | Your trace points |
| Local viewer server (`server.js`, 127.0.0.1) | WebDAV login (memory only) and ciphertext it proxies | `P`, plaintext: decryption happens in the renderer |
| Another local process (same OS account) | Can read the process memory and use the keychain as the user (not defended). Cannot call the desktop app's local API without the IPC-delivered token | |
| Another local user (other OS account) | Nothing in the user's profile | |
| A web page in the user's browser | Only what the loopback API accepts (see below) | |

## Controls

- **Loopback only**: the server binds to 127.0.0.1.
- **API guard**: every `/api/*` call needs the `X-HopMap-Client` header, a loopback `Host`/`Origin` and the
  per-launch random `X-HopMap-Token`. The first two stop DNS rebinding and cross-site requests. The token
  stops other local processes: in the desktop app it reaches the window over IPC (preload) and is never
  in the served HTML, so a process that merely connects to the port cannot call the API. In the web
  version (`npm start`) there is no such channel, the token is in the page, and a local process can read
  it: there the protection is against other sites only.
- **CSP**: scripts from this origin only; images from this origin, `data:` and `tile.openstreetmap.org`;
  `connect-src 'self'`; no framing, no forms.
- **Electron**: sandboxed renderer, `will-navigate` and `window.open` go to the system browser,
  IPC handlers check the sender, permissions denied, imports only through the native picker or the
  recorded history.
- **Storage**: `P` and the WebDAV login live in the OS keychain on the desktop app (`safeStorage`).
  On Linux without a keyring (`basic_text` backend) they are kept in memory only. The web version
  never persists them.
- **No telemetry**: nothing is sent anywhere on its own; no Google services.

## Known limits

- **`P` in memory**: JavaScript strings cannot be zeroed. `P` lives in the renderer for the whole
  session (it is needed to re-open the sealed copy when the phone re-seals). Malware running as the
  same OS user can read process memory or use the keychain as the user; the viewer does not defend
  against that.
- **Trace in memory and DOM**: decrypted points are held in the renderer and shown in the page.
  "Download GeoJSON" writes plaintext to disk on purpose.
- **Metadata**: the server learns when the phone re-seals and how large the trace is.
- **Old copies**: Nextcloud versions/trash may keep earlier `keystore.sealed.viewer` files; an old copy
  stays decryptable with the key it was sealed for. Unpairing on the phone does not erase them.
- **Stale copy**: the viewer shows the phone's last sealed snapshot, not a live feed; the status line
  warns when it is more than 6 hours old.
- **WebDAV password**: an app password gives full access to the Murena account's files. Use a dedicated one.
