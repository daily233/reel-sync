const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const multer = require('multer');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3456;
const DATA_DIR = process.env.REELSYNC_DATA_DIR || path.join(__dirname, 'data');
const COMMENT_IMG_DIR = path.join(DATA_DIR, 'comment_images');
const DB_FILE = path.join(DATA_DIR, 'reelsync.json');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(COMMENT_IMG_DIR, { recursive: true });

// ==================== 1. 北京时间（UTC+8） ====================
function getBJ() {
  const n = new Date();
  return new Date(n.getTime() + n.getTimezoneOffset() * 60000 + 8 * 3600000);
}
function fmtBJ(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function addDaysBJ(o) {
  const d = getBJ();
  d.setDate(d.getDate() + o);
  return fmtBJ(d);
}
function nowTimeBJ() {
  const d = getBJ();
  return `${fmtBJ(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// ==================== 2. 初始数据结构与持久化 ====================
function createEmptyStages() {
  return {
    draft: {
      image: { status: 'todo', version: 0, files: [], history: [], latestComment: '', latestImages: [], escalatedFromVideo: false },
      video: { status: 'locked', version: 0, files: [], history: [], latestComment: '', latestImages: [] }
    },
    screening: {
      image: { status: 'locked', version: 0, files: [], history: [], latestComment: '', latestImages: [], escalatedFromVideo: false },
      video: { status: 'locked', version: 0, files: [], history: [], latestComment: '', latestImages: [] }
    },
    director: {
      image: { status: 'locked', version: 0, files: [], history: [], latestComment: '', latestImages: [], escalatedFromVideo: false },
      video: { status: 'locked', version: 0, files: [], history: [], latestComment: '', latestImages: [] }
    }
  };
}

function createEmptyVfx() {
  return {
    draft: { status: 'todo', version: 0, files: [], history: [], latestComment: '', latestImages: [] },
    director: { status: 'locked', version: 0, files: [], history: [], latestComment: '', latestImages: [] }
  };
}

function defaultState() {
  return {
    config: {
      episode: 'EP401',
      episodes: ['EP401'],
      videoRoot: 'Z:\\VideoRoot',
      imageRoot: 'Z:\\ImageRoot',
      lyRoot: 'Z:\\LY_Root',
      remindDays: 1
    },
    deadlines: {
      image: addDaysBJ(1),
      vfx: addDaysBJ(2),
      video: addDaysBJ(4)
    },
    users: [
      { id: 'u1', name: '阿明', phone: '13800000001', password: '123456', perms: { all: true, imgMake: true, imgReview: true, vidMake: true, vidReview: true, manage: true } },
      { id: 'u2', name: '老陈', phone: '13800000002', password: '123456', perms: { all: true, imgMake: true, imgReview: true, vidMake: true, vidReview: true, manage: true } },
      { id: 'u3', name: '张三', phone: '13800000003', password: '123456', perms: { all: false, imgMake: true, imgReview: false, vidMake: false, vidReview: false, manage: false } },
      { id: 'u4', name: '王五', phone: '13800000004', password: '123456', perms: { all: false, imgMake: true, imgReview: false, vidMake: false, vidReview: false, manage: false } },
      { id: 'u5', name: '李四', phone: '13800000005', password: '123456', perms: { all: false, imgMake: false, imgReview: false, vidMake: true, vidReview: false, manage: false } },
      { id: 'u6', name: '赵六', phone: '13800000006', password: '123456', perms: { all: false, imgMake: false, imgReview: false, vidMake: true, vidReview: false, manage: false } }
    ],
    reviewers: {
      imgReviewer: '阿明',
      vidReviewer: '老陈'
    },
    shots: [
      {
        id: 'SC01_001',
        note: '注意角色左手道具穿模',
        hasVfx: false,
        imgAssignee: '张三',
        vfxAssignee: '李四',
        vidAssignee: '李四',
        ly: { folder: 'SC01_001', frames: [], totalFrames: 48, markedFrames: [12], animFixState: 'none', animFixNote: '' },
        deferredIssues: [],
        vfx: createEmptyVfx(),
        stages: createEmptyStages()
      },
      {
        id: 'SC01_002',
        note: '含火焰粒子特效',
        hasVfx: true,
        imgAssignee: '王五',
        vfxAssignee: '李四',
        vidAssignee: '赵六',
        ly: { folder: 'SC01_002', frames: [], totalFrames: 48, markedFrames: [8], animFixState: 'none', animFixNote: '' },
        deferredIssues: [],
        vfx: createEmptyVfx(),
        stages: createEmptyStages()
      }
    ]
  };
}

let db = defaultState();
if (fs.existsSync(DB_FILE)) {
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    // 兼容旧版数据文件（v1.0.0 升级上来没有 users 字段时自动补全初始账号）
    if (!Array.isArray(db.users) || db.users.length === 0) {
      db.users = defaultState().users;
      db.reviewers = { imgReviewer: '阿明', vidReviewer: '老陈' };
      saveDB();
    }
  } catch (e) {
    console.error('Failed to read DB_FILE, using default state:', e.message);
  }
}

function saveDB() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmp, DB_FILE);
}

// ==================== 3. 共享盘不分大小写目录识别 ====================
function findSubdirCaseInsensitive(parentDir, targetName) {
  if (!fs.existsSync(parentDir)) return path.join(parentDir, targetName);
  const entries = fs.readdirSync(parentDir, { withFileTypes: true });
  const match = entries.find(e => e.isDirectory() && e.name.toLowerCase() === targetName.toLowerCase());
  return match ? path.join(parentDir, match.name) : path.join(parentDir, targetName);
}

function buildArchiveDir(shot, stageKey, trackKey) {
  const stLabel = stageKey === 'draft' ? '初稿' : (stageKey === 'screening' ? '审片' : '导审');
  if (trackKey === 'image') {
    return path.join(db.config.imageRoot, shot.imgAssignee || '未分配', stLabel);
  }
  const epDir = findSubdirCaseInsensitive(db.config.videoRoot, db.config.episode);
  const subName = stageKey === 'draft' ? 'MP4' : 'FIX';
  return findSubdirCaseInsensitive(epDir, subName);
}

// ==================== 4. Express + WebSocket 服务 ====================
const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, '..', 'web')));
app.use('/comment-images', express.static(COMMENT_IMG_DIR));

const uploadMem = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 * 1024 * 1024 } });

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

function broadcast(type, payload) {
  const msg = JSON.stringify({ type, payload });
  wss.clients.forEach(c => {
    if (c.readyState === 1) c.send(msg);
  });
}

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'state:sync', payload: db }));
});

// 获取全量状态
app.get('/api/state', (_req, res) => res.json(db));

// 同步全量状态（前端操作后提交，服务端校验权限并广播给所有局域网客户端）
app.post('/api/state', (req, res) => {
  const { nextState, notify } = req.body || {};
  if (!nextState) return res.status(400).json({ error: 'Missing nextState' });
  db = nextState;
  saveDB();
  broadcast('state:sync', db);
  if (notify) broadcast('notify', notify);
  res.json({ ok: true });
});

// 扫描视频总目录下的所有集数（及不分大小写检测 MP4 / FIX）
app.post('/api/paths/scan-episodes', (req, res) => {
  const videoRoot = req.body?.videoRoot || db.config.videoRoot;
  db.config.videoRoot = videoRoot;
  if (!fs.existsSync(videoRoot)) {
    saveDB();
    return res.json({ ok: true, exists: false, episodes: db.config.episodes, message: `目录不存在（当前演示模式）：${videoRoot}` });
  }
  const dirs = fs.readdirSync(videoRoot, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name)
    .sort();
  if (dirs.length) {
    db.config.episodes = dirs;
    if (!dirs.includes(db.config.episode)) db.config.episode = dirs[0];
  }
  saveDB();
  broadcast('state:sync', db);
  res.json({ ok: true, exists: true, episodes: db.config.episodes });
});

// 一键同步当前集数的 LY 拍屏序列帧文件夹
app.post('/api/ly/sync', (req, res) => {
  const lyRoot = req.body?.lyRoot || db.config.lyRoot;
  const ep = req.body?.episode || db.config.episode;
  db.config.lyRoot = lyRoot;
  const epDir = findSubdirCaseInsensitive(lyRoot, ep);
  if (!fs.existsSync(epDir)) {
    return res.json({ ok: true, synced: 0, message: `未找到目录 ${epDir}（请确认共享盘已映射）` });
  }
  const shotDirs = fs.readdirSync(epDir, { withFileTypes: true }).filter(d => d.isDirectory());
  let synced = 0;
  shotDirs.forEach(d => {
    const fullDir = path.join(epDir, d.name);
    const frames = fs.readdirSync(fullDir)
      .filter(f => /\.(png|jpg|jpeg|webp)$/i.test(f))
      .sort()
      .map(f => path.join(fullDir, f));
    let shot = db.shots.find(s => s.id === d.name);
    if (!shot) {
      shot = {
        id: d.name, note: '', hasVfx: false,
        imgAssignee: (db.users.find(u=>u.perms.imgMake)?.name) || '张三',
        vfxAssignee: (db.users.find(u=>u.perms.vidMake)?.name) || '李四',
        vidAssignee: (db.users.find(u=>u.perms.vidMake)?.name) || '李四',
        ly: { folder: path.join(ep, d.name), frames, totalFrames: frames.length || 1, markedFrames: [], animFixState: 'none', animFixNote: '' },
        deferredIssues: [], vfx: createEmptyVfx(), stages: createEmptyStages()
      };
      db.shots.push(shot);
    } else {
      shot.ly.folder = path.join(ep, d.name);
      shot.ly.frames = frames;
      shot.ly.totalFrames = frames.length || shot.ly.totalFrames;
    }
    synced++;
  });
  saveDB();
  broadcast('state:sync', db);
  res.json({ ok: true, synced });
});

// 上传图片/视频到共享盘（自动按镜头号重命名 & 同名覆盖）
app.post('/api/upload', uploadMem.array('files', 50), (req, res) => {
  const { shotId, stageKey, trackKey } = req.body;
  const shot = db.shots.find(s => s.id === shotId);
  if (!shot) return res.status(404).json({ error: 'Shot not found' });

  const targetDir = buildArchiveDir(shot, stageKey, trackKey);
  const uploaded = req.files || [];
  const savedFiles = [];

  try {
    fs.mkdirSync(targetDir, { recursive: true });
    uploaded.forEach((f, idx) => {
      const ext = (path.extname(f.originalname) || (trackKey === 'image' ? '.png' : '.mp4')).toLowerCase();
      const finalName = trackKey === 'image' ? `${shot.id}_${idx + 1}${ext}` : `${shot.id}${ext}`;
      const fullPath = path.join(targetDir, finalName);
      fs.writeFileSync(fullPath, f.buffer); // 同名直接覆盖，不递增
      savedFiles.push({ name: finalName, path: fullPath, url: `/api/media?p=${encodeURIComponent(fullPath)}`, strokes: [] });
    });
    res.json({ ok: true, targetDir, files: savedFiles });
  } catch (err) {
    res.status(500).json({ error: `写入共享盘失败: ${err.message}` });
  }
});

// 上传审核评论参考图
app.post('/api/comment-image', uploadMem.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' });
  const ext = path.extname(req.file.originalname) || '.png';
  const name = `cmt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`;
  fs.writeFileSync(path.join(COMMENT_IMG_DIR, name), req.file.buffer);
  res.json({ ok: true, url: `/comment-images/${name}` });
});

// 读取本地共享盘媒体文件
app.get('/api/media', (req, res) => {
  const p = req.query.p;
  if (!p || !fs.existsSync(p)) return res.status(404).end();
  res.sendFile(path.resolve(p));
});

// 手机号 + 密码登录校验
app.post('/api/login', (req, res) => {
  const { phone, password } = req.body || {};
  const user = (db.users || []).find(u => u.phone === String(phone || '').trim() && u.password === String(password || ''));
  if (!user) return res.status(401).json({ ok: false, error: '手机号或密码错误' });
  res.json({ ok: true, user: { id: user.id, name: user.name, phone: user.phone, perms: user.perms } });
});

// 检测 GitHub Releases 最新版本（支持私密仓库 Token 与 pre-release，无 Token 时直接提供跳转链接）
app.get('/api/check-update', async (_req, res) => {
  const pkg = require(path.join(__dirname, '..', 'package.json'));
  const currentVersion = pkg.version;
  let repo = 'daily233/reel-sync-releases', token = '';
  if (process.env.REELSYNC_CONFIG_PATH && fs.existsSync(process.env.REELSYNC_CONFIG_PATH)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(process.env.REELSYNC_CONFIG_PATH, 'utf8'));
      if (cfg.githubRepo) repo = cfg.githubRepo;
      if (cfg.githubToken) token = cfg.githubToken;
    } catch {}
  }
  const releasesUrl = `https://github.com/${repo}/releases`;
  try {
    const headers = { 'User-Agent': 'ReelSync-App', Accept: 'application/vnd.github+json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const resp = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=1`, { headers });
    if (!resp.ok) {
      return res.json({
        ok: true, currentVersion, hasUpdate: false, needOpenBrowser: true, releasesUrl,
        message: `仓库为私密仓库（HTTP ${resp.status}），正在为你打开 GitHub Releases 页面直接查看/下载最新版本。`
      });
    }
    const list = await resp.json();
    const latest = Array.isArray(list) ? list[0] : null;
    const latestTag = (latest?.tag_name || '').replace(/^v/i, '');
    const hasUpdate = Boolean(latestTag && latestTag !== currentVersion);
    res.json({ ok: true, currentVersion, latestVersion: latestTag || currentVersion, hasUpdate, releasesUrl: latest?.html_url || releasesUrl });
  } catch (e) {
    res.json({ ok: true, currentVersion, hasUpdate: false, needOpenBrowser: true, releasesUrl, message: `无法直连 GitHub API，正在打开 Releases 页面（当前 v${currentVersion}）` });
  }
});

const dgram = require('dgram');

app.get('/api/info', (_req, res) => {
  res.json({ lanUrl: `http://${getLanIp()}:${PORT}`, port: PORT });
});

function getLanIp() {
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return '127.0.0.1';
}

server.listen(PORT, '0.0.0.0', () => {
  const lanUrl = `http://${getLanIp()}:${PORT}`;
  console.log(`\n========================================`);
  console.log(`  ReelSync (镜联) 局域网服务端已启动！`);
  console.log(`  本机访问: http://127.0.0.1:${PORT}`);
  console.log(`  局域网地址: ${lanUrl}`);
  console.log(`========================================\n`);

  // UDP 局域网广播（每 2 秒广播一次主控地址，供组员零配置自动发现）
  try {
    const udp = dgram.createSocket('udp4');
    udp.bind(() => {
      udp.setBroadcast(true);
      const msg = Buffer.from(JSON.stringify({ app: 'ReelSync', url: lanUrl }));
      setInterval(() => {
        udp.send(msg, 0, msg.length, 41234, '255.255.255.255', () => {});
      }, 2000);
    });
  } catch (e) {
    console.warn('UDP broadcast unavailable:', e.message);
  }
});
