const { canPrecheck, isLeaderOrAdmin, canSubmitMedia, getAssignee, assigneeLabel, trackLabels, getStatusMeta, normalizeShotStatuses, syncStageReviews, videoReviewStatuses, reviewRoleRank, canEditReview, historyStatusText, isReviewOpinion, reviewStages, defaultReworkComment, isReviewStageApproved, getActiveVfxStage, hasStoredReviewStage, hasReviewStageStarted, prepareReviewStage } = require('../web/status');
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { lanInterfaces, broadcastAddress } = require('./lan');
const { isDeepStrictEqual } = require('node:util');
const { randomUUID, createHash } = require('crypto');
const multer = require('multer');
const { WebSocketServer } = require('ws');

const preferredPort = Number(process.env.PORT || 3456);
let actualPort;
const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|avif|tiff?|ico|heic|heif|tga|exr|psd)$/i;
const VIDEO_EXT = /\.(mp4|mov|mkv|avi|webm|m4v|mpg|mpeg|wmv|mxf|flv|3gp)$/i;
const DATA_DIR = process.env.REELSYNC_DATA_DIR || path.join(__dirname, 'data');
const COMMENT_IMG_DIR = path.join(DATA_DIR, 'comment_images');
const COMMENT_IMAGE_URL = /^\/comment-images\/(cmt_[a-f0-9-]+\.[a-z0-9]+)$/;
const COMMENT_IMAGE_RETENTION_MS = 20 * 24 * 60 * 60 * 1000;
const COMMENT_IMAGE_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const DB_FILE = path.join(DATA_DIR, 'reelsync.json');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');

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
    draft: { status: 'todo', version: 0, files: [], history: [], latestComment: '', latestImages: [] }
  };
}

function defaultState() {
  return {
    _rev: 0,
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
    shots: [],
    archivedEpisodes: []
  };
}

const isRecord = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

function validState(state) {
  return isRecord(state) && isRecord(state.config) && isRecord(state.deadlines)
    && isRecord(state.reviewers) && Array.isArray(state.users) && state.users.every(isRecord)
    && Array.isArray(state.shots) && state.shots.every(shot => isRecord(shot) && typeof shot.id === 'string');
}

let db = defaultState();
const builtinAdmin = db.users[0];
if (fs.existsSync(DB_FILE)) {
  const saved = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  if (!isRecord(saved)) throw new Error('Invalid ReelSync database');
  if (!Array.isArray(saved.users)) saved.users = [];
  const loaded = { ...db, ...saved };
  if (!validState(loaded)) throw new Error('Invalid ReelSync database');
  normalizeShotStatuses(loaded.shots);
  db = loaded;
  db.shots = db.shots.map(shot => shot.episode ? shot : { ...shot, episode: db.config.episode || 'EP401' });
  if (!db.users.some(u => u.id === builtinAdmin.id || u.phone === builtinAdmin.phone)) {
    saveDB({ ...db, users: [builtinAdmin, ...db.users] });
  }
}

const stages = ['draft', 'screening', 'director'];
const stageLabels = { draft: '初稿', screening: '审片', director: '导审' };
const globalNoticeTitles = new Set([
  '已删除集数', '已删除文件', '已批准新成员', '添加成员成功', '目录配置已保存',
  '已新增镜头', '已新建集数', '复核完成', '批量标记特效', '批量取消特效',
  '已推进至审片', '已推进至导审', '拍屏无需改图', '无需改图'
]);
const reviewCells = stages.flatMap(stage => [
  [stage, 'image'], [stage, 'video'], ...(stage === 'screening' ? [] : [[stage, 'vfx']])
]);
function reviewCell(shot, stage, track) {
  return track === 'vfx' ? shot?.vfx?.[stage] : shot?.stages?.[stage]?.[track];
}
function ensureHistoryIds(shot, users) {
  for (const [stage, track] of reviewCells) {
    for (const entry of reviewCell(shot, stage, track)?.history || []) {
      entry.id ??= randomUUID();
      if (!Object.hasOwn(entry, 'authorId')) {
        const authors = users.filter(user => user.name === entry.user);
        entry.authorId = authors.length === 1 ? authors[0].id : null;
      }
    }
  }
}
db.shots.forEach(shot => {
  shot.uid ??= randomUUID();
  // Older bulk handoffs may have recorded the transition only in the target's history.
  for (const [stage, source, flag, action] of [
    ['screening', 'draft', 'screeningForced', '批量切换至审片'],
    ['director', 'screening', 'directorForced', '批量切换至导审']
  ]) {
    if (hasStoredReviewStage(shot, stage) && !isReviewStageApproved(shot, source)
      && ['image', 'video'].some(track => reviewCell(shot, stage, track)?.history?.some(
        entry => entry.action === action && entry.toStatus === 'pending'))) {
      shot[flag] = true;
    }
  }
  // Preserve old director records as history. Resume unfinished reviews in the single VFX queue.
  if (shot.vfx?.draft) {
    const { draft, director } = shot.vfx;
    if (draft.status === 'director_review' ||
        (draft.status === 'approved' && director && director.status !== 'approved'
          && stages.every(key => shot.stages?.[key]?.video?.status === 'locked'))) {
      draft.status = 'pending';
    }
    if (shot.hasVfx && draft.status === 'approved') shot.vfxAssignee ??= getAssignee(shot, 'vfx');
  }
  if (!db.reviewUploadTracking) {
    for (const [stage, track] of reviewCells) {
      const cell = reviewCell(shot, stage, track);
      const entry = cell?.history?.at(-1);
      // Recover pending submissions from before upload tracking was introduced.
      if (getStatusMeta(cell?.status).queue === 'review' && cell.status !== 'wait_confirm'
        && Number.isSafeInteger(cell.version) && cell.version > 0 && entry?.version === cell.version
        && entry.action === '提交 V' + cell.version && cell.files?.length
        && cell.files.every(file => typeof file?.diskPath === 'string' && file.diskPath)) {
        cell.pendingUploadVersion = cell.version;
      }
    }
  }
  for (const stage of Object.keys(shot.imageRevisionNotices || {})) {
    if (reviewCell(shot, stage, 'image')?.directApproval !== false) delete shot.imageRevisionNotices[stage];
  }
  ensureHistoryIds(shot, db.users);
});

function managesFolders(user) {
  return Boolean(user?.perms?.all || user?.perms?.manage);
}

// Keep file names for downloads. Only the host resolves references to disk paths.
const mediaPaths = new Map();
let limitedState, limitedSource;
function mediaRef(file) {
  if (!file || typeof file !== 'string') return file;
  const ref = 'media/' + createHash('sha256').update(file).digest('hex') + '/' + path.win32.basename(file);
  mediaPaths.set(ref, file);
  return ref;
}

function mapMedia(data, transform) {
  return JSON.parse(JSON.stringify(data, (key, value) => {
    if (key === 'frames' && Array.isArray(value)) return value.map(transform);
    if (typeof value !== 'string') return value;
    if (key === 'diskPath' || key === 'path' || key === 'folder') return transform(value);
    if (key === 'url' && value.startsWith('/api/media?p=')) {
      const file = new URLSearchParams(value.split('?')[1]).get('p');
      return '/api/media?p=' + encodeURIComponent(transform(file));
    }
    return value;
  }));
}

function publicState(user) {
  const manage = managesFolders(user);
  if (!manage && limitedSource === db) return limitedState;
  const state = { ...db, users: db.users.map(({ password, ...user }) => user) };
  if (manage) return state;
  const { episode, episodes, remindDays } = db.config;
  // Rebuild the index once per committed state, retaining uncommitted review uploads.
  mediaPaths.clear();
  for (const upload of recentReviewUploads.values()) {
    if (upload.expiresAt > Date.now()) mapMedia(upload.media, mediaRef);
  }
  limitedState = mapMedia({ ...state, config: { episode, episodes, remindDays } }, mediaRef);
  limitedSource = db;
  return limitedState;
}

const sessions = new Map();
const sessionLifetime = 15 * 24 * 60 * 60 * 1000;

function setSessionCookie(req, res, token) {
  res.cookie('reelsync_session', token, { httpOnly: true, sameSite: 'strict', secure: req.secure, maxAge: sessionLifetime, path: '/' });
}
function sessionToken(req) {
  return req.headers.cookie?.match(/(?:^|; *)reelsync_session=([a-f0-9-]+)(?:;|$)/)?.[1];
}
function sessionUser(token) {
  const session = sessions.get(token);
  if (!session || session.expires <= Date.now()) return null;
  return db.users.find(user => user.id === session.userId
    && user.password === session.password && user.status !== 'pending');
}

function requireUser(req, res, next) {
  const token = sessionToken(req);
  const user = sessionUser(token);
  const now = Date.now();
  if (!user) {
    sessions.delete(token);
    return res.status(401).json({ ok: false, error: '请重新登录' });
  }
  sessions.get(token).expires = now + sessionLifetime;
  setSessionCookie(req, res, token);
  req.reelUser = user;
  next();
}

function saveDB(next) {
  const tmp = DB_FILE + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, DB_FILE);
    db = next;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function newStatusEntry(before, cell) {
  const entry = cell?.history?.at(-1);
  if (entry?.toStatus && entry.toStatus === cell.status
    && cell.history.length > (before?.history?.length || 0)) return entry;
}

// Upload and submission are separate requests. Only a successful archive write can
// register a new upload for the matching shot, track, version and submitting user.
const recentReviewUploads = new Map();

