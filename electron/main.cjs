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

const { app, BrowserWindow } = require('electron');
const { startServer } = require('../server.js');

let server = null;
let mainWindow = null;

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
    dataDir: process.env.FINDME_DATA_DIR || undefined, // undefined → default folder
    port: 0, // random free port: never clashes with a running `npm start`
  });
  const port = server.address().port;

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    title: 'FindMe Viewer',
    autoHideMenuBar: true,
    webPreferences: {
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
