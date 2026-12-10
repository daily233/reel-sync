const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('reelDesktop', {
  isDesktop: true,
  openTodoWindow: () => ipcRenderer.send('open-todo-window'),
  openConfigFile: () => ipcRenderer.send('open-config-file'),
  openExternalUrl: (url) => ipcRenderer.send('open-external-url', url),
  startFileDrag: (filePath) => ipcRenderer.send('start-file-drag', filePath)
});
