/**
 * FindMe Viewer — Electron main process.
 *
 * Starts the local server in-process (127.0.0.1 only, random free port)
 * and opens it in a desktop window. The server still decrypts nothing:
 * all decryption happens in the renderer (WebCrypto), no data leaves
 * the machine (OSM tiles are the only external requests).
 *
 * Security boundary (FINDME_WORKPLAN W0-4):
 *  - every IPC handler checks that the call comes from the main frame of
 *    the app's own loopback origin;
 *  - the window never navigates away from the app origin: external links
 *    open in the system browser (http/https only);
 *  - local files are read only when the user picked them in a native dialog
 *    opened by this process (paths are remembered in import-history.json).
 */
'use strict';

const { app, BrowserWindow, ipcMain, safeStorage, dialog, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { startServer } = require('../server.js');

const MAX_IMPORT_BYTES = 50 * 1024 * 1024; // a backup export is a few MB at most
const IMPORT_EXT = /\.(json|geojson)$/i;

let server = null;
let mainWindow = null;
let appOrigin = null; // e.g. http://127.0.0.1:53124, set once the server listens

/* ---------- IPC guard ----------
 * Only the main frame of our own window, at our own origin, may call the bridge. */

function isTrustedSender(event) {
  try {
    if (!mainWindow || !appOrigin) return false;
    const frame = event.senderFrame;
    if (!frame || frame !== mainWindow.webContents.mainFrame) return false;
    return new URL(frame.url).origin === appOrigin;
  } catch (e) { return false; }
}

function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedSender(event)) throw new Error('IPC refused: untrusted sender');
    return fn(event, ...args);
  });
}

/* ---------- navigation / external links ---------- */

function isAppUrl(url) {
  try { return new URL(url).origin === appOrigin; } catch (e) { return false; }
}

function openExternalSafe(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') shell.openExternal(u.href);
  } catch (e) { /* not a URL: ignore */ }
}

/* ---------- OS-secret storage of the Murena passphrase ----------
 * safeStorage encrypts with the OS keychain (DPAPI / Keychain / libsecret).
 * The ciphertext lives in userData/account.sealed; the renderer never sees
 * the raw key. If the OS provides no secret service (isEncryptionAvailable
 * false, e.g. headless Linux), the app falls back to memory-only. */

function secretFile() { return path.join(app.getPath('userData'), 'account.sealed'); }

handle('findme-secret-get', () => {
  try {
    if (!safeStorage.isEncryptionAvailable()) return { available: false, value: null };
    const f = secretFile();
    if (!fs.existsSync(f)) return { available: true, value: null };
    return { available: true, value: safeStorage.decryptString(fs.readFileSync(f)) };
  } catch (e) {
    return { available: true, value: null };
  }
});

handle('findme-secret-set', (_e, value) => {
  if (!safeStorage.isEncryptionAvailable() || typeof value !== 'string' || !value) return false;
  fs.writeFileSync(secretFile(), safeStorage.encryptString(value));
  return true;
});

handle('findme-secret-clear', () => {
  try { fs.unlinkSync(secretFile()); } catch (e) { /* not present */ }
  return true;
});

/* Same OS-keychain storage for the WebDAV credentials (server/login/password as JSON),
 * so the desktop app reconnects to the remote workspace without re-asking. */

function webdavFile() { return path.join(app.getPath('userData'), 'webdav.sealed'); }

handle('findme-webdav-get', () => {
  try {
    if (!safeStorage.isEncryptionAvailable()) return { available: false, value: null };
    const f = webdavFile();
    if (!fs.existsSync(f)) return { available: true, value: null };
    return { available: true, value: safeStorage.decryptString(fs.readFileSync(f)) };
  } catch (e) {
    return { available: true, value: null };
  }
});

handle('findme-webdav-set', (_e, value) => {
  if (!safeStorage.isEncryptionAvailable() || typeof value !== 'string' || !value) return false;
  fs.writeFileSync(webdavFile(), safeStorage.encryptString(value));
  return true;
});

handle('findme-webdav-clear', () => {
  try { fs.unlinkSync(webdavFile()); } catch (e) { /* not present */ }
  return true;
});

/* ---------- import history ----------
 * Plain JSON in userData (paths are not secret). Entries are written ONLY by
 * this process, when the user picks a file in the native dialog below. */

function historyFile() { return path.join(app.getPath('userData'), 'import-history.json'); }

function readHistory() {
  try {
    const h = JSON.parse(fs.readFileSync(historyFile(), 'utf8'));
    return Array.isArray(h) ? h.filter((p) => typeof p === 'string') : [];
  } catch (e) { return []; }
}

function addHistory(p) {
  const h = [p, ...readHistory().filter((x) => x !== p)].slice(0, 20);
  try { fs.writeFileSync(historyFile(), JSON.stringify(h, null, 2)); } catch (e) { /* ignore */ }
  return h;
}

function readImportFile(p) {
  const st = fs.statSync(p);
  if (!st.isFile() || st.size > MAX_IMPORT_BYTES) return null;
  return { name: path.basename(p), text: fs.readFileSync(p, 'utf8') };
}

handle('findme-history-list', () => readHistory());

/* The user picks a backup/GeoJSON file in a native dialog opened by the main process. */
handle('findme-import-pick', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Import a FindMe backup or GeoJSON trace',
    properties: ['openFile'],
    filters: [{ name: 'FindMe backup / GeoJSON', extensions: ['json', 'geojson'] }],
  });
  if (res.canceled || !res.filePaths.length) return null;
  const p = res.filePaths[0];
  const data = readImportFile(p);
  if (data) addHistory(p);
  return data;
});

/* Re-import from "Recent imports": only paths that a dialog pick recorded in history. */
handle('findme-import-read', (_e, p) => {
  try {
    if (typeof p !== 'string' || !IMPORT_EXT.test(p) || !readHistory().includes(p)) return null;
    if (!fs.existsSync(p)) return null;
    return readImportFile(p);
  } catch (e) { return null; }
});

// One instance only: a second launch just focuses the existing window.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

async function createWindow() {
  server = await startServer({
    port: 0, // random free port: never clashes with a running `npm start`
  });
  appOrigin = `http://127.0.0.1:${server.address().port}`;

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    title: 'FindMe Viewer',
    icon: path.join(__dirname, 'icon.png'), // same pin icon as the FindMe Android app
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const wc = mainWindow.webContents;
  wc.on('will-navigate', (e, url) => {
    if (!isAppUrl(url)) { e.preventDefault(); openExternalSafe(url); }
  });
  wc.setWindowOpenHandler(({ url }) => { openExternalSafe(url); return { action: 'deny' }; });
  // Deny every permission request (camera, geolocation, notifications...): the viewer needs none.
  wc.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  mainWindow.on('closed', () => { mainWindow = null; });
  await mainWindow.loadURL(`${appOrigin}/`);
}

app.whenReady().then(() => {
  if (gotLock) createWindow();
});

app.on('window-all-closed', () => {
  if (server) server.close();
  app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && gotLock) createWindow();
});