function reviewUploadKey(shot, stage, track, actor) {
  return JSON.stringify([shot.uid, stage, track, actor.id]);
}

function reconcileReviewUploads(previous, shot, actor, usedUploads) {
  const uploadedApprovals = new Set();
  for (const [stage, track] of reviewCells) {
    const cell = reviewCell(shot, stage, track);
    if (!cell) continue;
    const before = reviewCell(previous, stage, track);
    let actualUpload = Number.isSafeInteger(cell.version) && before?.pendingUploadVersion === cell.version
      && Boolean(cell.files?.length)
      && isDeepStrictEqual(before.files?.map(file => file?.diskPath), cell.files.map(file => file?.diskPath));
    if (actor && cell.version > (before?.version || 0)) {
      const key = reviewUploadKey(shot, stage, track, actor);
      const upload = recentReviewUploads.get(key);
      if (upload?.version === cell.version && upload.expiresAt > Date.now() && isDeepStrictEqual(upload.files, cell.files)) {
        actualUpload = true;
        usedUploads.add(key);
      }
    }
    if (actualUpload && getStatusMeta(cell.status).queue === 'review' && cell.status !== 'wait_confirm') {
      cell.pendingUploadVersion = cell.version;
    } else {
      delete cell.pendingUploadVersion;
    }
    if (cell.status === 'approved' && before?.status !== 'approved') {
      cell.directApproval = !actualUpload;
      if (track === 'image' && actualUpload) uploadedApprovals.add(stage);
    } else if (cell.status === 'approved' && typeof before?.directApproval === 'boolean') {
      cell.directApproval = before.directApproval;
    } else {
      delete cell.directApproval;
    }
  }
  return uploadedApprovals;
}

function commitState(next, actor, vfxHandoff = null, clearedTracks = new Map()) {
  const previousByUid = new Map(db.shots.map(shot => [shot.uid, shot]));
  const changes = [];
  const usedUploads = new Set();
  for (const shot of next.shots) {
    const previous = previousByUid.get(shot.uid);
    if (previous === shot) continue;
    delete shot.assignmentHistory;
    delete shot.imageRevisionNotices;
    const uploadedApprovals = reconcileReviewUploads(previous, shot, actor, usedUploads);
    if (!previous) continue;
    if (actor) syncStageReviews(previous, shot, actor.name, nowTimeBJ(), actor.id);
    const assignments = ['image', 'video', 'vfx'].filter(track => (track !== 'vfx' || shot.hasVfx)
      && (getAssignee(previous, track) !== getAssignee(shot, track)
        || (track === 'vfx' && (previous.vfxAssignee == null) !== (shot.vfxAssignee == null))));
    if (shot === vfxHandoff && !assignments.includes('video')) assignments.push('video');
    const cleared = clearedTracks.get(shot.uid);
    const history = (previous.assignmentHistory || []).filter(entry =>
      !cleared || (entry.track && entry.track !== cleared));
    if (actor) {
      for (const track of assignments) {
        if (shot === vfxHandoff && track === 'vfx') continue;
        const credit = shot === vfxHandoff && track === 'video' ? { vfxMaker: shot.vfxAssignee } : {};
        history.push({ ...credit, track, assignee: getAssignee(shot, track), user: actor.name, time: nowTimeBJ(), recordedAt: Date.now() });
      }
    }
    if (history.length) shot.assignmentHistory = history;

    const videoChanged = stages.some(stage => {
      const before = reviewCell(previous, stage, 'video');
      const after = reviewCell(shot, stage, 'video');
      return before?.status !== after?.status || newStatusEntry(before, after);
    });
    const notices = videoChanged ? {} : { ...previous.imageRevisionNotices };
    for (const stage of stages) {
      const before = reviewCell(previous, stage, 'image');
      const image = reviewCell(shot, stage, 'image');
      if (image?.status !== 'approved' || before?.status !== image.status) delete notices[stage];
      if (uploadedApprovals.has(stage) && !reviewCell(shot, stage, 'video')?.directApproval) {
        notices[stage] = true;
      }
    }
    if (Object.keys(notices).length) shot.imageRevisionNotices = notices;
    changes.push({ previous, shot, assignments });
  }
  saveDB({ ...next, reviewUploadTracking: true, _rev: (db._rev || 0) + 1 });
  for (const key of usedUploads) recentReviewUploads.delete(key);
  let limited, full;
  for (const client of wss.clients) {
    if (client.readyState !== 1) continue;
    const user = sessionUser(client.sessionToken);
    const message = managesFolders(user)
      ? (full ??= JSON.stringify({ type: 'state:sync', payload: publicState(user) }))
      : (limited ??= JSON.stringify({ type: 'state:sync', payload: publicState() }));
    sendMessage(client, message);
  }
  if (!actor) return;
  for (const { previous, shot, assignments } of changes) notifyShotChanges(previous, shot, assignments, actor);
}

function notifyShotChanges(previous, shot, assignments, actor) {
  const shotLabel = `${shot.episode} · ${shot.id}`;
  const forReview = (track, user) => user.perms?.all || user.perms?.[track === 'image' ? 'imgReview' : 'vidReview'];
  for (const track of assignments) {
    const maker = getAssignee(shot, track);
    broadcast('notify', {
      title: `${trackLabels[track]}制作人员 → ${assigneeLabel(maker)}`, body: shotLabel,
      shotUid: shot.uid, track, maker, kind: 'assignment'
    }, user => maker ? user.name === maker : user.id === actor.id);
  }
  for (const [stage, track] of reviewCells) {
    if (track === 'vfx' && !shot.hasVfx) continue;
    const before = reviewCell(previous, stage, track);
    const cell = reviewCell(shot, stage, track);
    const { queue, label } = getStatusMeta(cell?.status, stage);
    if (!queue && cell?.status !== 'approved') continue;
    const entry = newStatusEntry(before, cell);
    if (before?.status === cell.status && !entry) continue;
    const maker = getAssignee(shot, track);
    const comment = entry && entry.comment !== historyStatusText(entry) ? entry.comment : '';
    const body = [shotLabel, stageLabels[stage], `制作：${assigneeLabel(maker)}`, comment].filter(Boolean).join(' · ');
    broadcast('notify', {
      title: queue === 'review' ? `${trackLabels[track]}${label}` : `${trackLabels[track]}${label} → ${assigneeLabel(maker)}`,
      body,
      shotUid: shot.uid, track, maker, stage, kind: queue === 'review' ? 'review' : 'production'
    }, user => queue === 'review' ? forReview(track, user) : (maker ? user.name === maker : user.id === actor.id));
  }
  for (const stage of stages) {
    if (!shot.imageRevisionNotices?.[stage] || previous.imageRevisionNotices?.[stage]) continue;
    broadcast('notify', { title: '氛围帧已修改', body: shotLabel, kind: 'image-revision', shotUid: shot.uid, stage, track: 'video', maker: getAssignee(shot, 'video') }, user => forReview('video', user));
  }
  if (shot.ly?.animFixState === 'wait_img_reviewer' && previous.ly?.animFixState !== 'wait_img_reviewer') {
    broadcast('notify', { title: '拍屏已改完，待图审确认', body: shotLabel, kind: 'ly', shotUid: shot.uid, track: 'image', maker: getAssignee(shot, 'image') }, user => forReview('image', user));
  }
}

function safeSegment(value) {
  return typeof value === 'string' && Boolean(value.trim())
    && value !== '.' && value !== '..' && !/[\\/:"<>|?*\x00-\x1f]/.test(value)
    && !/[. ]$/.test(value)
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
}

function insideDirectory(root, file) {
  const relative = path.relative(root, file);
  return Boolean(relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

// ==================== 3. 共享盘不分大小写目录识别 ====================
function cleanWinPath(p) {
  return String(p || '')
    .replace(/[\u200B-\u200F\u202A-\u202E\uFEFF]/g, '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .replace(/[\\/]+$/, (suffix, offset, value) => offset <= path.parse(value).root.length ? suffix[0] : '');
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

function imageArchiveMaker(shot) {
  return getAssignee(shot, 'image') || '未分配';
}

function buildArchiveDir(shot, stageKey, trackKey, episode) {
  const stLabel = stageKey === 'draft' ? '初稿' : (stageKey === 'screening' ? '审片' : '导审');
  if (trackKey === 'image') {
    return path.join(cleanWinPath(db.config.imageRoot), imageArchiveMaker(shot), stLabel);
  }
  const ep = episode || shot.episode || db.config.episode;
  const epDir = findSubdirCaseInsensitive(db.config.videoRoot, ep);
  const subName = stageKey === 'draft' ? 'MP4' : 'FIX';
  return findSubdirCaseInsensitive(epDir, subName);
}

// ==================== 4. Express + WebSocket 服务 ====================
const app = express();
app.use(express.json({ limit: '50mb' }));
app.get('/exceljs.js', (_req, res) => res.sendFile(require.resolve('exceljs/dist/exceljs.min.js')));
app.get("/sheetjs.js", (_req, res) => res.sendFile(path.join(path.dirname(require.resolve("@e965/xlsx")), "dist", "xlsx.full.min.js")));
app.use(express.static(path.join(__dirname, '..', 'web'), {
  etag: false,
  lastModified: false,
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
}));
app.get('/comment-images/:name', (req, res, next) => {
  const name = req.params.name;
  if (!commentImageName('/comment-images/' + name)) return res.sendStatus(404);
  for (const root of commentImageRoots()) {
    const file = path.join(root, name);
    try {
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    } catch {
      continue;
    }
    return res.sendFile(file, { headers: { 'X-Content-Type-Options': 'nosniff' } }, error => {
      if (error) next(error);
    });
  }
  res.sendStatus(404);
});

const uploadDisk = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      try { fs.mkdirSync(UPLOAD_DIR, { recursive: true }); } catch (err) { return cb(err); }
      cb(null, UPLOAD_DIR);
    },
    filename: (_req, _file, cb) => cb(null, randomUUID())
  }),
  limits: { fileSize: 1024 * 1024 * 1024, fields: 12, files: 50 }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });
