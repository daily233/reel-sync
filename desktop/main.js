const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs');

const ICON_PATH = path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
const APP_VERSION = require(path.join(__dirname, '..', 'package.json')).version;

// 读取或自动生成配置文件 reelsync.config.json（优先放在 userData 确保可写，若 exe 同目录有也自动读取）
function loadOrCreateConfig() {
  const defaultCfg = {
    mode: 'host',             // 'host' = 本机内置启动服务端；'client' = 连接局域网远程服务端
    serverUrl: '',            // client 模式时填主控电脑地址，如 http://192.168.1.50:3456
    port: 3456,
    autoCheckUpdate: true,
    githubRepo: 'daily233/reel-sync',
    githubToken: ''           // 私密仓库检测更新时可填 GitHub Token（留空则直接打开 Releases 页面）
  };

  const exeDir = app.isPackaged ? path.dirname(app.getPath('exe')) : path.join(__dirname, '..');
  const portableCfgPath = path.join(exeDir, 'reelsync.config.json');
  const userCfgPath = path.join(app.getPath('userData'), 'reelsync.config.json');

  // 兼容旧版 server.txt
  const legacyServerTxt = path.join(exeDir, 'server.txt');
  if (fs.existsSync(legacyServerTxt)) {
    const line = fs.readFileSync(legacyServerTxt, 'utf8').trim();
    if (line.startsWith('http')) defaultCfg.serverUrl = line;
  }

  let cfgPath = fs.existsSync(portableCfgPath) ? portableCfgPath : userCfgPath;
  if (!fs.existsSync(cfgPath)) {
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(defaultCfg, null, 2), 'utf8');
    return { cfg: defaultCfg, cfgPath };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return { cfg: { ...defaultCfg, ...parsed }, cfgPath };
  } catch {
    return { cfg: defaultCfg, cfgPath };
  }
}

let serverUrl = 'http://127.0.0.1:3456';
let activeCfgPath = '';
let mainWin = null;
let todoWin = null;

function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 1440,
    height: 880,
    minWidth: 1080,
    minHeight: 680,
    title: `ReelSync 镜联 v${APP_VERSION}`,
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
ipcMain.on('open-config-file', () => { if (activeCfgPath) shell.openPath(activeCfgPath); });
ipcMain.on('open-external-url', (_e, url) => { if (url) shell.openExternal(url); });
ipcMain.on('start-file-drag', (event, filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    event.sender.startDrag({ file: filePath, icon: path.join(__dirname, '..', 'assets', 'icon.png') });
  }
});

app.whenReady().then(() => {
  const { cfg, cfgPath } = loadOrCreateConfig();
  activeCfgPath = cfgPath;
  process.env.REELSYNC_CONFIG_PATH = cfgPath;

  const remote = process.env.REELSYNC_SERVER || (cfg.serverUrl && cfg.serverUrl.startsWith('http') ? cfg.serverUrl : '');
  if (remote) {
    serverUrl = remote;
    createMainWindow();
  } else {
    process.env.PORT = String(cfg.port || 3456);
    process.env.REELSYNC_DATA_DIR = path.join(app.getPath('userData'), 'data');
    serverUrl = `http://127.0.0.1:${process.env.PORT}`;
    require(path.join(__dirname, '..', 'server', 'index.js'));
    setTimeout(createMainWindow, 600);
  }
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createMainWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
