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
      { id: 'u_admin', name: '管理员', phone: '16606620702', password: '456963', status: 'approved', perms: { all: true, imgMake: true, imgReview: true, vidMake: true, vidReview: true, manage: true } }
    ],
    reviewers: {
      imgReviewer: '管理员',
      vidReviewer: '管理员'
    },
    shots: []
  };
}

let db = defaultState();
if (fs.existsSync(DB_FILE)) {
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (!Array.isArray(db.users)) db.users = [];
    if (!db.users.some(u => u.phone === '16606620702')) {
      db.users.unshift({ id: 'u_admin', name: '管理员', phone: '16606620702', password: '456963', status: 'approved', perms: { all: true, imgMake: true, imgReview: true, vidMake: true, vidReview: true, manage: true } });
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
function cleanWinPath(p) {
  return String(p || '')
    .replace(/[\u200B-\u200F\u202A-\u202E\uFEFF]/g, '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .replace(/[\\/]+$/, '');
}
function normEpName(s) {
  return String(s || '').trim().toLowerCase().replace(/^ep0*/i, 'ep').replace(/^0+/, '');
}
function findSubdirCaseInsensitive(parentDir, targetName) {
  const cleanParent = cleanWinPath(parentDir);
  const cleanTarget = String(targetName || '').trim();
  if (!cleanParent || !fs.existsSync(cleanParent)) return path.join(cleanParent, cleanTarget);
  try {
    const entries = fs.readdirSync(cleanParent, { withFileTypes: true }).filter(e => e.isDirectory());
    const exact = entries.find(e => e.name.toLowerCase() === cleanTarget.toLowerCase());
    if (exact) return path.join(cleanParent, exact.name);
    const normT = normEpName(cleanTarget);
    const fuzzy = entries.find(e => normEpName(e.name) === normT);
    if (fuzzy) return path.join(cleanParent, fuzzy.name);
  } catch {}
  return path.join(cleanParent, cleanTarget);
}

function buildArchiveDir(shot, stageKey, trackKey, episode) {
  const stLabel = stageKey === 'draft' ? '初稿' : (stageKey === 'screening' ? '审片' : '导审');
  if (trackKey === 'image') {
    return path.join(cleanWinPath(db.config.imageRoot), shot.imgAssignee || '未分配', stLabel);
  }
  const ep = episode || shot.episode || db.config.episode;
  const epDir = findSubdirCaseInsensitive(db.config.videoRoot, ep);
  const subName = stageKey === 'draft' ? 'MP4' : 'FIX';
  return findSubdirCaseInsensitive(epDir, subName);
}

// ==================== 4. Express + WebSocket 服务 ====================
const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, '..', 'web'), {
  etag: false,
  lastModified: false,
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
}));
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

function mergeHistory(oldHist = [], newHist = []) {
  const seen = new Set();
  const out = [];
  [...oldHist, ...newHist].forEach(h => {
    const key = `${h.time}|${h.user}|${h.action}|${h.comment}`;
    if (!seen.has(key)) { seen.add(key); out.push(h); }
  });
  return out;
}
function mergeCell(oldCell, newCell, canReview) {
  if (!oldCell) return newCell;
  if (!newCell) return oldCell;
  const merged = { ...newCell, history: mergeHistory(oldCell.history, newCell.history) };
  if (!canReview && (newCell.status === 'approved' || newCell.status === 'rework') && oldCell.status !== newCell.status) {
    merged.status = oldCell.status;
  }
  return merged;
}