wss.on('error', err => { if (server.listening) console.error('WebSocket server error:', err.message); });

function sendMessage(client, message, size = Buffer.byteLength(message)) {
  if (client.bufferedAmount > 0 && client.bufferedAmount + size > 64 * 1024 * 1024) client.terminate();
  else client.send(message);
}

function broadcast(type, payload, acceptsUser) {
  const shared = JSON.stringify({ type, payload });
  const sharedSize = Buffer.byteLength(shared);
  wss.clients.forEach(c => {
    if (c.readyState !== 1) return;
    let msg = shared;
    let size = sharedSize;
    if (acceptsUser) {
      const user = sessionUser(c.sessionToken);
      if (!user || !acceptsUser(user)) return;
      msg = JSON.stringify({ type, payload: { ...payload, recipientId: user.id } });
      size = Buffer.byteLength(msg);
    }
    sendMessage(c, msg, size);
  });
}

wss.on('connection', (ws, req) => {
  ws.sessionToken = sessionToken(req);
  ws.on('error', () => ws.terminate());
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.send(JSON.stringify({ type: 'state:sync', payload: publicState(sessionUser(ws.sessionToken)) }));
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) ws.terminate();
    else { ws.isAlive = false; ws.ping(); }
  }
}, 30000);
heartbeat.unref();
wss.on('close', () => clearInterval(heartbeat));

// 获取全量状态
app.get('/api/state', (req, res) => res.json(publicState(sessionUser(sessionToken(req)))));

function canApproveTrack(actor, track) {
  return Boolean(actor?.perms?.all || actor?.perms?.[track === 'image' ? 'imgReview' : 'vidReview']);
}

function requireLeader(req, res, next) {
  if (!isLeaderOrAdmin(req.reelUser)) return res.status(403).json({ ok: false, error: '仅管理员或组长可操作' });
  next();
}

// 同步状态（服务端权限校验 + 并发安全合并 + 评论防覆盖）
app.post('/api/state', requireUser, (req, res) => {
  const { nextState, notify, baseRev } = req.body || {};
  const actorUser = req.reelUser;
  const canManage = managesFolders(actorUser);
  const recoverPrimary = !canManage && actorUser.id === 'u_admin'
    && !db.users.some(user => user.perms?.all)
    && Array.isArray(nextState?.users)
    && nextState.users.some(user => user?.id === actorUser.id && user.perms?.all === true);
  if (!recoverPrimary && !isLeaderOrAdmin(actorUser)) {
    return res.status(403).json({ ok: false, error: '仅管理员或组长可操作' });
  }
  if (!validState(nextState)) return res.status(400).json({ ok: false, error: '状态数据无效' });
  if (!Number.isSafeInteger(baseRev) || baseRev < 0) {
    return res.status(400).json({ ok: false, error: '状态版本号无效' });
  }
  if (typeof baseRev === 'number' && baseRev !== (db._rev || 0)) {
    return res.status(409).json({ ok: false, error: '主机状态已更新，请重新提交本次操作' });
  }

  if (recoverPrimary) {
    // Without manage, only restore the primary account. Ignore all other submitted edits.
    const users = db.users.map(user => user.id === actorUser.id
      ? { ...user, perms: { ...user.perms, all: true, manage: true } } : user);
    commitState({ ...db, users }, actorUser);
    return res.json({ ok: true, rev: db._rev });
  }
  nextState.shots = mapMedia(nextState.shots, file => mediaPaths.get(file) || file);
  normalizeShotStatuses(nextState.shots);
  const actor = actorUser.name;
  const isAll = Boolean(actorUser?.perms?.all);
  if (canManage) {
    nextState.config = { ...db.config, ...nextState.config };
  } else {
    const config = { ...db.config };
    for (const key of ['episode', 'episodes', 'remindDays']) {
      if (Object.hasOwn(nextState.config, key)) config[key] = nextState.config[key];
    }
    nextState.config = config;
  }
  const defEp = db.config?.episode || 'EP401';
  const currentCommentRoot = db.config.commentImageRoot || '';
  const requestedCommentRoot = canManage && Object.hasOwn(nextState.config, 'commentImageRoot')
    ? nextState.config.commentImageRoot : currentCommentRoot;
  if (typeof requestedCommentRoot !== 'string') {
    return res.status(400).json({ ok: false, error: '返修图片保存目录无效' });
  }
  const commentImageRoot = cleanWinPath(requestedCommentRoot);
  const shotKey = (s) => `${s.episode || defEp}::${s.id}`;
  const oldMap = new Map(db.shots.map(shot => [shotKey(shot), shot]));
  const renamedMembers = new Map();

  if (!canManage) {
    nextState.users = db.users;
  } else {
    // Only the server can grant restoration after a full admin adjusts their own business permissions.
    for (const user of nextState.users) delete user.canRestoreAll;
    const usersById = new Map(nextState.users.map(user => [user.id, user]));
    if (usersById.size !== nextState.users.length) {
      return res.status(400).json({ ok: false, error: '存在重复成员' });
    }
    for (const oldUser of db.users) {
      const incoming = usersById.get(oldUser.id);
      // Shots store names. Only treat an unambiguous change for the same member as a rename.
      if (oldUser.name && incoming?.name && incoming.name !== oldUser.name
        && !db.users.some(user => user !== oldUser && user.name === oldUser.name)
        && !nextState.users.some(user => user !== incoming && user.name === incoming.name)) {
        renamedMembers.set(oldUser.name, incoming.name);
      }
      if (incoming) incoming.password ??= oldUser.password;
      const self = oldUser.id === actorUser.id;
      if (incoming?.perms?.manage && !incoming.perms.all && incoming.status === oldUser.status
        && (self ? isAll || oldUser.canRestoreAll : oldUser.canRestoreAll && isDeepStrictEqual(incoming.perms, oldUser.perms))) {
        incoming.canRestoreAll = true;
      }
      if (isDeepStrictEqual(incoming, oldUser)) continue;
      const rank = reviewRoleRank(actorUser);
      // Only a full administrator may promote a lower-ranked member to full access.
      const allowed = self
        ? incoming && incoming.status === oldUser.status && (reviewRoleRank(incoming) <= rank
          || oldUser.canRestoreAll || (oldUser.id === 'u_admin' && incoming.perms?.all === true))
        : rank > reviewRoleRank(oldUser) && (!incoming || isAll || rank > reviewRoleRank(incoming));
      if (!allowed) {
        return res.status(403).json({ ok: false, error: '无权管理该成员或授予相应权限' });
      }
    }
    if (nextState.users.some(user => !db.users.some(old => old.id === user.id)
      && reviewRoleRank(user) >= reviewRoleRank(actorUser))) {
      return res.status(403).json({ ok: false, error: '无权授予相应权限' });
    }
    if (!nextState.users.some(user => user.status !== 'pending' && reviewRoleRank(user) > 0)) {
      return res.status(403).json({ ok: false, error: '至少保留 1 名管理员' });
    }
    if (new Set(nextState.users.map(user => user.phone)).size !== nextState.users.length) {
      return res.status(400).json({ ok: false, error: '手机号已存在' });
    }
  }

  const previousByUid = new Map(db.shots.map(shot => [shot.uid, shot]));
  const seen = new Set();
  nextState.shots = nextState.shots.map(shot => shot.episode ? shot : { ...shot, episode: defEp });
  for (const shot of nextState.shots) {
    const previous = previousByUid.get(shot.uid) || oldMap.get(shotKey(shot));
    if (previous === shot) continue;
    shot.uid = previous?.uid || randomUUID();
    if (previous?.precheck) shot.precheck = previous.precheck;
    else delete shot.precheck;
    for (const flag of ['screeningForced', 'directorForced', 'finalized']) {
      if (previous?.[flag] === true) shot[flag] = true;
      else delete shot[flag];
    }
    if (previous?.hasVfx && previous.vfx?.draft?.status === 'approved' && shot.vfxAssignee == null) {
      shot.vfxAssignee = getAssignee(previous, 'vfx');
    }
    const oldDirector = previous?.vfx?.director;
    if (shot.vfx?.draft?.status === 'director_review' ||
        (!isDeepStrictEqual(shot.vfx?.director, oldDirector) &&
          (oldDirector || shot.vfx?.director?.status !== 'locked'))) {
      return res.status(400).json({ ok: false, error: '特效仅支持初稿审核' });
    }
    if (shot.hasVfx) {
      if (shot.vfx?.draft?.status === 'approved' && previous?.vfx?.draft?.status !== 'approved') {
        return res.status(400).json({ ok: false, error: '请通过特效审核面板确认通过并推送给接手人' });
      }
      if (previous && getActiveVfxStage(shot) !== 'done'
        && (shot.vidAssignee || '') !== (previous.vidAssignee || '')
        && renamedMembers.get(previous.vidAssignee) !== (shot.vidAssignee || '')) {
        return res.status(400).json({ ok: false, error: '请先完成特效审核，再分配混制制作人' });
      }
    }
    if (seen.has(shot.uid)) return res.status(400).json({ ok: false, error: '存在重复镜头' });
    seen.add(shot.uid);
    // Older clients may include an automatic stage change in their approval save.
    // Keep the approval and only open stages through the advance endpoint.
    for (const stage of ['screening', 'director']) {
      if (!hasReviewStageStarted(previous, stage) && hasStoredReviewStage(shot, stage)) {
        if (previous?.stages?.[stage]) shot.stages[stage] = previous.stages[stage];
        else if (shot.stages?.[stage]) {
          for (const cell of Object.values(shot.stages[stage])) {
            if (isRecord(cell)) cell.status = 'locked';
          }
        }
      }
    }
    for (const [stage, track] of reviewCells) {
      const before = reviewCell(previous, stage, track);
      const cell = reviewCell(shot, stage, track);
      const history = cell?.history || [];
      const oldHistory = before?.history || [];
      if (track === 'video' && cell?.status === 'approved' && before?.status !== 'approved'
        && getActiveVfxStage(shot) !== 'done') {
        return res.status(400).json({ ok: false, error: '请先完成特效审核，再通过混制' });
      }
      if (cell?.status === 'approved' && before?.status !== 'approved' && !canApproveTrack(actorUser, track)) {
        return res.status(403).json({ ok: false, error: '仅对应环节的审核人可以通过镜头' });
      }
      if (!Array.isArray(history) || history.length < oldHistory.length) {
        return res.status(403).json({ ok: false, error: '不能删除审核记录' });
      }
      for (const [index, entry] of history.entries()) {
        if (!isRecord(entry)) return res.status(400).json({ ok: false, error: '审核记录无效' });
        const original = oldHistory[index];
        if (original) {
          const { resolvedInVersion, ...content } = entry;
          const { resolvedInVersion: oldResolution, ...oldContent } = original;
          if (!isDeepStrictEqual(content, oldContent)) {
            return res.status(403).json({ ok: false, error: '请通过意见编辑接口修改审核记录' });
          }
        } else {
          if (!/^[0-9a-f]{32}$/.test(entry.id || '') || history.slice(0, index).some(item => item.id === entry.id)) {
            entry.id = randomUUID();
          }
          if (entry.toStatus === 'approved' && !canApproveTrack(actorUser, track)) {
            return res.status(403).json({ ok: false, error: '仅对应环节的审核人可以记录通过' });
          }
          entry.authorId = actorUser.id;
          entry.user = actor;
        }
      }
      if (before && cell && history.length === oldHistory.length
        && (!isDeepStrictEqual(cell.latestComment, before.latestComment) || !isDeepStrictEqual(cell.latestImages, before.latestImages))) {
        return res.status(403).json({ ok: false, error: '修改意见需保留审核记录' });
      }
    }
    ensureHistoryIds(shot, db.users);
  }
  if (commentImageRoot !== currentCommentRoot && commentImageRoot) {
    if (!path.isAbsolute(commentImageRoot)) {
      return res.status(400).json({ ok: false, error: '请输入主机上的绝对路径作为返修图片保存目录' });
    }
    try {
      fs.mkdirSync(commentImageRoot, { recursive: true });
      fs.accessSync(commentImageRoot, fs.constants.W_OK);
    } catch (error) {
      return res.status(400).json({ ok: false, error: '主机无法写入返修图片保存目录：' + (error.code || error.message) });
    }
  }
  const commentImagePreviousRoots = [...new Set([
    ...(db.config.commentImagePreviousRoots || []), currentCommentRoot
  ].filter(root => root && root !== commentImageRoot))];
  nextState.config = { ...nextState.config, commentImageRoot, commentImagePreviousRoots };
  const episodes = nextState.config.episodes;
  nextState.archivedEpisodes = db.archivedEpisodes.filter(({ episode }) =>
    !Array.isArray(episodes) || episodes.includes(episode) || nextState.shots.some(shot => shot.episode === episode));
  commitState(nextState, actorUser);
  // Older clients may send their own shot notifications. Those are produced from committed state.
  if (globalNoticeTitles.has(notify?.title) && typeof notify.body === 'string') {
    broadcast('notify', { title: notify.title, body: notify.body });
  }
  res.json({ ok: true, rev: db._rev });
});

