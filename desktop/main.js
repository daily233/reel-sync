const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');

const ICON_PATH = path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');

// 读取同目录下的 server.txt（组员只需在 exe 同目录放一个 server.txt 写上 http://主控IP:3456 即可连局域网服务端）
function resolveServerUrl() {
  if (process.env.REELSYNC_SERVER) return process.env.REELSYNC_SERVER.trim();
  const exeDir = app.isPackaged ? path.dirname(app.getPath('exe')) : path.join(__dirname, '..');
  const cfgFile = path.join(exeDir, 'server.txt');
  if (fs.existsSync(cfgFile)) {
    const line = fs.readFileSync(cfgFile, 'utf8').trim();
    if (line.startsWith('http')) return line;
  }
  return null; // 未指定远程地址时，自动在本机内置启动局域网服务端
}

let serverUrl = 'http://127.0.0.1:3456';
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
  mainWin.loadURL(serverUrl);
  mainWin.on('closed', () => {
    mainWin = null;
    if (todoWin) todoWin.close();
  });
}

function createTodoWindow() {
  if (todoWin) { todoWin.focus(); return; }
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
  todoWin.loadURL(`${serverUrl}/?mode=todo`);
  todoWin.on('closed', () => { todoWin = null; });
}

ipcMain.on('open-todo-window', () => createTodoWindow());
ipcMain.on('start-file-drag', (event, filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    event.sender.startDrag({ file: filePath, icon: path.join(__dirname, '..', 'assets', 'icon.png') });
  }
});

app.whenReady().then(() => {
  const remote = resolveServerUrl();
  if (remote) {
    serverUrl = remote;
    createMainWindow();
  } else {
    // 内置启动局域网服务端，双击 exe 即可同时跑服务端+桌面端！
    process.env.REELSYNC_DATA_DIR = path.join(app.getPath('userData'), 'data');
    require(path.join(__dirname, '..', 'server', 'index.js'));
    setTimeout(createMainWindow, 600);
  }
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createMainWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
