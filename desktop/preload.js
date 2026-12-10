const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('reelDesktop', {
  isDesktop: true,
  openTodoWindow: () => ipcRenderer.send('open-todo-window'),
  startFileDrag: (filePath) => ipcRenderer.send('start-file-drag', filePath)
});