function checkReviewRevision(req, res, next) {
  if (req.body?.baseRev !== (db._rev || 0)) {
    return res.status(409).json({ ok: false, error: '主机状态已更新，请重新操作' });
  }
  next();
}

app.post('/api/episodes/archive', requireUser, requireLeader, checkReviewRevision, (req, res) => {
  const { perms } = req.reelUser;
  if (!(perms?.all || perms?.manage || perms?.imgReview || perms?.vidReview)) {
    return res.status(403).json({ ok: false, error: '无权管理集数归档' });
  }
  const { episode, archived } = req.body;
  const episodes = db.config.episodes?.length ? db.config.episodes : [db.config.episode || 'EP401'];
  if (typeof archived !== 'boolean' || !episodes.includes(episode)) {
    return res.status(400).json({ ok: false, error: '请选择要操作的集数' });
  }
  const existing = db.archivedEpisodes.find(item => item.episode === episode);
  if (archived !== Boolean(existing)) {
    const archivedEpisodes = archived
      ? [...db.archivedEpisodes, { episode, archivedAt: new Date().toISOString() }]
      : db.archivedEpisodes.filter(item => item.episode !== episode);
    commitState({ ...db, archivedEpisodes });
  }
  res.json({ ok: true, state: publicState(req.reelUser) });
});

function appendReviewStatus(cell, actor, status, action, comment, images = []) {
  const entry = {
    id: randomUUID(), authorId: actor.id, time: nowTimeBJ(), recordedAt: Date.now(), user: actor.name,
    action, fromStatus: cell.status, toStatus: status, images
  };
  entry.comment = comment || historyStatusText(entry);
  (cell.history ??= []).push(entry);
  cell.status = status;
  return entry;
}

function requirePrecheck(req, res, next) {
  const uid = req.path === '/api/comment-image' ? req.query.precheck : req.body?.uid;
  const shot = db.shots.find(item => item.uid === uid);
  const status = req.path === '/api/precheck' ? req.body?.status : undefined;
  if (!canPrecheck(req.reelUser, shot, status)) return res.status(403).json({ ok: false, error: '无权执行该镜头的拍屏检查' });
  req.checkedShot = shot;
  next();
}

app.post('/api/precheck', requireUser, requirePrecheck, checkReviewRevision, (req, res) => {
  const { status, comment = '', images = [] } = req.body;
  if (!['started', 'rework', 'reset'].includes(status) || typeof comment !== 'string'
      || !Array.isArray(images) || images.some(url => !commentImageName(url))
      || (status !== 'rework' && (comment || images.length))) {
    return res.status(400).json({ ok: false, error: '拍屏检查状态、意见或截图无效' });
  }
  const previous = req.checkedShot;
  const shot = { ...previous };
  if (status === 'reset') {
    delete shot.precheck;
  } else {
    const entry = { status, user: req.reelUser.name, time: nowTimeBJ(), comment: comment.trim(), images };
    shot.precheck = { status, history: [...(previous.precheck?.history || []), entry] };
  }
  commitState({ ...db, shots: db.shots.map(item => item === previous ? shot : item) }, req.reelUser);
  res.json({ ok: true, state: publicState(req.reelUser) });
});

app.post('/api/reviews/vfx-approve', requireUser, requireLeader, checkReviewRevision, (req, res) => {
  const actor = req.reelUser;
  if (!canApproveTrack(actor, 'vfx')) {
    return res.status(403).json({ ok: false, error: '无权审核特效' });
  }
  const { uid, stage, maker, comment = '', images = [], pushLy } = req.body;
  const previous = db.shots.find(shot => shot.uid === uid);
  const active = getActiveVfxStage(previous);
  const current = reviewStages.findLast(({ key }) => hasReviewStageStarted(previous, key))?.key;
  const recovery = previous?.hasVfx && active === 'done' && stage === 'draft'
    && (!getAssignee(previous, 'video') || reviewCell(previous, current, 'video')?.status === 'locked');
  const cell = reviewCell(previous, stage, 'vfx');
  if (!previous?.hasVfx || !cell || stage !== 'draft'
    || (!recovery && (active !== stage || cell.status === 'locked'))) {
    return res.status(400).json({ ok: false, error: '该特效环节尚未开放或已交接' });
  }
  if (typeof comment !== 'string' || !Array.isArray(images) || images.some(url => !commentImageName(url))) {
    return res.status(400).json({ ok: false, error: '特效意见或附图无效' });
  }
  const vfxMaker = getAssignee(previous, 'vfx');
  if (!maker || !db.users.some(user => user.name === maker && user.status !== 'pending'
    && (user.perms?.all || user.perms?.vidMake || user.id === actor.id || maker === vfxMaker
      || maker === getAssignee(previous, 'video')))) {
    return res.status(400).json({ ok: false, error: '请选择接手混制的制作人' });
  }

  const shot = structuredClone(previous);
  const review = reviewCell(shot, stage, 'vfx');
  if (!recovery) {
    review.latestComment = comment.trim() || '通过';
    review.latestImages = images;
    appendReviewStatus(review, actor, 'approved', '审核通过', review.latestComment, images);
    if (pushLy === true) {
      shot.ly.animFixState = 'needs_fix';
      shot.ly.animFixNote = comment.trim() || '动画需修改';
    }
  }
  shot.vfxAssignee = vfxMaker;
  shot.vidAssignee = maker;
  const video = reviewCell(shot, current, 'video');
  if (video && ['locked', 'todo'].includes(video.status)) {
    appendReviewStatus(video, actor, 'todo', '特效通过·推送混制');
  }
  commitState({ ...db, shots: db.shots.map(item => item === previous ? shot : item) }, actor, shot);
  res.json({ ok: true, state: publicState(req.reelUser) });
});

