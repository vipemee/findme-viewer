/**
 * FindMe Viewer — Electron main process.
 *
 * Starts the local server in-process (127.0.0.1 only, random free port)
 * and opens it in a desktop window. The server still decrypts nothing:
 * all decryption happens in the renderer (WebCrypto), no data leaves
 * the machine (OSM tiles are the only external requests).
 *
 * Data folder: FINDME_DATA_DIR env var, default C:\share-murena\FindMe.
 */
'use strict';

const { app, BrowserWindow, ipcMain, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const { startServer } = require('../server.js');

let server = null;
let mainWindow = null;

/* ---------- OS-secret storage of the Murena passphrase ----------
 * safeStorage encrypts with the OS keychain (DPAPI / Keychain / libsecret).
 * The ciphertext lives in userData/account.sealed; the renderer never sees
 * the raw key. If the OS provides no secret service (isEncryptionAvailable
 * false, e.g. headless Linux), the app falls back to memory-only. */

function secretFile() { return path.join(app.getPath('userData'), 'account.sealed'); }

ipcMain.handle('findme-secret-get', () => {
  try {
    if (!safeStorage.isEncryptionAvailable()) return { available: false, value: null };
    const f = secretFile();
    if (!fs.existsSync(f)) return { available: true, value: null };
    return { available: true, value: safeStorage.decryptString(fs.readFileSync(f)) };
  } catch (e) {
    return { available: true, value: null };
  }
});

ipcMain.handle('findme-secret-set', (_e, value) => {
  if (!safeStorage.isEncryptionAvailable() || typeof value !== 'string' || !value) return false;
  fs.writeFileSync(secretFile(), safeStorage.encryptString(value));
  return true;
});

ipcMain.handle('findme-secret-clear', () => {
  try { fs.unlinkSync(secretFile()); } catch (e) { /* not present */ }
  return true;
});

/* Same OS-keychain storage for the WebDAV credentials (server/login/password as JSON),
 * so the desktop app reconnects to the remote workspace without re-asking. */

function webdavFile() { return path.join(app.getPath('userData'), 'webdav.sealed'); }

ipcMain.handle('findme-webdav-get', () => {
  try {
    if (!safeStorage.isEncryptionAvailable()) return { available: false, value: null };
    const f = webdavFile();
    if (!fs.existsSync(f)) return { available: true, value: null };
    return { available: true, value: safeStorage.decryptString(fs.readFileSync(f)) };
  } catch (e) {
    return { available: true, value: null };
  }
});

ipcMain.handle('findme-webdav-set', (_e, value) => {
  if (!safeStorage.isEncryptionAvailable() || typeof value !== 'string' || !value) return false;
  fs.writeFileSync(webdavFile(), safeStorage.encryptString(value));
  return true;
});

ipcMain.handle('findme-webdav-clear', () => {
  try { fs.unlinkSync(webdavFile()); } catch (e) { /* not present */ }
  return true;
});

/* ---------- import history (local file paths) ----------
 * Plain JSON in userData (paths are not secret). The renderer cannot read
 * arbitrary files itself, so re-import goes through findme-import-read. */

function historyFile() { return path.join(app.getPath('userData'), 'import-history.json'); }

function readHistory() {
  try { return JSON.parse(fs.readFileSync(historyFile(), 'utf8')); } catch (e) { return []; }
}

ipcMain.handle('findme-history-list', () => readHistory());

ipcMain.handle('findme-history-add', (_e, p) => {
  if (typeof p !== 'string' || !p) return readHistory();
  const h = [p, ...readHistory().filter((x) => x !== p)].slice(0, 20);
  try { fs.writeFileSync(historyFile(), JSON.stringify(h, null, 2)); } catch (e) { /* ignore */ }
  return h;
});

ipcMain.handle('findme-import-read', (_e, p) => {
  try {
    if (typeof p !== 'string' || !fs.existsSync(p) || !fs.statSync(p).isFile()) return null;
    return { name: path.basename(p), text: fs.readFileSync(p, 'utf8') };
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
  const port = server.address().port;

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
    },
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  await mainWindow.loadURL(`http://127.0.0.1:${port}/`);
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
