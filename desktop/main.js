const { app, BrowserWindow, Tray, Menu, Notification, nativeImage, ipcMain, shell, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const dgram = require('dgram');
const { allowedHost, lanInterfaces } = require('../server/lan');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { createHash } = require('crypto');
const { checkUpdate, fetchInstaller, installerUrl, sources, updateRepo } = require('../server/updates');
const { fileURLToPath } = require('url');

const WAITING_PAGE = path.join(__dirname, 'waiting.html');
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
    githubRepo: updateRepo(),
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
  const interfaces = lanInterfaces();
  if (!interfaces.lan) return Promise.resolve(null);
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
    sock.on('message', async (buf, remote) => {
      if (settled || checking) return;
      let url;
      try {
        const data = JSON.parse(buf.toString('utf8'));
        if (data.app === 'ReelSync') url = httpUrl(data.url);
      } catch {}
      if (!url || url.hostname !== remote.address || !allowedHost(remote.address, true, interfaces)) return;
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
let tray;
let alerts;
let preview;
const { createAlerts } = require('./notifications');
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
  try { return [OFFLINE_PAGE, WAITING_PAGE].includes(fileURLToPath(frame.url)); } catch { return false; }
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
  mainWin.on('focus', () => alerts?.stop());
  mainWin.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) alerts?.setUser(null);
  });
  mainWin.on('closed', () => { mainWin = null; preview?.destroy(); if (todoWin) todoWin.close(); });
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
    const target = httpUrl(url);
    if (!target || !allowedHost(target.hostname)) return false;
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
    let url = override && allowedHost(override.hostname) ? override.href : null;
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
    hostLogin = { phone: admin.phone, password: admin.password, remember: admin.remember };
    persistRememberedLogin(localHostUrl, admin.remember ? admin : null);
  }
  if (!win.isDestroyed()) await loadServer(win, localHostUrl);
}

ipcMain.handle('get-app-version', () => APP_VERSION);
ipcMain.on('open-todo-window', () => createTodoWindow());
ipcMain.on('close-todo-window', () => { if (todoWin && !todoWin.isDestroyed()) todoWin.close(); });
ipcMain.on('minimize-todo-window', () => { if (todoWin && !todoWin.isDestroyed()) todoWin.minimize(); });
function focusMain(payload) {
  alerts?.stop();
  if (!mainWin || mainWin.isDestroyed()) return;
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
  if (payload) mainWin.webContents.send('focus-shot', payload);
}

function setupTray() {
  app.setAppUserModelId(PKG.build?.appId || 'com.daily233.reelsync');
  tray = new Tray(ICON_PATH);
  tray.setToolTip('ReelSync 镜联');
  const open = () => focusMain();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开主界面', click: open },
    { label: '退出', click: () => app.quit() }
  ]));
  tray.on('click', open);
  tray.on('double-click', open);
  const blank = nativeImage.createFromBitmap(Buffer.alloc(16 * 16 * 4), { width: 16, height: 16 });
  preview = require('./tray-preview')(tray);
  alerts = createAlerts(tray, ICON_PATH, blank, Notification, focusMain, globalThis, preview);
  preview.bind(alerts);
  app.once('will-quit', () => {
    alerts.setUser(null);
    preview.destroy();
    tray.destroy();
  });
}

ipcMain.on('notification-user', (event, user) => {
  if (isMainPage(event)) alerts?.setUser(user);
});
ipcMain.on('notify-shot', (event, task) => {
  if (isMainPage(event)) alerts?.notify(task);
});
ipcMain.on('focus-main-shot', (_event, payload) => focusMain(payload));
ipcMain.on('open-config-file', () => { if (activeCfgPath) void shell.openPath(activeCfgPath).catch(console.warn); });
ipcMain.on('open-external-url', (_e, url) => {
  const link = httpUrl(url);
  if (link) void shell.openExternal(link.href).catch(console.warn);
});

let latestUpdate;
ipcMain.handle('check-for-update', async event => {
  if (!isMainPage(event) && !isMainPage(event, true)) return { ok: false, error: true, message: '更新请求无效' };
  const result = await checkUpdate(activeCfg, APP_VERSION, APP_VERSION);
  latestUpdate = result.hasUpdate ? result : null;
  return result;
});