function batchReviewStatus(req, res, track) {
  const actor = req.reelUser;
  const image = track === 'image';
  const vfx = track === 'vfx';
  const label = trackLabels[track];
  const allowedStatuses = vfx ? ['todo'] : image ? ['todo', 'pending', 'rework', 'approved'] : videoReviewStatuses;
  if (!(actor.perms?.all || actor.perms?.manage || actor.perms?.[image ? 'imgReview' : 'vidReview'])) {
    return res.status(403).json({ ok: false, error: `无权批量切换${label}状态` });
  }
  const { targets, status, clearReview = false } = req.body;
  if (typeof clearReview !== 'boolean' || (clearReview && status !== 'todo')) {
    return res.status(400).json({ ok: false, error: '清空意见时必须重置为待制作' });
  }
  if (!Array.isArray(targets) || !targets.length || !allowedStatuses.includes(status)) {
    return res.status(400).json({ ok: false, error: '请选择镜头和目标状态' });
  }
  if (status === 'approved' && !canApproveTrack(actor, track)) {
    return res.status(403).json({ ok: false, error: '仅对应环节的审核人可以通过镜头' });
  }
  const next = structuredClone(db);
  const byUid = new Map(next.shots.map((shot, index) => [shot.uid, index]));
  const seen = new Set();
  const clearedTracks = new Map();
  let changed = 0;
  for (const target of targets) {
    const index = byUid.get(target?.uid);
    const shot = next.shots[index];
    const stage = target?.stage;
    const cell = reviewCell(shot, stage, track);
    if (!stages.includes(stage) || !cell || !hasReviewStageStarted(shot, stage) || (vfx && (!shot.hasVfx || stage !== 'draft'))) {
      return res.status(400).json({ ok: false, error: `批量操作包含未开放的${label}审核项` });
    }
    const nextStage = reviewStages[reviewStages.findIndex(item => item.key === stage) + 1];
    const reopenFinal = status === 'todo' && nextStage.key === 'done';
    if (!vfx && ((!reopenFinal && hasReviewStageStarted(shot, nextStage.key))
      || (!image && getActiveVfxStage(shot) !== 'done'))) {
      return res.status(400).json({ ok: false, error: '已交接或仍待特效通过的审核项不能切换状态' });
    }
    const key = JSON.stringify([shot.uid, stage]);
    if (seen.has(key) || (!clearReview && cell.status === status && status !== 'rework')) continue;
    seen.add(key);
    if (clearReview) {
      clearedTracks.set(shot.uid, track);
      cell.latestComment = '';
      cell.latestImages = [];
      cell.history = [];
      if (stage !== 'draft') cell.hideEarlierReviews = true;
      if (image && stage === 'draft') delete shot.precheck;
    } else {
      const time = nowTimeBJ();
      const entry = {
        id: randomUUID(), authorId: actor.id, time, recordedAt: Date.now(), user: actor.name, action: '批量切换状态',
        fromStatus: cell.status, toStatus: status, images: []
      };
      entry.comment = status === 'rework' ? defaultReworkComment(stage) : historyStatusText(entry);
      (cell.history ??= []).push(entry);
      if (status === 'rework') {
        cell.latestComment = entry.comment;
        cell.latestImages = [];
      }
    }
    cell.status = status;
    if (status === 'todo') {
      if (reopenFinal || vfx) delete shot.finalized;
      if (image) cell.escalatedFromVideo = false;
    }
    if (image && status === 'approved') {
      const video = reviewCell(shot, stage, 'video');
      if (video?.status === 'locked' && getActiveVfxStage(shot) === 'done') video.status = 'todo';
    }
    ensureHistoryIds(shot, db.users);
    changed++;
  }
  if (changed) commitState(next, actor, null, clearedTracks);
  res.json({ ok: true, changed, state: publicState(req.reelUser) });
}
app.post('/api/reviews/video-status', requireUser, requireLeader, checkReviewRevision, (req, res) => batchReviewStatus(req, res, 'video'));
app.post('/api/reviews/vfx-status', requireUser, requireLeader, checkReviewRevision, (req, res) => batchReviewStatus(req, res, 'vfx'));
app.post('/api/reviews/image-status', requireUser, requireLeader, checkReviewRevision, (req, res) => batchReviewStatus(req, res, 'image'));

function hasScreeningFeedback(shot) {
  if (shot.deferredIssues?.some(issue => !issue.resolved && issue.targetStage === 'screening')) return true;
  return ['image', 'video'].some(track => {
    const cell = shot.stages.draft[track];
    if (cell.status === 'rework' || cell.latestImages?.length) return true;
    const history = cell.history || [];
    if (history.some(entry => !entry.clearedReview && isReviewOpinion(entry))) return true;
    // Upload notes also populate latestComment, sometimes with a maker prefix.
    const comment = cell.latestComment || '';
    return isReviewOpinion({ comment }) && !history.some(entry =>
      entry.comment && (comment === entry.comment || comment.endsWith('：' + entry.comment)));
  });
}

function advanceEpisodeStage(req, res, from) {
  const actor = req.reelUser;
  if (!(actor.perms?.all || actor.perms?.manage || actor.perms?.imgReview || actor.perms?.vidReview)) {
    return res.status(403).json({ ok: false, error: '无权切换审核环节' });
  }
  const { episode, onlyApproved, uid } = req.body;
  const sourceIndex = reviewStages.findIndex(stage => stage.key === from);
  const laterStages = sourceIndex < 0 ? [] : reviewStages.slice(sourceIndex + 1);
  const target = laterStages[0];
  const defaultEpisode = db.config.episode || 'EP401';
  const episodes = db.config.episodes?.length ? db.config.episodes : [defaultEpisode];
  if (!episodes.includes(episode) || !target || (onlyApproved !== undefined && typeof onlyApproved !== 'boolean')
    || (uid !== undefined && (typeof uid !== 'string' || !uid))) {
    return res.status(400).json({ ok: false, error: '请选择集数、审核环节和切换范围' });
  }

  if (uid !== undefined && !db.shots.some(shot => shot.uid === uid && (shot.episode || defaultEpisode) === episode)) {
    return res.status(404).json({ ok: false, error: '未找到镜头' });
  }

  const includeUnapproved = target.key !== 'done' && uid === undefined && onlyApproved === false;
  if (includeUnapproved && !canApproveTrack(actor, 'video')) {
    return res.status(403).json({ ok: false, error: '仅视频审核人可以跳过通过条件' });
  }
  const includeFeedback = target.key === 'screening' && uid === undefined
    && req.body.includeFeedback === true && canApproveTrack(actor, 'video');
  let changed = 0, alreadyStarted = 0, notApproved = 0, notStarted = 0, waitingForVfx = 0;
  const time = nowTimeBJ();
  const shots = db.shots.map(shot => {
    if ((shot.episode || defaultEpisode) !== episode || (uid !== undefined && shot.uid !== uid)) return shot;
    if (laterStages.some(stage => hasReviewStageStarted(shot, stage.key))) {
      alreadyStarted++;
      return shot;
    }
    if (!hasReviewStageStarted(shot, from)) {
      notStarted++;
      return shot;
    }
    if (getActiveVfxStage(shot) !== 'done') {
      waitingForVfx++;
      return shot;
    }
    const approved = isReviewStageApproved(shot, from);
    if (!approved && !includeUnapproved && !(includeFeedback && hasScreeningFeedback(shot))) {
      notApproved++;
      return shot;
    }
    const next = structuredClone(shot);
    if (!approved) {
      if (target.key === 'screening') next.screeningForced = true;
      if (target.key === 'director') next.directorForced = true;
    }
    if (target.key === 'done') {
      next.finalized = true;
    } else {
      prepareReviewStage(next, from, target.key, cell => {
        const entry = {
          id: randomUUID(), authorId: actor.id, time, recordedAt: Date.now(), user: actor.name,
          action: uid === undefined ? `批量切换至${target.label}` : `推进至${target.label}`, fromStatus: cell.status, toStatus: 'pending', images: []
        };
        entry.comment = historyStatusText(entry);
        (cell.history ??= []).push(entry);
        cell.status = 'pending';
      });
    }
    changed++;
    return next;
  });
  const body = `${episode} 已推进 ${changed} 个，已进入${target.label}或后续环节 ${alreadyStarted} 个，未通过而保留 ${notApproved} 个，尚未进入当前环节 ${notStarted} 个，等待特效通过 ${waitingForVfx} 个`;
  const feedback = { title: `整集推进至${target.label}`, body };
  if (changed) commitState({ ...db, shots }, actor);
  res.json({ ok: true, changed, alreadyStarted, notApproved, notStarted, waitingForVfx, feedback, state: publicState(req.reelUser) });
}

app.post('/api/reviews/advance-stage', requireUser, requireLeader, checkReviewRevision, (req, res) => advanceEpisodeStage(req, res, req.body.from));
app.post('/api/reviews/start-screening', requireUser, requireLeader, checkReviewRevision, (req, res) => advanceEpisodeStage(req, res, 'draft'));

