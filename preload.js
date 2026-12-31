'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getState: () => ipcRenderer.invoke('state:get'),
  setBackend: (url) => ipcRenderer.invoke('settings:setBackend', url),
  pickFolder: () => ipcRenderer.invoke('folder:pick'),
  pickSaveLocation: () => ipcRenderer.invoke('folder:pickSave'),
  startHost: () => ipcRenderer.invoke('sync:host'),
  join: (opts) => ipcRenderer.invoke('sync:join', opts),
  stop: () => ipcRenderer.invoke('sync:stop'),
  list: (rel) => ipcRenderer.invoke('fs:list', rel),
  dirs: (rel) => ipcRenderer.invoke('fs:dirs', rel),
  open: (rel) => ipcRenderer.invoke('fs:open', rel),
  openFolder: (rel) => ipcRenderer.invoke('fs:openFolder', rel),
  copy: (text) => ipcRenderer.invoke('clip:write', text),
  onState: (cb) => ipcRenderer.on('state', (e, s) => cb(s)),
  onFsChanged: (cb) => ipcRenderer.on('fs-changed', () => cb()),
});
