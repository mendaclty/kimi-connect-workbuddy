const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kcwDesktop', {
  getVersion: () => ipcRenderer.invoke('kcw:get-version'),
  getRuntime: () => ipcRenderer.invoke('kcw:get-runtime'),
  openExternal: (url) => ipcRenderer.invoke('kcw:open-external', url),
  openPath: (target) => ipcRenderer.invoke('kcw:open-path', target),
  checkForUpdates: () => ipcRenderer.invoke('kcw:check-updates'),
  downloadUpdate: () => ipcRenderer.invoke('kcw:download-update'),
  installUpdate: () => ipcRenderer.invoke('kcw:install-update'),
  onUpdateStatus: (cb) => {
    const fn = (_e, payload) => cb(payload);
    ipcRenderer.on('kcw:update-status', fn);
    return () => ipcRenderer.removeListener('kcw:update-status', fn);
  },
});
