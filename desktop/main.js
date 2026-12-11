const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const dgram = require('dgram');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { fileURLToPath } = require('url');

const OFFLINE_PAGE = path.join(__dirname, '..', 'web', 'index.html');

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
  const portableCfgPath = path.join(process.env.PORTABLE_EXECUTABLE_DIR || exeDir, 'reelsync.config.json');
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

function httpUrl(raw) {
  try {
    const url = new URL(raw);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url;
  } catch {}
  return null;
}

// 局域网 UDP 自动发现主控服务端
function discoverLanHost(timeoutMs = 2500) {
  return new Promise((resolve) => {
    let settled = false;
    let checking = false;
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const done = (url) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.close(); } catch {}
      resolve(url);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    sock.on('message', async (buf) => {
      if (settled || checking) return;
      let url;
      try {
        const data = JSON.parse(buf.toString('utf8'));
        if (data.app === 'ReelSync') url = httpUrl(data.url);
      } catch {}
      if (!url) return;
      checking = true;
      if (await isServerAlive(url.origin)) done(url.origin);
      checking = false;
    });
    sock.on('error', () => done(null));
    sock.bind(41234);
  });
}

let serverUrl = '';
let activeCfgPath = '';
let activeCfg = null;
let mainWin = null;
let todoWin = null;
let connectionAttempt = 0;
let hostStartup = null;
let localHostUrl = '';
let rediscovery = null;
let hostLogin = null;
let updateInProgress = false;

function restrictNavigation(win) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (httpUrl(url)) void shell.openExternal(url).catch(console.warn);
    return { action: 'deny' };
  });
  function restrict(event, url) {
    const destination = httpUrl(url);
    if (destination && destination.origin === httpUrl(serverUrl)?.origin) return;
    event.preventDefault();
  }
  win.webContents.on('will-navigate', restrict);
  win.webContents.on('will-redirect', restrict);
}

function showOffline(win) {
  if (!win.isDestroyed()) return win.loadFile(OFFLINE_PAGE, { query: { offline: '1' } });
}

async function loadServer(win, url) {
  serverUrl = url;
  try {
    await win.loadURL(url);
  } catch (err) {
    if (err.code !== 'ERR_ABORTED') throw err;
  }
}

function isMainPage(event, offline = false) {
  const frame = event.senderFrame;
  if (!mainWin || event.sender !== mainWin.webContents || !frame || frame.parent) return false;
  if (!offline) {
    const pageUrl = httpUrl(frame.url);
    return Boolean(pageUrl && pageUrl.origin === httpUrl(serverUrl)?.origin);
  }
  try { return fileURLToPath(frame.url) === OFFLINE_PAGE; } catch { return false; }
}