// 同步状态（服务端权限校验 + 并发安全合并 + 评论防覆盖）
app.post('/api/state', (req, res) => {
  const { nextState, notify, actor, baseRev } = req.body || {};
  if (!nextState) return res.status(400).json({ error: 'Missing nextState' });

  const actorUser = (db.users || []).find(u => u.name === actor && u.status !== 'pending');
  const isAll = Boolean(actorUser?.perms?.all);
  const canManage = Boolean(isAll || actorUser?.perms?.manage);
  const canImgRev = Boolean(isAll || actorUser?.perms?.imgReview);
  const canVidRev = Boolean(isAll || actorUser?.perms?.vidReview);
  const isLeaderOrAdmin = canManage || canImgRev || canVidRev;

  const isStale = typeof baseRev === 'number' && typeof db._rev === 'number' && baseRev < db._rev;
  const defEp = db.config?.episode || 'EP401';
  const shotKey = (s) => `${s.episode || defEp}::${s.id}`;

  // 1. 权限保护：非管理员/组长禁止篡改配置、周期、人员权限及删增镜头
  if (actorUser && !isLeaderOrAdmin) {
    nextState.config = db.config;
    nextState.deadlines = db.deadlines;
    nextState.users = db.users;
    const oldMap = new Map((db.shots || []).map(s => [shotKey(s), s]));
    const newMap = new Map((nextState.shots || []).map(s => [shotKey(s), s]));
    nextState.shots = (db.shots || []).map(oldShot => {
      const ns = newMap.get(shotKey(oldShot));
      if (!ns) return oldShot;
      const merged = { ...oldShot };
      // 普通组员仅允许更新分配给自己的轨道
      if (oldShot.imgAssignee === actor) {
        ['draft', 'screening', 'director'].forEach(sk => {
          merged.stages[sk].image = mergeCell(oldShot.stages[sk].image, ns.stages?.[sk]?.image, false);
        });
      }
      if (oldShot.vidAssignee === actor) {
        ['draft', 'screening', 'director'].forEach(sk => {
          merged.stages[sk].video = mergeCell(oldShot.stages[sk].video, ns.stages?.[sk]?.video, false);
        });
      }
      if (oldShot.hasVfx && (oldShot.vfxAssignee === actor || oldShot.vidAssignee === actor)) {
        ['draft', 'director'].forEach(sk => {
          merged.vfx[sk] = mergeCell(oldShot.vfx[sk], ns.vfx?.[sk], false);
        });
      }
      return merged;
    });
  } else {
    // 2. 并发安全合并：保留服务端已有的待审批注册用户 & 合并历史评论防覆盖
    const serverPending = (db.users || []).filter(u => u.status === 'pending');
    if (Array.isArray(nextState.users)) {
      serverPending.forEach(pu => {
        if (!nextState.users.some(u => u.id === pu.id || u.phone === pu.phone)) nextState.users.push(pu);
      });
    }
    if (isStale) {
      const oldMap = new Map((db.shots || []).map(s => [shotKey(s), s]));
      (nextState.shots || []).forEach(ns => {
        const os = oldMap.get(shotKey(ns));
        if (!os) return;
        ['draft', 'screening', 'director'].forEach(sk => {
          if (os.stages?.[sk]?.image && ns.stages?.[sk]?.image) {
            ns.stages[sk].image.history = mergeHistory(os.stages[sk].image.history, ns.stages[sk].image.history);
          }
          if (os.stages?.[sk]?.video && ns.stages?.[sk]?.video) {
            ns.stages[sk].video.history = mergeHistory(os.stages[sk].video.history, ns.stages[sk].video.history);
          }
        });
        ['draft', 'director'].forEach(sk => {
          if (os.vfx?.[sk] && ns.vfx?.[sk]) {
            ns.vfx[sk].history = mergeHistory(os.vfx[sk].history, ns.vfx[sk].history);
          }
        });
      });
    }
  }

  nextState._rev = (db._rev || 0) + 1;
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
  const lyRoot = cleanWinPath(req.body?.lyRoot || db.config.lyRoot);
  const ep = String(req.body?.episode || db.config.episode || '').trim();
  db.config.lyRoot = lyRoot;
  if (!lyRoot || !fs.existsSync(lyRoot)) {
    let errCode = '';
    try { fs.statSync(lyRoot); } catch (e) { errCode = e.code || e.message; }
    return res.json({ ok: true, synced: 0, message: `根目录无法访问：${lyRoot}（${errCode || '路径不存在'}）。提示：请点击输入框旁「📂」直接选择文件夹，且确保主机端本机可访问该路径。` });
  }
  const epDir = findSubdirCaseInsensitive(lyRoot, ep);
  if (!fs.existsSync(epDir)) {
    let hint = '';
    try {
      const avail = fs.readdirSync(lyRoot, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).slice(0, 8);
      if (avail.length) hint = `；该目录下实际有：${avail.join(', ')}（请先切换到对应集数）`;
    } catch {}
    return res.json({ ok: true, synced: 0, message: `未找到集数目录 ${epDir}${hint}` });
  }
  const mrDir = findSubdirCaseInsensitive(epDir, 'MovieRenders');
  const scanDir = fs.existsSync(mrDir) ? mrDir : epDir;
  const shotDirs = fs.readdirSync(scanDir, { withFileTypes: true }).filter(d => d.isDirectory());
  let synced = 0;
  const emptyDirs = [];
  const defEp = db.config.episode || ep;
  const epShots = db.shots.filter(s => (s.episode || defEp) === ep);
  shotDirs.forEach(d => {
    const folderLow = d.name.toLowerCase();
    const shot = epShots.find(s => {
      const idLow = s.id.toLowerCase();
      return idLow === folderLow || idLow.endsWith('_' + folderLow) || idLow.endsWith(folderLow) || folderLow.endsWith('_' + idLow);
    });
    if (!shot) return;
    const fullDir = path.join(scanDir, d.name);
    const frames = fs.readdirSync(fullDir)
      .filter(f => /.(png|jpg|jpeg|webp)$/i.test(f))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
      .map(f => path.join(fullDir, f));
    const relFolder = fs.existsSync(mrDir) ? path.join(ep, path.basename(mrDir), d.name) : path.join(ep, d.name);
    shot.episode = ep;
    shot.ly.folder = relFolder;
    shot.ly.frames = frames;
    shot.ly.totalFrames = frames.length;
    if (frames.length > 0) synced++;
    else emptyDirs.push(shot.id);
  });
  db._rev = (db._rev || 0) + 1;
  saveDB();
  broadcast('state:sync', db);
  const msg = emptyDirs.length
    ? `已匹配更新 ${synced} 个已有镜头（有帧）；${emptyDirs.length} 个空目录待出帧`
    : `已匹配更新 ${synced} 个已有镜头序列帧（不新建镜头）`;
  res.json({ ok: true, synced, emptyDirs, message: msg });
});

