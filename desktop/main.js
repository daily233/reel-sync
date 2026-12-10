const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');

const SERVER_URL = process.env.REELSYNC_SERVER || 'http://127.0.0.1:3456';
const ICON_PATH = path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');

let mainWin = null;
let todoWin = null;

function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 1440,
    height: 880,
    minWidth: 1080,
    minHeight: 680,
    title: 'ReelSync 镜联 - 多人联动镜头审核工具',
    icon: ICON_PATH,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  mainWin.setMenuBarVisibility(false);
  mainWin.loadURL(SERVER_URL);
  mainWin.on('closed', () => {
    mainWin = null;
    if (todoWin) todoWin.close();
  });
}

function createTodoWindow() {
  if (todoWin) {
    todoWin.focus();
    return;
  }
  todoWin = new BrowserWindow({
    width: 360,
    height: 460,
    alwaysOnTop: true,
    frame: true,
    resizable: true,
    title: 'ReelSync - 桌面置顶待办',
    icon: ICON_PATH,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  todoWin.setMenuBarVisibility(false);
  todoWin.loadURL(`${SERVER_URL}/?mode=todo`);
  todoWin.on('closed', () => { todoWin = null; });
}

ipcMain.on('open-todo-window', () => createTodoWindow());

// 原生文件拖出：把共享盘上的无损原图/序列帧直接拖入 PS / AE / PR
ipcMain.on('start-file-drag', (event, filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    event.sender.startDrag({
      file: filePath,
      icon: path.join(__dirname, '..', 'assets', 'icon.png')
    });
  }
});

app.whenReady().then(() => {
  createMainWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
