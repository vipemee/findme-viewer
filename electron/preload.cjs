/**
 * Preload — exposes a minimal, explicit bridge to the renderer:
 *  - OS-secret (keychain) storage for the Murena passphrase;
 *  - import history (local file paths) + re-reading those files.
 * contextIsolation stays on; nodeIntegration stays off.
 */
'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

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
  pathForFile: (file) => webUtils.getPathForFile(file),
  historyList: () => ipcRenderer.invoke('findme-history-list'),
  historyAdd: (p) => ipcRenderer.invoke('findme-history-add', p),
  readImport: (p) => ipcRenderer.invoke('findme-import-read', p),
});