// 上传图片/视频到共享盘
app.post('/api/upload', uploadMem.array('files', 50), (req, res) => {
  const { shotId, stageKey, trackKey, episode, nextVersion } = req.body;
  const ep = String(episode || db.config.episode || '').trim();
  const defEp = db.config.episode || 'EP401';
  const shot = db.shots.find(s => s.id === shotId && (s.episode || defEp) === ep) || db.shots.find(s => s.id === shotId);
  if (!shot) return res.status(404).json({ ok: false, error: 'Shot not found' });

  const targetDir = buildArchiveDir(shot, stageKey, trackKey, ep);
  const uploaded = req.files || [];
  const savedFiles = [];
  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const partFiles = [];
  const histRoot = cleanWinPath(db.config.historyRoot || '');
  const verNum = Number(nextVersion) || 1;
  let baselineRecord = null;
  let historyFiles = [];

  try {
    fs.mkdirSync(targetDir, { recursive: true });

    // 1. 首次覆盖基线捕获：若启用了历史备份目录、当前尚无历史版、且共享盘已有旧文件，先归档为 V0 (导入基线)
    const cell = trackKey === 'vfx' ? shot.vfx?.[stageKey] : shot.stages?.[stageKey]?.[trackKey];
    if (histRoot && (!cell?.versions || cell.versions.length === 0)) {
      const existing = fs.readdirSync(targetDir).filter(f => {
        const low = f.toLowerCase();
        const prefix = shot.id.toLowerCase();
        return trackKey === 'image' ? (low.startsWith(`${prefix}_`) && /\.(png|jpg|jpeg|webp)$/i.test(low)) : (low.startsWith(`${prefix}.`) && /\.(mp4|mov|mkv|avi)$/i.test(low));
      }).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
      if (existing.length > 0) {
        const baseDir = path.join(histRoot, ep, shot.id, `${stageKey}_${trackKey}`, 'V0_baseline');
        fs.mkdirSync(baseDir, { recursive: true });
        const baseFiles = existing.map((fname, i) => {
          const dst = path.join(baseDir, fname);
          fs.copyFileSync(path.join(targetDir, fname), dst);
          return { uid: `img_${i + 1}`, name: fname, path: dst, diskPath: dst, url: `/api/media?p=${encodeURIComponent(dst)}`, strokes: [] };
        });
        fs.writeFileSync(path.join(baseDir, 'manifest.json'), JSON.stringify({ version: 0, label: 'V0 导入基线', files: baseFiles.map(x => x.name) }, null, 2), 'utf8');
        baselineRecord = { version: 0, label: 'V0 导入基线', time: nowTimeBJ(), user: '系统基线', files: baseFiles };
      }
    }

    // 2. 先写入 .part_ 临时文件，整批写完再替换正式文件
    const staged = uploaded.map((f, idx) => {
      const ext = (path.extname(f.originalname) || (trackKey === 'image' ? '.png' : '.mp4')).toLowerCase();
      const finalName = trackKey === 'image' ? `${shot.id}_${idx + 1}${ext}` : `${shot.id}${ext}`;
      const partPath = path.join(targetDir, `${finalName}.part_${stamp}`);
      const fullPath = path.join(targetDir, finalName);
      fs.writeFileSync(partPath, f.buffer);
      partFiles.push(partPath);
      return { uid: `img_${idx + 1}`, finalName, partPath, fullPath, buffer: f.buffer };
    });

    // 3. 若配置了历史备份目录，先将整批文件归档到独立版本目录 V<n> + manifest.json
    if (histRoot) {
      const verDir = path.join(histRoot, ep, shot.id, `${stageKey}_${trackKey}`, `V${verNum}`);
      fs.mkdirSync(verDir, { recursive: true });
      historyFiles = staged.map(item => {
        const hPath = path.join(verDir, item.finalName);
        fs.writeFileSync(hPath, item.buffer);
        return { uid: item.uid, name: item.finalName, path: hPath, diskPath: hPath, url: `/api/media?p=${encodeURIComponent(hPath)}`, strokes: [] };
      });
      fs.writeFileSync(path.join(verDir, 'manifest.json'), JSON.stringify({ version: verNum, label: `V${verNum}`, time: nowTimeBJ(), files: historyFiles.map(x => x.name) }, null, 2), 'utf8');
    }

    // 4. 替换共享盘正式文件
    for (const item of staged) {
      try {
        fs.renameSync(item.partPath, item.fullPath);
      } catch {
        fs.copyFileSync(item.partPath, item.fullPath);
        try { fs.unlinkSync(item.partPath); } catch {}
      }
      savedFiles.push({
        uid: item.uid,
        name: item.finalName,
        path: item.fullPath,
        diskPath: item.fullPath,
        url: `/api/media?p=${encodeURIComponent(item.fullPath)}`,
        strokes: []
      });
    }
    res.json({ ok: true, targetDir, files: savedFiles, historyFiles: historyFiles.length ? historyFiles : savedFiles, baselineRecord });
  } catch (err) {
    partFiles.forEach(p => { try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {} });
    res.status(500).json({ ok: false, error: `写入共享盘失败 (${targetDir}): ${err.message}` });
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
  if (user.status === 'pending') return res.status(403).json({ ok: false, error: '账号正在等待管理员审批，请稍后再试' });
  res.json({ ok: true, user: { id: user.id, name: user.name, phone: user.phone, perms: user.perms } });
});

// 新成员注册（提交后推送给管理员审批）
app.post('/api/register', (req, res) => {
  const name = String(req.body?.name || '').trim();
  const phone = String(req.body?.phone || '').trim();
  const password = String(req.body?.password || '').trim();
  if (!name || !phone || !password) return res.status(400).json({ ok: false, error: '请填写完整的姓名、手机号和密码' });
  if ((db.users || []).some(u => u.phone === phone)) return res.status(400).json({ ok: false, error: '该手机号已注册' });
  const newUser = {
    id: 'u_' + Date.now(),
    name, phone, password,
    status: 'pending',
    perms: { all: false, imgMake: true, imgReview: false, vidMake: true, vidReview: false, manage: false }
  };
  db.users.push(newUser);
  saveDB();
  broadcast('state:sync', db);
  broadcast('notify', { title: '新成员注册申请', body: `${name}（${phone}）申请加入，请到「目录与权限」审批并分配权限` });
  res.json({ ok: true, message: '注册申请已提交，已实时推送给管理员审批！' });
});

// 检测 GitHub Releases 最新版本（支持私密仓库 Token 与 pre-release，无 Token 时直接提供跳转链接）
app.get('/api/check-update', async (_req, res) => {
  const pkg = require(path.join(__dirname, '..', 'package.json'));
  const currentVersion = pkg.version;
  const mode = (pkg.reelSyncMode || 'host').toLowerCase();
  let repo = 'daily233/reel-sync-releases', token = '';
  if (process.env.REELSYNC_CONFIG_PATH && fs.existsSync(process.env.REELSYNC_CONFIG_PATH)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(process.env.REELSYNC_CONFIG_PATH, 'utf8'));
      if (cfg.githubRepo === 'daily233/reel-sync') {
        cfg.githubRepo = 'daily233/reel-sync-releases';
        try { fs.writeFileSync(process.env.REELSYNC_CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8'); } catch {}
      }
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
        ok: false, error: true, currentVersion, hasUpdate: false,
        message: `检测更新失败（HTTP ${resp.status}），请稍后重试`
      });
    }
    const list = await resp.json();
    const latest = Array.isArray(list) ? list[0] : null;
    const latestTag = (latest?.tag_name || '').replace(/^v/i, '');
    const hasUpdate = Boolean(latestTag && latestTag !== currentVersion);
    const assets = Array.isArray(latest?.assets) ? latest.assets : [];
    const matched =
      assets.find(a => a.name.toLowerCase().includes('setup') && a.name.toLowerCase().endsWith('.exe')) ||
      assets.find(a => a.name.toLowerCase().endsWith('.exe'));
    res.json({
      ok: true,
      currentVersion,
      latestVersion: latestTag || currentVersion,
      hasUpdate,
      mode,
      assetName: matched?.name || '',
      downloadUrl: matched?.browser_download_url || ''
    });
  } catch (e) {
    res.json({ ok: false, error: true, currentVersion, hasUpdate: false, message: `网络连接失败，无法检测更新（当前 v${currentVersion}）` });
  }
});