function ensureMainWin() {
  if (mainWin) return mainWin;
  mainWin = new BrowserWindow({
    width: 440, height: 520, minWidth: 420, minHeight: 460,
    title: `ReelSync 镜联 v${APP_VERSION}`, icon: ICON_PATH,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  mainWin.setMenuBarVisibility(false);
  restrictNavigation(mainWin);
  mainWin.on('closed', () => { mainWin = null; if (todoWin) todoWin.close(); });
  return mainWin;
}

ipcMain.on('set-window-mode', (event, mode) => {
  if (!isMainPage(event) || !['login', 'main'].includes(mode)) return;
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
  restrictNavigation(todoWin);
  const win = todoWin;
  const url = new URL(serverUrl);
  url.searchParams.set('mode', 'todo');
  win.loadURL(url.href).catch(err => {
    if (!win.isDestroyed()) win.close();
    console.warn(err.message);
  });
  todoWin.on('closed', () => { todoWin = null; });
}

async function isServerAlive(url) {
  try {
    const r = await fetch(`${url.replace(/\/+$/, '')}/api/info`, { signal: AbortSignal.timeout(1200), redirect: 'error' });
    if (!r.ok) return false;
    const info = await r.json();
    return Boolean(httpUrl(info?.lanUrl) && Number(info.port) > 0);
  } catch { return false; }
}

async function startClientFlow() {
  const attempt = ++connectionAttempt;
  const win = ensureMainWin();
  const override = httpUrl(process.env.REELSYNC_SERVER?.trim());
  const configured = httpUrl(String(activeCfg.serverUrl || '').trim());
  try {
    let url = override?.href;
    if (!url && configured && await isServerAlive(configured.href)) url = configured.href;
    if (!url) url = await discoverLanHost(2500);
    if (win.isDestroyed() || attempt !== connectionAttempt) return;
    if (url) await loadServer(win, url);
    else { serverUrl = ''; await showOffline(win); }
  } catch (err) {
    console.warn(err.message);
    if (attempt === connectionAttempt) { serverUrl = ''; await showOffline(win); }
  }
}

function getLocalServer() {
  process.env.PORT = String(activeCfg.port ?? 3456);
  process.env.REELSYNC_DATA_DIR = path.join(app.getPath('userData'), 'data');
  return require(path.join(__dirname, '..', 'server', 'index.js'));
}

async function startHostFlow(admin) {
  const win = ensureMainWin();
  const service = getLocalServer();
  if (!localHostUrl) {
    hostStartup ??= service.startServer().then(actualPort => {
      localHostUrl = `http://127.0.0.1:${actualPort}`;
    }).finally(() => { hostStartup = null; });
    await hostStartup;
  }
  if (admin) {
    service.addHostAdmin(admin);
    hostLogin = { phone: admin.phone, password: admin.password };
  }
  if (!win.isDestroyed()) await loadServer(win, localHostUrl);
}

ipcMain.handle('get-app-version', () => APP_VERSION);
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
ipcMain.on('open-config-file', () => { if (activeCfgPath) void shell.openPath(activeCfgPath).catch(console.warn); });
ipcMain.on('open-external-url', (_e, url) => {
  const link = httpUrl(url);
  if (link) void shell.openExternal(link.href).catch(console.warn);
});

ipcMain.handle('download-and-install-update', async (event, { downloadUrl, assetName } = {}) => {
  if (!isMainPage(event) || process.platform !== 'win32' || !app.isPackaged) {
    return { ok: false, error: '请在 Windows 正式版中安装更新' };
  }
  if (updateInProgress) return { ok: false, error: '正在下载更新' };
  updateInProgress = true;
  let updateDir;
  let launched = false;
  try {
    const url = httpUrl(downloadUrl);
    const configuredRepo = activeCfg.githubRepo === 'daily233/reel-sync' ? 'daily233/reel-sync-releases' : activeCfg.githubRepo;
    const asset = decodeURIComponent(url?.pathname.split('/').pop() || '');
    if (!url || url.origin !== 'https://github.com' || !/^[\w.-]+\/[\w.-]+$/.test(configuredRepo)
        || !url.pathname.toLowerCase().startsWith(`/${configuredRepo.toLowerCase()}/releases/download/`)
        || asset !== assetName || !/^[\w. -]*setup[\w. -]*\.exe$/i.test(asset)) {
      return { ok: false, error: '更新安装包地址无效' };
    }
    const resp = await fetch(url, { headers: { 'User-Agent': 'ReelSync-App' }, signal: AbortSignal.timeout(15 * 60 * 1000) });
    if (!resp.ok || !resp.body) return { ok: false, error: `下载失败 (HTTP ${resp.status})` };
    updateDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'reelsync-update-'));
    const dest = path.join(updateDir, 'setup.exe');
    const total = Number(resp.headers.get('content-length') || 0);
    let downloaded = 0;
    let lastProgress = 0;
    const progress = new Transform({
      transform(chunk, _encoding, callback) {
        downloaded += chunk.length;
        const now = Date.now();
        if (!event.sender.isDestroyed() && (now - lastProgress >= 200 || downloaded === total)) {
          lastProgress = now;
          event.sender.send('update-progress', {
            percent: total ? Math.min(100, Math.round(downloaded / total * 100)) : 0,
            downloadedMB: (downloaded / 1048576).toFixed(1),
            totalMB: total ? (total / 1048576).toFixed(1) : '?'
          });
        }
        callback(null, chunk);
      }
    });
    await pipeline(Readable.fromWeb(resp.body), progress, fs.createWriteStream(dest, { flags: 'wx' }));
    const { spawn } = require('child_process');
    const bat = [
      '@echo off',
      'timeout /t 2 /nobreak >nul',
      'start "" /wait "%~dp0setup.exe" /S',
      'if not errorlevel 1 start "" "%REELSYNC_EXE%"',
      'del "%~dp0setup.exe"',
      'cd /d "%TEMP%"',
      '(goto) 2>nul & rd /s /q "%~dp0"'
    ].join('\r\n');
    await fs.promises.writeFile(path.join(updateDir, 'launch.cmd'), bat, 'utf8');
    const child = spawn('cmd.exe', ['/d', '/c', 'launch.cmd'], {
      cwd: updateDir,
      env: { ...process.env, REELSYNC_EXE: process.execPath },
      detached: true, stdio: 'ignore', windowsHide: true
    });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
    launched = true;
    setTimeout(() => app.quit(), 500);
    return { ok: true, dest };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    if (!launched) {
      updateInProgress = false;
      if (updateDir) await fs.promises.rm(updateDir, { recursive: true, force: true }).catch(console.warn);
    }
  }
});

ipcMain.handle('save-local-backup', async (_e, { localDir, makerName, stageLabel, shotId, files, offset = 0 } = {}) => {
  try {
    if (!localDir || !Array.isArray(files) || !files.length || !Number.isSafeInteger(offset) || offset < 0) return { ok: false };
    const segments = [makerName || '未命名', stageLabel || '初稿', shotId];
    if (!path.isAbsolute(localDir) || segments.some(value => typeof value !== 'string' || !value.trim() || /[\\/:"<>|?*\x00-\x1f]|[. ]$/.test(value))) {
      return { ok: false, error: '本地备份路径无效' };
    }
    const dir = path.join(localDir, ...segments.slice(0, 2));
    fs.mkdirSync(dir, { recursive: true });
    const saved = [];
    files.forEach((f, idx) => {
      const ext = path.extname(f.name || '.png') || '.png';
      const outName = `${shotId}_${offset + idx + 1}${ext}`;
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
  const options = { properties: ['openDirectory', 'dontAddToRecent'] };
  const res = await (mainWin ? dialog.showOpenDialog(mainWin, options) : dialog.showOpenDialog(options));
  if (res.canceled || !res.filePaths.length) return '';
  return res.filePaths[0];
});
ipcMain.on('retry-discover', (event) => {
  if (!isMainPage(event, true)) return;
  try {
    const { cfg } = loadOrCreateConfig();
    activeCfg = cfg;
    void startClientFlow().catch(console.warn);
  } catch (err) { console.warn(err.message); }
});
// A renderer on the old origin cannot move its HTTP APIs to another port.
ipcMain.handle('rediscover-host', (event) => {
  if (localHostUrl || (!isMainPage(event) && !isMainPage(event, true))) return;
  if (rediscovery) return rediscovery;
  const attempt = connectionAttempt;
  const win = mainWin;
  const previous = serverUrl;
  rediscovery = (async () => {
    if (previous && await isServerAlive(previous)) return;
    const found = await discoverLanHost();
    if (!found || attempt !== connectionAttempt || win.isDestroyed() || serverUrl !== previous) return;
    if (httpUrl(previous)?.origin === found) return; // The existing socket can now reconnect.
    try {
      await loadServer(win, found);
    } catch (err) {
      if (attempt === connectionAttempt && serverUrl === found && !win.isDestroyed()) {
        serverUrl = '';
        await showOffline(win);
      }
      throw err;
    }
    if (todoWin && !todoWin.isDestroyed() && serverUrl === found) {
      await todoWin.loadURL(`${found}/?mode=todo`).catch(err => console.warn(err.message));
    }
  })().finally(() => { rediscovery = null; });
  return rediscovery;
});

function getAdminsCachePath() {
  return path.join(app.getPath('userData'), 'reelsync.admins.json');
}
function loadCachedAdmin(phone) {
  try {
    const cached = JSON.parse(fs.readFileSync(getAdminsCachePath(), 'utf8'));
    if (Array.isArray(cached)) return cached.find(a => a?.phone === phone && typeof a.password === 'string');
  } catch {}
}
ipcMain.on('sync-admins-cache', (event, admins) => {
  if (!isMainPage(event)) return;
  try {
    if (Array.isArray(admins)) {
      const data = JSON.stringify(admins, null, 2);
      const file = getAdminsCachePath();
      if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === data) return;
      fs.writeFileSync(file + '.tmp', data, 'utf8');
      fs.renameSync(file + '.tmp', file);
    }
  } catch (err) { console.warn('Admin cache update failed:', err.message); }
});
ipcMain.handle('auth-start-host', async (event, { phone, password } = {}) => {
  if (!isMainPage(event, true)) return { ok: false, error: '请从离线登录窗口启动主机' };
  const attempt = ++connectionAttempt;
  try {
    const number = String(phone || '').trim();
    const service = getLocalServer();
    const local = service.findUser(number);
    const matched = local || loadCachedAdmin(number);
    const authorized = !local || (local.status !== 'pending' && (local.perms?.all || local.perms?.manage));
    if (!matched || !authorized || matched.password !== password) {
      return { ok: false, error: '认证失败：账号密码错误，或你不是已授权的管理员（无权启动主机）' };
    }
    const existing = await discoverLanHost(2500);
    if (attempt !== connectionAttempt || !isMainPage(event, true)) return { ok: false, error: '连接请求已变更' };
    if (existing) {
      await loadServer(ensureMainWin(), existing);
      return { ok: true };
    }
    await startHostFlow({ phone: number, password, name: matched.name || '管理员' });
    const config = { ...activeCfg, mode: 'host' };
    try {
      fs.writeFileSync(activeCfgPath, JSON.stringify(config, null, 2), 'utf8');
      activeCfg = config;
    } catch (err) { console.warn('Host mode was not saved:', err.message); }
    return { ok: true };
  } catch (err) {
    hostLogin = null;
    return { ok: false, error: `启动主机失败：${err.message}` };
  }
});
ipcMain.handle('consume-host-login', (event) => {
  if (!isMainPage(event) || !localHostUrl || httpUrl(event.senderFrame.url)?.origin !== localHostUrl) return null;
  const login = hostLogin;
  hostLogin = null;
  return login;
});
ipcMain.handle('connect-to-server', async (event, rawUrl) => {
  if (!isMainPage(event) && !isMainPage(event, true)) return { ok: false, error: '连接请求无效' };
  const raw = String(rawUrl || '').trim();
  if (!raw) return { ok: false, error: '请输入主机地址' };
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(raw) && !/^https?:\/\//i.test(raw)) return { ok: false, error: '主机地址无效' };
  const url = httpUrl(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`);
  if (!url || url.search || url.hash) return { ok: false, error: '主机地址无效' };
  const authority = raw.replace(/^https?:\/\//i, '').split('/')[0];
  if (!url.port && url.protocol === 'http:' && !/:\d+$/.test(authority)) url.port = '3456';
  const attempt = ++connectionAttempt;
  if (!await isServerAlive(url.href)) return { ok: false, error: `无法连接到 ${url.href}，请确认该主机已启动` };
  if (attempt !== connectionAttempt || event.sender.isDestroyed()) return { ok: false, error: '连接请求已变更' };
  const previous = serverUrl;
  const win = ensureMainWin();
  try {
    await loadServer(win, url.href);
    if (attempt !== connectionAttempt) return { ok: false, error: '连接请求已变更' };
    activeCfg.serverUrl = url.href;
    try { fs.writeFileSync(activeCfgPath, JSON.stringify(activeCfg, null, 2), 'utf8'); } catch (err) { console.warn(err.message); }
    return { ok: true, url: url.href };
  } catch (err) {
    if (attempt === connectionAttempt && !win.isDestroyed()) {
      serverUrl = previous;
      try {
        if (previous) await loadServer(win, previous);
        else await showOffline(win);
      } catch (restoreErr) { console.warn(restoreErr.message); }
    }
    return { ok: false, error: `连接失败：${err.message}` };
  }
});
ipcMain.on('start-file-drag', (event, filePath) => {
  if (typeof filePath === 'string' && path.isAbsolute(filePath) && fs.existsSync(filePath)) {
    const { nativeImage } = require('electron');
    const iconImg = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png')).resize({ width: 48, height: 48 });
    try { event.sender.startDrag({ file: path.resolve(filePath), icon: iconImg }); }
    catch (err) { console.warn(err.message); }
  }
});

app.whenReady().then(async () => {
  const res = loadOrCreateConfig();
  activeCfg = res.cfg;
  activeCfgPath = res.cfgPath;
  process.env.REELSYNC_CONFIG_PATH = activeCfgPath;

  async function openMainWindow() {
    if (localHostUrl) return loadServer(ensureMainWin(), localHostUrl);
    if (activeCfg.mode !== 'host') return startClientFlow();
    const existing = await discoverLanHost(2500);
    if (existing) return loadServer(ensureMainWin(), existing);
    return startHostFlow();
  }
  const open = () => openMainWindow().catch(async err => {
    console.error('ReelSync startup failed:', err.message);
    serverUrl = '';
    await showOffline(ensureMainWin());
  }).catch(console.warn);
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) void open(); });
  await open();
}).catch(err => {
  require('electron').dialog.showErrorBox('ReelSync 启动失败', err.message);
  app.quit();
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
