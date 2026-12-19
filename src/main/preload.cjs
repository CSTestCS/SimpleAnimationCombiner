// Safe bridge between the renderer and the main process.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('sac', {
  openModel: (title) => ipcRenderer.invoke('open-model', title),
  openFiles: (title, extensions, multi) => ipcRenderer.invoke('open-files', { title, extensions, multi }),
  readModel: (filePath) => ipcRenderer.invoke('read-model', filePath),
  saveFile: (defaultName, data, filters) => ipcRenderer.invoke('save-file', { defaultName, data, filters }),
  openJson: () => ipcRenderer.invoke('open-json'),
  showError: (message) => ipcRenderer.invoke('show-error', message),
  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch (e) { return ''; } },
  onMenu: (fn) => ipcRenderer.on('menu', (_e, cmd) => fn(cmd)),
});
