const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, data) => callback(data);
  ipcRenderer.on(channel, listener);
  return () => { ipcRenderer.removeListener(channel, listener); };
}

contextBridge.exposeInMainWorld('reelDesktop', {
  isDesktop: true,
  setNotificationUser: user => ipcRenderer.send('notification-user', user),
  notifyShot: task => ipcRenderer.send('notify-shot', task),
  openTodoWindow: () => ipcRenderer.send('open-todo-window'),
  setWindowMode: (mode) => ipcRenderer.send('set-window-mode', mode),
  openConfigFile: () => ipcRenderer.send('open-config-file'),
  openExternalUrl: (url) => ipcRenderer.send('open-external-url', url),
  rediscoverHost: () => ipcRenderer.invoke('rediscover-host'),
  retryDiscover: () => ipcRenderer.send('retry-discover'),
  startFileDrag: (filePath) => ipcRenderer.send('start-file-drag', filePath),
  closeTodoWindow: () => ipcRenderer.send('close-todo-window'),
  minimizeTodoWindow: () => ipcRenderer.send('minimize-todo-window'),
  focusMainShot: (payload) => ipcRenderer.send('focus-main-shot', payload),
  onFocusShot: (cb) => subscribe('focus-shot', cb),
  checkForUpdate: () => ipcRenderer.invoke('check-for-update'),
  downloadAndInstallUpdate: (downloadUrl, assetName) => ipcRenderer.invoke('download-and-install-update', { downloadUrl, assetName }),
  onUpdateProgress: (cb) => subscribe('update-progress', cb),
  saveLocalBackup: (payload) => ipcRenderer.invoke('save-local-backup', payload),
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  authStartHost: (phone, password, remember) => ipcRenderer.invoke('auth-start-host', { phone, password, remember }),
  getRememberedLogin: () => ipcRenderer.invoke('get-remembered-login'),
  rememberLogin: credentials => ipcRenderer.invoke('remember-login', credentials),
  consumeHostLogin: () => ipcRenderer.invoke('consume-host-login'),
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  syncAdminsCache: (admins) => ipcRenderer.send('sync-admins-cache', admins),
  connectToServer: (url) => ipcRenderer.invoke('connect-to-server', url)
});