app.post('/api/reviews/comment', requireUser, requireLeader, checkReviewRevision, (req, res) => {
  const { uid, stage, track, id, comment, images = undefined } = req.body;
  const next = structuredClone(db);
  const shot = next.shots.find(item => item.uid === uid);
  const cell = reviewCell(shot, stage, track);
  const entry = cell?.history?.find(item => item.id === id);
  if (!entry || (track === 'vfx' && stage !== 'draft') || (track !== 'vfx' && !hasReviewStageStarted(shot, stage)) || !reviewCells.some(([s, t]) => s === stage && t === track)) {
    return res.status(404).json({ ok: false, error: '审核意见不存在' });
  }
  const author = db.users.find(user => user.id === entry.authorId);
  if (!canEditReview(req.reelUser, author)) {
    return res.status(403).json({ ok: false, error: '无权编辑该意见' });
  }
  const text = typeof comment === 'string' ? comment.trim() : '';
  const attachments = images === undefined ? (entry.images || []) : images;
  const oldImages = entry.images || [];
  if (!Array.isArray(attachments) || attachments.length > 50 || attachments.some(url =>
    typeof url !== 'string' || (!oldImages.includes(url) && !commentImageName(url)))) {
    return res.status(400).json({ ok: false, error: '意见附图无效' });
  }
  const oldText = entry.comment === historyStatusText(entry) ? '' : entry.comment;
  if (typeof comment !== 'string' || text.length > 8000 || (!oldText && !oldImages.length)) {
    return res.status(400).json({ ok: false, error: '审核意见无效或过长' });
  }
  const current = cell.history.findLast(item => {
    const imagesMatch = isDeepStrictEqual(cell.latestImages || [], item.images || []);
    return imagesMatch && (item.comment ? (
      cell.latestComment === item.comment || cell.latestComment?.endsWith('：' + item.comment)
      || cell.latestComment === '🚨[视审退回·待确认] ' + item.comment
    ) : !cell.latestComment && item.images?.length);
  });
  if (current === entry) {
    const prefix = oldText ? cell.latestComment.slice(0, -oldText.length) : '';
    cell.latestComment = text ? prefix + text : '';
    cell.latestImages = attachments;
  }
  entry.comment = text;
  entry.images = attachments;
  entry.editedAt = nowTimeBJ();
  commitState(next);
  res.json({ ok: true, state: publicState(req.reelUser) });
});

// 扫描视频总目录下的所有集数（及不分大小写检测 MP4 / FIX）
app.post('/api/paths/scan-episodes', requireUser, requireLeader, (req, res) => {
  if (!managesFolders(req.reelUser)) return res.sendStatus(403);
  const videoRoot = cleanWinPath(req.body?.videoRoot || db.config.videoRoot);
  const config = { ...db.config, videoRoot };
  if (!videoRoot || !fs.existsSync(videoRoot)) {
    commitState({ ...db, config });
    return res.json({ ok: true, exists: false, episodes: config.episodes, message: `目录不存在（当前演示模式）：${videoRoot}` });
  }
  const dirs = fs.readdirSync(videoRoot, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name)
    .sort();
  if (dirs.length) {
    // 给旧数据补齐所属集数，再修改默认集数。
    config.episodes = dirs;
    if (!dirs.includes(config.episode)) config.episode = dirs[0];
  }
  const shots = db.shots.map(shot => shot.episode ? shot : { ...shot, episode: db.config.episode });
  commitState({ ...db, config, shots });
  res.json({ ok: true, exists: true, episodes: config.episodes });
});

// 一键同步当前集数的 LY 拍屏序列帧文件夹
app.post('/api/ly/sync', requireUser, requireLeader, (req, res) => {
  const manage = managesFolders(req.reelUser);
  if (!manage && req.body?.lyRoot !== undefined) return res.sendStatus(403);
  const lyRoot = cleanWinPath(req.body?.lyRoot || db.config.lyRoot);
  const ep = String(req.body?.episode || db.config.episode || '').trim();
  if (!safeSegment(ep)) return res.status(400).json({ ok: false, error: '集数目录名无效' });
  if (!lyRoot || !fs.existsSync(lyRoot)) {
    if (!manage) return res.json({ ok: true, synced: 0, message: '根目录无法访问' });
    let errCode = '';
    try { fs.statSync(lyRoot); } catch (e) { errCode = e.code || e.message; }
    return res.json({ ok: true, synced: 0, message: `根目录无法访问：${lyRoot}（${errCode || '路径不存在'}）。提示：请点击输入框旁「📂」直接选择文件夹，且确保主机端本机可访问该路径。` });
  }
  const epDir = findSubdirCaseInsensitive(lyRoot, ep);
  if (!fs.existsSync(epDir)) {
    if (!manage) return res.json({ ok: true, synced: 0, message: '未找到集数目录' });
    let hint = '';
    try {
      const avail = fs.readdirSync(lyRoot, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).slice(0, 8);
      if (avail.length) hint = `；该目录下实际有：${avail.join(', ')}（请先切换到对应集数）`;
    } catch {}
    return res.json({ ok: true, synced: 0, message: `未找到集数目录 ${epDir}${hint}` });
  }
  const mrDir = findSubdirCaseInsensitive(epDir, 'MovieRenders');
  const scanDir = fs.existsSync(mrDir) && fs.statSync(mrDir).isDirectory() ? mrDir : epDir;
  const shotDirs = fs.readdirSync(scanDir, { withFileTypes: true }).filter(d => d.isDirectory());
  let synced = 0;
  const emptyDirs = [];
  const defEp = db.config.episode || ep;
  const shots = db.shots.map(shot => (shot.episode || defEp) === ep ? { ...shot, ly: { ...shot.ly } } : shot);
  const epShots = shots.filter(s => (s.episode || defEp) === ep);
  const matchesByShot = new Map();
  for (const dir of shotDirs) {
    const folder = dir.name.toLowerCase();
    const exact = epShots.filter(shot => shot.id.toLowerCase() === folder);
    const suffix = epShots.filter(shot => {
      const id = shot.id.toLowerCase();
      return id.endsWith('_' + folder) || folder.endsWith('_' + id);
    });
    const legacy = epShots.filter(shot => shot.id.toLowerCase().endsWith(folder));
    const [matches, rank] = exact.length ? [exact, 3] : suffix.length ? [suffix, 2] : [legacy, 1];
    if (matches.length !== 1) continue;
    const shot = matches[0];
    const current = matchesByShot.get(shot);
    if (!current || rank > current.rank) matchesByShot.set(shot, { dir, rank });
    else if (rank === current.rank) current.dir = null;
  }
  for (const [shot, { dir }] of matchesByShot) {
    if (!dir) continue;
    const fullDir = path.join(scanDir, dir.name);
    const frames = fs.readdirSync(fullDir, { withFileTypes: true })
      .filter(f => f.isFile() && /\.(png|jpg|jpeg|webp)$/i.test(f.name))
      .map(f => f.name)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
      .map(f => path.join(fullDir, f));
    const relFolder = path.relative(lyRoot, fullDir);
    shot.episode = ep;
    shot.ly.folder = relFolder;
    shot.ly.frames = frames;
    shot.ly.totalFrames = frames.length;
    if (frames.length > 0) synced++;
    else emptyDirs.push(shot.id);
  }
  commitState({ ...db, config: { ...db.config, lyRoot }, shots });
  const msg = emptyDirs.length
    ? `已匹配更新 ${synced} 个已有镜头（有帧）；${emptyDirs.length} 个空目录待出帧`
    : `已匹配更新 ${synced} 个已有镜头序列帧（不新建镜头）`;
  res.json({ ok: true, synced, emptyDirs, message: msg });
});

// 上传图片/视频到共享盘
function archivePath(root, relative) {
  if (!root) throw new Error('未配置共享盘目录');
  const base = path.resolve(root);
  const target = path.resolve(base, relative);
  if (!insideDirectory(base, target)) throw new Error('归档路径超出共享盘目录');
  // 路径可以尚未创建，但已存在的子路径不能通过链接离开根目录。
  if (fs.existsSync(base)) {
    const realBase = fs.realpathSync(base);
    for (let current = target; current !== base; current = path.dirname(current)) {
      if (fs.existsSync(current) && !insideDirectory(realBase, fs.realpathSync(current))) {
        throw new Error('归档路径超出共享盘目录');
      }
    }
  }
  return target;
}

function removeTemp(file) {
  try { fs.rmSync(file, { force: true }); } catch (err) { console.warn('Temporary file cleanup failed:', err.message); }
}

// 保留以前的文件，整批写入成功后再删除回滚副本。
function replaceFiles(replacements, stamp) {
  const changed = [];
  let committed = false;
  try {
    for (const { partPath, fullPath } of replacements) {
      let backup = null;
      if (fs.existsSync(fullPath)) {
        backup = fullPath + '.bak_' + stamp;
        fs.copyFileSync(fullPath, backup, fs.constants.COPYFILE_EXCL);
      }
      changed.push({ fullPath, backup });
      fs.renameSync(partPath, fullPath);
    }
    committed = true;
  } finally {
    for (const { fullPath, backup } of changed.reverse()) {
      if (committed) {
        if (backup) removeTemp(backup);
      } else {
        try {
          if (backup) fs.renameSync(backup, fullPath);
          else removeTemp(fullPath);
        } catch (err) { console.error('Archive rollback failed:', err.message); }
      }
    }
  }
}