ipcMain.handle('download-and-install-update', async (event, { downloadUrl, assetName } = {}) => {
  if ((!isMainPage(event) && !isMainPage(event, true)) || process.platform !== 'win32' || !app.isPackaged) {
    return { ok: false, error: '请在 Windows 正式版中安装更新' };
  }
  if (updateInProgress) return { ok: false, error: '正在下载更新' };
  updateInProgress = true;
  let updateDir;
  let launched = false;
  try {
    const url = installerUrl(downloadUrl, updateRepo(activeCfg), assetName);
    if (!url) return { ok: false, error: '更新安装包地址无效' };
    const digest = latestUpdate?.downloadUrl === url ? latestUpdate.digest : '';
    updateDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'reelsync-update-'));
    const dest = path.join(updateDir, 'setup.exe');
    const failures = [];
    let downloadedInstaller = false;
    for (const source of sources(url, Boolean(digest) && !activeCfg.githubToken)) {
      const abortHeaders = new AbortController();
      const headerTimer = setTimeout(() => abortHeaders.abort(), 8000);
      try {
        let resp;
        try {
          resp = await fetchInstaller(source, AbortSignal.any([abortHeaders.signal, AbortSignal.timeout(5 * 60 * 1000)]));
        } finally { clearTimeout(headerTimer); }
        if (!resp.ok || !resp.body || /text\/html|application\/json/i.test(resp.headers.get('content-type') || '')) {
          await resp.body?.cancel();
          throw new Error(`安装包响应无效 (HTTP ${resp.status})`);
        }
        const total = Number(resp.headers.get('content-length') || 0);
        const hash = createHash('sha256');
        let downloaded = 0;
        let lastProgress = 0;
        const progress = new Transform({
          transform(chunk, _encoding, callback) {
            downloaded += chunk.length;
            hash.update(chunk);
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
        if (downloaded < 2 || (digest && 'sha256:' + hash.digest('hex') !== digest)) throw new Error('安装包完整性校验失败');
        downloadedInstaller = true;
        break;
      } catch (err) {
        failures.push(`${new URL(source).hostname}：${err.name === 'AbortError' || err.name === 'TimeoutError' ? '超时' : err.message}`);
        await fs.promises.rm(dest, { force: true });
      }
    }
    if (!downloadedInstaller) return { ok: false, error: failures.join('；') };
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

function rememberedLoginPath() {
  return path.join(app.getPath('userData'), 'reelsync.login.enc');
}
function loginHost(url) {
  const parsed = httpUrl(url);
  return parsed ? parsed.protocol + '//' + parsed.hostname : '';
}
function secureLoginStorageAvailable() {
  return safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text');
}
function readRememberedLogin() {
  try {
    if (!secureLoginStorageAvailable()) return null;
    return JSON.parse(safeStorage.decryptString(fs.readFileSync(rememberedLoginPath())));
  } catch { return null; }
}
function persistRememberedLogin(url, credentials) {
  const file = rememberedLoginPath();
  const host = loginHost(url);
  try {
    if (!credentials) {
      if (readRememberedLogin()?.host === host) fs.rmSync(file, { force: true });
      return true;
    }
    if (!host || !secureLoginStorageAvailable()) return false;
    const { phone, password } = credentials;
    if (typeof phone !== 'string' || !phone || typeof password !== 'string' || !password) return false;
    fs.writeFileSync(file + '.tmp', safeStorage.encryptString(JSON.stringify({ host, phone, password })), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
    return true;
  } catch {
    try { fs.rmSync(file + '.tmp', { force: true }); } catch {}
    return false;
  }
}
ipcMain.handle('get-remembered-login', event => {
  if (!isMainPage(event) && !isMainPage(event, true)) return null;
  const saved = readRememberedLogin();
  if (!saved || (!isMainPage(event, true) && saved.host !== loginHost(event.senderFrame.url))) return null;
  return { phone: saved.phone, password: saved.password, autoLogin: true };
});
ipcMain.handle('remember-login', (event, credentials) =>
  isMainPage(event) && persistRememberedLogin(event.senderFrame.url, credentials));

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
      const file = getAdminsCachePath();
      let previous = [];
      try {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Array.isArray(saved)) previous = saved;
      } catch {}
      const byPhone = new Map([...previous, ...admins].map(admin => [admin.phone, admin]));
      const data = JSON.stringify([...byPhone.values()], null, 2);
      if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === data) return;
      fs.writeFileSync(file + '.tmp', data, 'utf8');
      fs.renameSync(file + '.tmp', file);
    }
  } catch (err) { console.warn('Admin cache update failed:', err.message); }
});
ipcMain.handle('auth-start-host', async (event, { phone, password, remember = true } = {}) => {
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
    await startHostFlow({ phone: number, password, remember, name: matched.name || '管理员' });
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
    const iconImg = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png')).resize({ width: 48, height: 48 });
    try { event.sender.startDrag({ file: path.resolve(filePath), icon: iconImg }); }
    catch (err) { console.warn(err.message); }
  }
});

app.whenReady().then(async () => {
  if (process.platform === 'win32') setupTray();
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
