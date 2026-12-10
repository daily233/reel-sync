const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const dgram = require('dgram');

const ICON_PATH = path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
const PKG = require(path.join(__dirname, '..', 'package.json'));
const APP_VERSION = PKG.version;
const BUILTIN_MODE = PKG.reelSyncMode || 'client'; // 由主机端/组员端打包决定，零配置！

function loadOrCreateConfig() {
  const defaultCfg = {
    mode: BUILTIN_MODE,
    serverUrl: 'http://192.168.20.143:3456',
    port: 3456,
    autoCheckUpdate: true,
    githubRepo: 'daily233/reel-sync-releases',
    githubToken: ''
  };
  const exeDir = app.isPackaged ? path.dirname(app.getPath('exe')) : path.join(__dirname, '..');
  const portableCfgPath = path.join(exeDir, 'reelsync.config.json');
  const userCfgPath = path.join(app.getPath('userData'), 'reelsync.config.json');

  let cfgPath = fs.existsSync(portableCfgPath) ? portableCfgPath : userCfgPath;
  if (!fs.existsSync(cfgPath)) {
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(defaultCfg, null, 2), 'utf8');
    return { cfg: defaultCfg, cfgPath };
  }
  try {
    return { cfg: { ...defaultCfg, ...JSON.parse(fs.readFileSync(cfgPath, 'utf8')) }, cfgPath };
  } catch {
    return { cfg: defaultCfg, cfgPath };
  }
}

