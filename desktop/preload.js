const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('reelDesktop', {
  isDesktop: true,
  openTodoWindow: () => ipcRenderer.send('open-todo-window'),
  setWindowMode: (mode) => ipcRenderer.send('set-window-mode', mode),
  openConfigFile: () => ipcRenderer.send('open-config-file'),
  openExternalUrl: (url) => ipcRenderer.send('open-external-url', url),
  retryDiscover: () => ipcRenderer.send('retry-discover'),
  promoteToHost: () => ipcRenderer.send('promote-to-host'),
  startFileDrag: (filePath) => ipcRenderer.send('start-file-drag', filePath),
  closeTodoWindow: () => ipcRenderer.send('close-todo-window'),
  minimizeTodoWindow: () => ipcRenderer.send('minimize-todo-window'),
  focusMainShot: (payload) => ipcRenderer.send('focus-main-shot', payload),
  onFocusShot: (cb) => ipcRenderer.on('focus-shot', (_e, payload) => cb(payload)),
  downloadAndInstallUpdate: (downloadUrl, assetName) => ipcRenderer.invoke('download-and-install-update', { downloadUrl, assetName }),
  onUpdateProgress: (cb) => ipcRenderer.on('update-progress', (_e, data) => cb(data)),
  saveLocalBackup: (payload) => ipcRenderer.invoke('save-local-backup', payload),
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  authStartHost: (phone, password) => ipcRenderer.invoke('auth-start-host', { phone, password }),
  syncAdminsCache: (admins) => ipcRenderer.send('sync-admins-cache', admins),
  connectToServer: (url) => ipcRenderer.invoke('connect-to-server', url)
});