const dgram = require('dgram');

app.get('/api/info', (_req, res) => {
  res.json({ lanUrl: `http://${getLanIp()}:${PORT}`, port: PORT });
});

function getLanIp() {
  const nets = os.networkInterfaces();
  const virtualRe = /vethernet|vmware|vmnet|virtual|vbox|wsl|hyper-v|docker|tap|tun|clash|mihomo|vpn|zerotier|tailscale|loopback|utun|meta|sangfor|easyconnect|wireguard|radmin|npcap|本地连接\*/i;
  const physicalRe = /^(以太网|ethernet|wlan|wi-fi|wifi|en\d+|eth\d+)/i;
  const candidates = [];
  for (const [name, list] of Object.entries(nets)) {
    const isVirt = virtualRe.test(name);
    const isPhys = physicalRe.test(name);
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal && !net.address.startsWith('169.254.')) {
        let score = 0;
        if (isPhys) score += 150;
        if (!isVirt) score += 100; else score -= 200;
        if (net.address.startsWith('192.168.')) score += 60;
        else if (net.address.startsWith('10.')) score += 30;
        else if (/^172\.(1[6-9]|2\d|3[01])\./.test(net.address)) score += 20;
        if (net.address.startsWith('198.18.')) score -= 300;
        if (net.address.endsWith('.1')) score -= 40;
        candidates.push({ address: net.address, score });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.address || '127.0.0.1';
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