// Build the entire submission from the stored task and the files just archived.
function submitMemberMedia(shot, stage, track, user, version, files, archivedFiles, baseline, note) {
  const updated = structuredClone(shot);
  const cell = reviewCell(updated, stage, track);
  const comment = (typeof note === 'string' && note.trim()) || `已归档 ${files.map(file => file.name).join(', ')}`;
  cell.version = version;
  cell.files = files;
  cell.versions ??= [];
  if (baseline) cell.versions.push(baseline);
  cell.versions.push({ version, label: `V${version}`, time: nowTimeBJ(), user: user.name, files: archivedFiles });
  if (track === 'image') cell.escalatedFromVideo = false;
  cell.latestComment = comment;
  cell.latestImages = [];
  const status = cell.status === 'upscale_1080' ? 'pending_1080' : 'pending';
  appendReviewStatus(cell, user, status, `提交 V${version}`, comment).version = version;
  commitState({ ...db, shots: db.shots.map(item => item === shot ? updated : item) }, user);
}

app.post('/api/upload', requireUser, uploadDisk.array('files', 50), (req, res) => {
  const uploaded = req.files || [];
  const partFiles = [];
  const replacements = [];
  const stamp = randomUUID();
  let targetDir = '';
  function stageFile(fullPath, write) {
    const partPath = fullPath + '.part_' + stamp;
    partFiles.push(partPath);
    write(partPath);
    replacements.push({ partPath, fullPath });
  }

  try {
    const { shotId, stageKey, trackKey, episode, nextVersion } = req.body || {};
    const defEp = db.config.episode || 'EP401';
    const ep = String(episode || defEp).trim();
    const shot = db.shots.find(s => s.id === shotId && (s.episode || defEp) === ep);
    if (!shot) return res.status(404).json({ ok: false, error: 'Shot not found' });
    const user = sessionUser(sessionToken(req));
    if (!user) return res.status(401).json({ ok: false, error: '请重新登录' });
    if (!canSubmitMedia(user, shot, stageKey, trackKey)) {
      return res.status(403).json({ ok: false, error: '无权提交该制作任务' });
    }
    const member = !isLeaderOrAdmin(user);
    if (member && Object.keys(req.body).some(key => !['shotId', 'stageKey', 'trackKey', 'episode', 'nextVersion', 'note'].includes(key))) {
      return res.status(403).json({ ok: false, error: '上传不能修改其他字段' });
    }
    const image = trackKey === 'image';
    const validTrack = ['image', 'video', 'vfx'].includes(trackKey);
    const validStage = trackKey === 'vfx'
      ? stageKey === 'draft' && getActiveVfxStage(shot) === 'draft'
      : stages.includes(stageKey);
    if (!validTrack || !validStage || (trackKey !== 'vfx' && !hasReviewStageStarted(shot, stageKey)) || !safeSegment(ep) || !safeSegment(shot.id)
        || (image && !safeSegment(imageArchiveMaker(shot))) || !uploaded.length || (!image && uploaded.length > 1)) {
      return res.status(400).json({ ok: false, error: '镜头、阶段或上传文件数量无效' });
    }
    if (trackKey === 'video' && getActiveVfxStage(shot) !== 'done') {
      return res.status(400).json({ ok: false, error: '请先完成特效审核，再提交混制' });
    }
    const extPattern = image ? IMAGE_EXT : VIDEO_EXT;
    if (uploaded.some(file => path.extname(file.originalname) && !extPattern.test(file.originalname))) {
      return res.status(400).json({ ok: false, error: '不支持的媒体文件类型' });
    }
    const root = cleanWinPath(image ? db.config.imageRoot : db.config.videoRoot);
    targetDir = archivePath(root, path.relative(path.resolve(root), path.resolve(buildArchiveDir(shot, stageKey, trackKey, ep))));
    const histRoot = cleanWinPath(db.config.historyRoot || '');
    const verNum = Number(nextVersion ?? 1);
    if (!Number.isSafeInteger(verNum) || verNum < 1) {
      return res.status(400).json({ ok: false, error: '上传版本号无效' });
    }
    if (member && verNum !== (reviewCell(shot, stageKey, trackKey).version || 0) + 1) {
      return res.status(409).json({ ok: false, error: '上传版本已变更，请刷新后重试' });
    }
    let baselineRecord = null;
    let historyFiles = [];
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
        const baseDir = archivePath(histRoot, path.join(ep, shot.id, `${stageKey}_${trackKey}`, 'V0_baseline'));
        fs.mkdirSync(baseDir, { recursive: true });
        const baseFiles = existing.map((fname, i) => {
          const dst = path.join(baseDir, fname);
          const src = archivePath(targetDir, fname);
          stageFile(archivePath(baseDir, fname), tmp => fs.copyFileSync(src, tmp));
          return { uid: `img_${i + 1}`, name: fname, path: dst, diskPath: dst, url: `/api/media?p=${encodeURIComponent(dst)}`, strokes: [] };
        });
        stageFile(archivePath(baseDir, 'manifest.json'), tmp => fs.writeFileSync(tmp, JSON.stringify({ version: 0, label: 'V0 导入基线', files: baseFiles.map(x => x.name) }, null, 2)));
        baselineRecord = { version: 0, label: 'V0 导入基线', time: nowTimeBJ(), user: '系统基线', files: baseFiles };
      }
    }

    const savedFiles = uploaded.map((file, idx) => {
      const ext = (path.extname(file.originalname) || (image ? '.png' : '.mp4')).toLowerCase();
      const name = image ? `${shot.id}_${idx + 1}${ext}` : `${shot.id}${ext}`;
      const fullPath = archivePath(targetDir, name);
      stageFile(fullPath, tmp => fs.copyFileSync(file.path, tmp));
      return { uid: `img_${idx + 1}`, name, path: fullPath, diskPath: fullPath, url: `/api/media?p=${encodeURIComponent(fullPath)}`, strokes: [] };
    });

    if (histRoot) {
      const verDir = archivePath(histRoot, path.join(ep, shot.id, `${stageKey}_${trackKey}`, `V${verNum}`));
      fs.mkdirSync(verDir, { recursive: true });
      historyFiles = savedFiles.map((item, idx) => {
        const hPath = archivePath(verDir, item.name);
        stageFile(hPath, tmp => fs.copyFileSync(uploaded[idx].path, tmp));
        return { ...item, path: hPath, diskPath: hPath, url: `/api/media?p=${encodeURIComponent(hPath)}` };
      });
      stageFile(archivePath(verDir, 'manifest.json'), tmp => fs.writeFileSync(tmp, JSON.stringify({
        version: verNum, label: `V${verNum}`, time: nowTimeBJ(), files: historyFiles.map(x => x.name)
      }, null, 2)));
    }

    replaceFiles(replacements, stamp);
    const now = Date.now();
    for (const [key, upload] of recentReviewUploads) {
      if (upload.expiresAt <= now) recentReviewUploads.delete(key);
    }
    recentReviewUploads.set(reviewUploadKey(shot, stageKey, trackKey, user), {
      version: verNum, files: savedFiles, media: { savedFiles, historyFiles, baselineRecord }, expiresAt: now + 30 * 60 * 1000
    });
    const archivedFiles = historyFiles.length ? historyFiles : savedFiles;
    if (member) {
      submitMemberMedia(shot, stageKey, trackKey, user, verNum, savedFiles, archivedFiles, baselineRecord, req.body.note);
    }
    const result = { ok: true, submitted: member, rev: db._rev, files: savedFiles, historyFiles: archivedFiles, baselineRecord };
    res.json(managesFolders(user) ? { ...result, targetDir } : mapMedia(result, mediaRef));
  } catch (err) {
    res.status(500).json({ ok: false, error: !managesFolders(req.reelUser) ? '写入共享盘失败' : `写入共享盘失败 (${targetDir}): ${err.message}` });
  } finally {
    partFiles.forEach(removeTemp);
    uploaded.forEach(file => removeTemp(file.path));
  }
});

function commentImageName(url) {
  const name = typeof url === 'string' ? url.match(COMMENT_IMAGE_URL)?.[1] : undefined;
  return name && IMAGE_EXT.test(name) ? name : undefined;
}

function commentImageRoots() {
  return [...new Set([
    db.config.commentImageRoot, COMMENT_IMG_DIR, ...(db.config.commentImagePreviousRoots || [])
  ].filter(Boolean).map(root => path.resolve(root)))];
}

function* commentImageLists(shot) {
  for (const entry of shot.precheck?.history || []) {
    if (Array.isArray(entry.images)) yield [entry, 'images'];
  }
  for (const [stage, track] of reviewCells) {
    const cell = reviewCell(shot, stage, track);
    if (Array.isArray(cell?.latestImages)) yield [cell, 'latestImages'];
    for (const entry of cell?.history || []) {
      if (Array.isArray(entry?.images)) yield [entry, 'images'];
    }
  }
}