// 局域网 UDP 自动发现主控服务端（最多等待 timeoutMs 毫秒）
function discoverLanHost(timeoutMs = 2500) {
  return new Promise((resolve) => {
    let settled = false;
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const done = (url) => {
      if (settled) return;
      settled = true;
      try { sock.close(); } catch {}
      resolve(url);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    sock.on('message', (buf) => {
      try {
        const data = JSON.parse(buf.toString('utf8'));
        if (data.app === 'ReelSync' && data.url) { clearTimeout(timer); done(data.url); }
      } catch {}
    });
    sock.on('error', () => { clearTimeout(timer); done(null); });
    sock.bind(41234);
  });
}

let serverUrl = '';
let activeCfgPath = '';
let activeCfg = null;
let mainWin = null;
let todoWin = null;

function ensureMainWin() {
  if (mainWin) return mainWin;
  mainWin = new BrowserWindow({
    width: 440, height: 520, minWidth: 420, minHeight: 460,
    title: `ReelSync 镜联 v${APP_VERSION}`, icon: ICON_PATH,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  mainWin.setMenuBarVisibility(false);
  mainWin.on('closed', () => { mainWin = null; if (todoWin) todoWin.close(); });
  return mainWin;
}

ipcMain.on('set-window-mode', (_e, mode) => {
  if (!mainWin) return;
  if (mode === 'login') {
    mainWin.setMinimumSize(420, 460);
    mainWin.setSize(440, 520);
    mainWin.center();
  } else {
    mainWin.setMinimumSize(1080, 680);
    mainWin.setSize(1440, 880);
    mainWin.center();
  }
});

function createTodoWindow() {
  if (!serverUrl) return;
  if (todoWin) { todoWin.focus(); return; }
  todoWin = new BrowserWindow({
    width: 350, height: 460, alwaysOnTop: true, frame: false, resizable: true,
    title: 'ReelSync - 桌面置顶待办', icon: ICON_PATH,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  todoWin.setMenuBarVisibility(false);
  todoWin.loadURL(`${serverUrl}/?mode=todo`);
  todoWin.on('closed', () => { todoWin = null; });
}

async function isServerAlive(url) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 1800);
    const r = await fetch(`${url.replace(/\/+$/, '')}/api/info`, { signal: ctrl.signal });
    clearTimeout(t);
    return r.ok;
  } catch { return false; }
}

async function startClientFlow() {
  const win = ensureMainWin();
  if (process.env.REELSYNC_SERVER) {
    serverUrl = process.env.REELSYNC_SERVER.trim();
    win.loadURL(serverUrl);
    return;
  }
  if (activeCfg.serverUrl && activeCfg.serverUrl.startsWith('http')) {
    const candidate = activeCfg.serverUrl.trim().replace(/\/+$/, '');
    if (await isServerAlive(candidate)) {
      serverUrl = candidate;
      win.loadURL(serverUrl);
      return;
    }
  }
  const found = await discoverLanHost(2000);
  if (found) {
    serverUrl = found;
    win.loadURL(serverUrl);
  } else {
    win.loadFile(path.join(__dirname, '..', 'web', 'index.html'), { query: { offline: '1' } });
  }
}

function startHostFlow() {
  const win = ensureMainWin();
  process.env.PORT = String(activeCfg.port || 3456);
  process.env.REELSYNC_DATA_DIR = path.join(app.getPath('userData'), 'data');
  serverUrl = `http://127.0.0.1:${process.env.PORT}`;
  require(path.join(__dirname, '..', 'server', 'index.js'));
  setTimeout(() => win.loadURL(serverUrl), 600);
}

ipcMain.on('open-todo-window', () => createTodoWindow());
ipcMain.on('close-todo-window', () => { if (todoWin && !todoWin.isDestroyed()) todoWin.close(); });
ipcMain.on('minimize-todo-window', () => { if (todoWin && !todoWin.isDestroyed()) todoWin.minimize(); });
ipcMain.on('focus-main-shot', (_e, payload) => {
  if (mainWin && !mainWin.isDestroyed()) {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show();
    mainWin.focus();
    mainWin.webContents.send('focus-shot', payload);
  }
});
ipcMain.on('open-config-file', () => { if (activeCfgPath) shell.openPath(activeCfgPath); });
ipcMain.on('open-external-url', (_e, url) => { if (url) shell.openExternal(url); });
ipcMain.handle('download-and-install-update', async (_e, { downloadUrl, assetName }) => {
  try {
    const dest = path.join(os.tmpdir(), assetName || `ReelSync-Update-${Date.now()}.exe`);
    const resp = await fetch(downloadUrl, { headers: { 'User-Agent': 'ReelSync-App' } });
    if (!resp.ok || !resp.body) return { ok: false, error: `下载失败 (HTTP ${resp.status})` };
    const total = Number(resp.headers.get('content-length') || 0);
    let downloaded = 0;
    const ws = fs.createWriteStream(dest);
    const reader = resp.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      ws.write(Buffer.from(value));
      downloaded += value.length;
      if (mainWin && !mainWin.isDestroyed()) {
        const percent = total ? Math.min(100, Math.round((downloaded / total) * 100)) : 0;
        mainWin.webContents.send('update-progress', {
          percent,
          downloadedMB: (downloaded / 1048576).toFixed(1),
          totalMB: total ? (total / 1048576).toFixed(1) : '?'
        });
      }
    }
    await new Promise((resolve, reject) => { ws.on('finish', resolve); ws.on('error', reject); ws.end(); });
    const { spawn } = require('child_process');
    const batPath = path.join(os.tmpdir(), `reelsync-update-${Date.now()}.cmd`);
    const exePath = process.execPath;
    const bat = `@echo off\r\ntimeout /t 2 /nobreak >nul\r\nstart "" /wait "${dest}" /S\r\nstart "" "${exePath}"\r\ndel "%~f0"\r\n`;
    fs.writeFileSync(batPath, bat, 'utf8');
    spawn('cmd.exe', ['/c', batPath], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    setTimeout(() => app.quit(), 500);
    return { ok: true, dest };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
ipcMain.handle('save-local-backup', async (_e, { localDir, makerName, stageLabel, shotId, files }) => {
  try {
    if (!localDir || !Array.isArray(files) || !files.length) return { ok: false };
    const dir = path.join(localDir, makerName || '未命名', stageLabel || '初稿');
    fs.mkdirSync(dir, { recursive: true });
    const saved = [];
    files.forEach((f, idx) => {
      const ext = path.extname(f.name || '.png') || '.png';
      const outName = `${shotId}_${idx + 1}${ext}`;
      const outPath = path.join(dir, outName);
      const b64 = String(f.dataUrl || '').replace(/^data:[^;]+;base64,/, '');
      if (b64) {
        fs.writeFileSync(outPath, Buffer.from(b64, 'base64'));
        saved.push(outPath);
      }
    });
    return { ok: true, count: saved.length, dir };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
ipcMain.handle('pick-folder', async () => {
  const { dialog } = require('electron');
  const res = await dialog.showOpenDialog(mainWin || undefined, { properties: ['openDirectory', 'dontAddToRecent'] });
  if (res.canceled || !res.filePaths.length) return '';
  return res.filePaths[0];
});
ipcMain.on('retry-discover', () => startClientFlow());
function getAdminsCachePath() {
  return path.join(app.getPath('userData'), 'reelsync.admins.json');
}
function loadAuthorizedAdmins() {
  const list = [{ phone: '16606620702', password: '456963', name: '管理员' }];
  try {
    const p = getAdminsCachePath();
    if (fs.existsSync(p)) {
      const cached = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (Array.isArray(cached)) cached.forEach(a => { if (a?.phone && a?.password) list.push(a); });
    }
  } catch {}
  try {
    const dbPath = path.join(app.getPath('userData'), 'reelsync.json');
    if (fs.existsSync(dbPath)) {
      const d = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
      (d.users || []).filter(u => u.status !== 'pending' && u.perms && (u.perms.all || u.perms.manage)).forEach(u => list.push({ phone: u.phone, password: u.password, name: u.name }));
    }
  } catch {}
  return list;
}
ipcMain.on('sync-admins-cache', (_e, admins) => {
  try {
    if (Array.isArray(admins)) fs.writeFileSync(getAdminsCachePath(), JSON.stringify(admins, null, 2), 'utf8');
  } catch {}
});
ipcMain.handle('auth-start-host', async (_e, { phone, password }) => {
  try {
    const admins = loadAuthorizedAdmins();
    const matched = admins.find(a => String(a.phone) === String(phone).trim() && String(a.password) === String(password));
    if (!matched) {
      return { ok: false, error: '认证失败：账号密码错误，或你不是已授权的管理员（无权启动主机）' };
    }
    activeCfg.mode = 'host';
    try { fs.writeFileSync(activeCfgPath, JSON.stringify(activeCfg, null, 2), 'utf8'); } catch {}
    const win = ensureMainWin();
    process.env.PORT = String(activeCfg.port || 3456);
    process.env.REELSYNC_DATA_DIR = path.join(app.getPath('userData'), 'data');
    serverUrl = `http://127.0.0.1:${process.env.PORT}`;
    require(path.join(__dirname, '..', 'server', 'index.js'));
    const q = `?autophone=${encodeURIComponent(String(phone).trim())}&autopwd=${encodeURIComponent(String(password))}`;
    setTimeout(() => win.loadURL(`${serverUrl}/${q}`), 600);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `启动主机失败：${err.message}` };
  }
});
ipcMain.handle('connect-to-server', async (_e, rawUrl) => {
  let u = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!u) return { ok: false, error: '请输入主机地址' };
  if (!/^https?:\/\//i.test(u)) u = `http://${u}`;
  if (!/:\d+$/.test(u)) u = `${u}:3456`;
  const alive = await isServerAlive(u);
  if (!alive) return { ok: false, error: `无法连接到 ${u}，请确认该主机已启动` };
  activeCfg.serverUrl = u;
  try { fs.writeFileSync(activeCfgPath, JSON.stringify(activeCfg, null, 2), 'utf8'); } catch {}
  serverUrl = u;
  ensureMainWin().loadURL(serverUrl);
  return { ok: true, url: u };
});
ipcMain.on('start-file-drag', (event, filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    const { nativeImage } = require('electron');
    const iconImg = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png')).resize({ width: 48, height: 48 });
    event.sender.startDrag({ file: path.resolve(filePath), icon: iconImg });
  }
});

app.whenReady().then(async () => {
  const res = loadOrCreateConfig();
  activeCfg = res.cfg;
  activeCfgPath = res.cfgPath;
  process.env.REELSYNC_CONFIG_PATH = activeCfgPath;

  // 统一单端启动逻辑：先搜局域网在线主机；若本机已设为 host 且局域网无其他主机，则自动启动为主机；否则进入客户端/等待认证页
  if (activeCfg.mode === 'host') {
    const existing = await discoverLanHost(1500);
    if (existing) {
      serverUrl = existing;
      ensureMainWin().loadURL(serverUrl);
    } else {
      startHostFlow();
    }
  } else {
    startClientFlow();
  }

  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) ensureMainWin(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
