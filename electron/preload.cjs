/**
 * Preload — exposes a minimal, explicit bridge to the renderer:
 *  - OS-secret (keychain) storage for the Murena passphrase and WebDAV login;
 *  - import: native file picker (main process) + "Recent imports" re-read.
 * The renderer never gets a path it can read from; the main process checks
 * the sender of every call (see electron/main.cjs).
 * contextIsolation and sandbox stay on; nodeIntegration stays off.
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Token of the local API (see server.js): only this window gets it.
contextBridge.exposeInMainWorld('hopmapApiToken', ipcRenderer.sendSync('hopmap-api-token'));

contextBridge.exposeInMainWorld('electronSecret', {
  get: () => ipcRenderer.invoke('hopmap-secret-get'),
  set: (v) => ipcRenderer.invoke('hopmap-secret-set', v),
  clear: () => ipcRenderer.invoke('hopmap-secret-clear'),
});

contextBridge.exposeInMainWorld('electronWebdav', {
  get: () => ipcRenderer.invoke('hopmap-webdav-get'),
  set: (v) => ipcRenderer.invoke('hopmap-webdav-set', v),
  clear: () => ipcRenderer.invoke('hopmap-webdav-clear'),
});

contextBridge.exposeInMainWorld('electronStore', {
  pickImport: () => ipcRenderer.invoke('hopmap-import-pick'), // { name, text } | null
  historyList: () => ipcRenderer.invoke('hopmap-history-list'),
  readImport: (p) => ipcRenderer.invoke('hopmap-import-read', p),
});