function cleanupArchivedCommentImages() {
  const cutoff = Date.now() - COMMENT_IMAGE_RETENTION_MS;
  const expired = new Set(db.archivedEpisodes
    .filter(({ archivedAt }) => Date.parse(archivedAt) <= cutoff)
    .map(({ episode }) => episode));
  if (!expired.size) return;

  const eligible = new Set();
  const protectedNames = new Set();
  const defaultEpisode = db.config.episode || 'EP401';
  for (const shot of db.shots) {
    const names = expired.has(shot.episode || defaultEpisode) ? eligible : protectedNames;
    for (const [owner, field] of commentImageLists(shot)) {
      for (const url of owner[field]) {
        const name = commentImageName(url);
        if (name) names.add(name);
      }
    }
  }

  const candidates = [...eligible].filter(name => !protectedNames.has(name));
  if (!candidates.length) return;
  const roots = commentImageRoots();
  const availableRoots = roots.filter(root => {
    try { return fs.statSync(root).isDirectory(); }
    catch (error) {
      console.warn('返修图片目录不可用，将重试：', root, error.code || error.message);
      return false;
    }
  });
  const cleaned = new Set();
  for (const name of candidates) {
    // Keep the attachment reference for a retry if a historical drive is unavailable.
    let complete = availableRoots.length === roots.length;
    for (const root of availableRoots) {
      try {
        const file = path.join(root, name);
        if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(file);
      } catch (error) {
        complete = false;
        console.warn('返修图片清理失败，将重试：', root, name, error.code || error.message);
      }
    }
    if (complete) cleaned.add('/comment-images/' + name);
  }
  if (!cleaned.size) return;

  const shots = db.shots.map(shot => {
    if (!expired.has(shot.episode || defaultEpisode)) return shot;
    const hasCleaned = [...commentImageLists(shot)].some(([owner, field]) => owner[field].some(url => cleaned.has(url)));
    if (!hasCleaned) return shot;
    const next = structuredClone(shot);
    for (const [owner, field] of commentImageLists(next)) {
      owner[field] = owner[field].filter(url => !cleaned.has(url));
    }
    return next;
  });
  commitState({ ...db, shots });
}

function startCommentImageCleanup() {
  const run = () => {
    try { cleanupArchivedCommentImages(); }
    catch (error) { console.warn('返修图片清理未完成，将重试：', error.message); }
  };
  run();
  const timer = setInterval(run, COMMENT_IMAGE_CLEANUP_INTERVAL_MS);
  timer.unref();
  server.once('close', () => clearInterval(timer));
}

// 上传审核评论参考图
const uploadComment = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1, fields: 4 } });
app.post('/api/comment-image', requireUser,
  (req, res, next) => req.query.precheck !== undefined
    ? requirePrecheck(req, res, next) : requireLeader(req, res, next),
  uploadComment.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: '请选择参考图' });
  const ext = path.extname(req.file.originalname).toLowerCase() || '.png';
  if (!IMAGE_EXT.test(ext)) return res.status(400).json({ ok: false, error: '不支持的参考图类型' });
  const name = `cmt_${randomUUID()}${ext}`;
  const root = db.config.commentImageRoot || COMMENT_IMG_DIR;
  try {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, name), req.file.buffer, { flag: 'wx' });
  } catch (error) {
    return res.status(500).json({ ok: false, error: '主机无法保存返修图片：' + (error.code || error.message) });
  }
  res.json({ ok: true, url: `/comment-images/${name}` });
});

// 读取配置目录中的共享盘媒体
app.get('/api/media', (req, res) => {
  const file = mediaPaths.get(req.query.p) || req.query.p;
  if (typeof file !== 'string' || !(IMAGE_EXT.test(file) || VIDEO_EXT.test(file))) return res.status(404).end();
  let realFile;
  try {
    realFile = fs.realpathSync(file);
    if (!fs.statSync(realFile).isFile() || !(IMAGE_EXT.test(realFile) || VIDEO_EXT.test(realFile))) return res.status(404).end();
  } catch { return res.status(404).end(); }
  const roots = ['imageRoot', 'videoRoot', 'lyRoot', 'historyRoot'].map(key => cleanWinPath(db.config[key]));
  if (!roots.some(root => {
    try { return root && insideDirectory(fs.realpathSync(root), realFile); } catch { return false; }
  })) return res.status(404).end();
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.query.download === '1') res.attachment(path.basename(file));
  res.sendFile(realFile);
});

// 手机号 + 密码登录校验
app.post('/api/login', (req, res) => {
  const { phone, password } = req.body || {};
  const user = (db.users || []).find(u => u.phone === String(phone || '').trim() && u.password === String(password || ''));
  if (!user) return res.status(401).json({ ok: false, error: '手机号或密码错误' });
  if (user.status === 'pending') return res.status(403).json({ ok: false, error: '账号正在等待管理员审批，请稍后再试' });
  const token = randomUUID();
  const now = Date.now();
  for (const [key, session] of sessions) if (session.expires <= now) sessions.delete(key);
  sessions.delete(sessionToken(req));
  sessions.set(token, { userId: user.id, password: user.password, expires: now + sessionLifetime });
  setSessionCookie(req, res, token);
  res.json({ ok: true, user: { id: user.id, name: user.name, phone: user.phone, perms: user.perms } });
});

app.get('/api/session', requireUser, (req, res) => {
  const { id, name } = req.reelUser;
  res.json({ user: { id, name } });
});

app.post('/api/logout', (req, res) => {
  sessions.delete(sessionToken(req));
  res.clearCookie('reelsync_session', { path: '/' }).json({ ok: true });
});

// 新成员注册（提交后推送给管理员审批）
app.post('/api/register', (req, res) => {
  const name = String(req.body?.name || '').trim();
  const phone = String(req.body?.phone || '').trim();
  const password = String(req.body?.password || '').trim();
  if (!name || !phone || !password) return res.status(400).json({ ok: false, error: '请填写完整的姓名、手机号和密码' });
  if ((db.users || []).some(u => u.phone === phone)) return res.status(400).json({ ok: false, error: '该手机号已注册' });
  const newUser = {
    id: 'u_' + randomUUID(),
    name, phone, password,
    status: 'pending',
    perms: { all: false, imgMake: true, imgReview: false, vidMake: true, vidReview: false, manage: false }
  };
  commitState({ ...db, users: [...db.users, newUser] });
  broadcast('notify', { title: '新成员注册申请', body: `${name}（${phone}）申请加入，请到「目录与权限」审批并分配权限` });
  res.json({ ok: true, message: '注册申请已提交，已实时推送给管理员审批！' });
});

const { checkUpdate } = require('./updates');

app.get('/api/check-update', async (req, res) => {
  let config;
  try {
    if (process.env.REELSYNC_CONFIG_PATH) config = JSON.parse(fs.readFileSync(process.env.REELSYNC_CONFIG_PATH, 'utf8'));
  } catch {}
  const pkg = require('../package.json');
  res.json(await checkUpdate(config, req.query.currentVersion, pkg.version));
});

const dgram = require('dgram');

app.get('/api/info', (_req, res) => {
  res.json({ lanUrl: `http://${getLanIp()}:${actualPort}`, port: actualPort });
});

app.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof multer.MulterError || (err.status >= 400 && err.status < 500)) {
    return res.status(err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 400))
      .json({ ok: false, error: err.message });
  }
  console.error(err);
  res.status(500).json({ ok: false, error: '主机处理请求失败' });
});

function getLanIp() {
  return lanInterfaces().lan?.address || '127.0.0.1';
}

function startDiscovery() {
  const { lan } = lanInterfaces();
  if (!lan) return;
  const lanIp = lan.address;
  const targets = [broadcastAddress(lan), '255.255.255.255'].filter(Boolean);
  const msg = Buffer.from(JSON.stringify({ app: 'ReelSync', url: `http://${lanIp}:${actualPort}` }));
  const udp = dgram.createSocket('udp4');
  let timer;
  const close = () => {
    clearInterval(timer);
    server.off('close', close);
    try { udp.close(); } catch {}
  };
  const disable = err => {
    console.warn('UDP broadcast unavailable:', err.message);
    close();
  };
  udp.on('error', disable);
  server.once('close', close);
  const send = () => {
    for (const target of targets) udp.send(msg, 41234, target, () => {});
  };
  // Never retry with a wildcard source if the adapter disappears.
  try {
    udp.bind(0, lanIp, () => {
      try { udp.setBroadcast(true); } catch (err) { disable(err); return; }
      timer = setInterval(send, 1000);
      timer.unref();
      send();
    });
  } catch (err) { disable(err); }
}

function listen(port) {
  return new Promise((resolve, reject) => {
    const onError = err => { server.off('listening', onListen); reject(err); };
    const onListen = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListen);
    try { server.listen(port, '0.0.0.0'); } catch (err) { server.off('error', onError); onError(err); }
  });
}

async function startServer() {
  const candidates = new Set(preferredPort === 0 ? [0] : [preferredPort, 13456, 23456, 34560, 0]);
  for (const port of candidates) {
    try {
      await listen(port);
    } catch (err) {
      if (!['EACCES', 'EADDRINUSE'].includes(err.code) || port === 0) throw err;
      console.warn(`ReelSync: port ${port} unavailable (${err.code}), trying the next port`);
      continue;
    }
    actualPort = server.address().port;
    console.log(`ReelSync: listening on port ${actualPort} (preferred: ${preferredPort}) · http://127.0.0.1:${actualPort} · http://${getLanIp()}:${actualPort}`);
    startCommentImageCleanup();
    startDiscovery();
    return actualPort;
  }
}

function findUser(phone) {
  return db.users.find(user => user.phone === phone);
}

function addHostAdmin(admin) {
  if (findUser(admin.phone)) return;
  commitState({
    ...db,
    users: [...db.users, { ...admin, id: 'u_' + randomUUID(), status: 'approved', perms: { manage: true } }]
  });
}

module.exports = { startServer, findUser, addHostAdmin };

if (require.main === module) {
  startServer().catch(err => { console.error('ReelSync failed to start:', err.message); process.exitCode = 1; });
}
