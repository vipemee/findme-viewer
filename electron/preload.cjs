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

contextBridge.exposeInMainWorld('electronSecret', {
  get: () => ipcRenderer.invoke('findme-secret-get'),
  set: (v) => ipcRenderer.invoke('findme-secret-set', v),
  clear: () => ipcRenderer.invoke('findme-secret-clear'),
});

contextBridge.exposeInMainWorld('electronWebdav', {
  get: () => ipcRenderer.invoke('findme-webdav-get'),
  set: (v) => ipcRenderer.invoke('findme-webdav-set', v),
  clear: () => ipcRenderer.invoke('findme-webdav-clear'),
});

contextBridge.exposeInMainWorld('electronStore', {
  pickImport: () => ipcRenderer.invoke('findme-import-pick'), // { name, text } | null
  historyList: () => ipcRenderer.invoke('findme-history-list'),
  readImport: (p) => ipcRenderer.invoke('findme-import-read', p),
});
