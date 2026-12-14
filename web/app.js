// ReelSync (镜联) Client App — 100% 本地零外网依赖 + WebSocket 局域网实时联动
const IS_TODO_ONLY = new URLSearchParams(location.search).get('mode') === 'todo';
const IS_OFFLINE = location.protocol === 'file:' || new URLSearchParams(location.search).get('offline') === '1';

const { canSubmitMedia, getAssignee, assigneeLabel, trackLabels, statuses, statusCode, getStatusMeta, normalizeShotStatuses, historyStatusText, reviewRecordComment, isReviewOpinion, historyActionLabel, defaultReworkComment, videoReviewStatuses, canEditReview, newReviewId, hasReviewStageStarted, getActiveVfxStage, reviewStages: STAGES, isReviewStageApproved: isStageDone } = ReelStatus;

let db = null;
let currentRole = '';
let currentUserId = '';
let activePage = 'main';
let episodeStage = '';
const expandedEpisodes = new Set();
let reviewEdit = null;
let reviewRequest = false;
let rightDrag = null;
let batchContextPending = false;
const filePickerIcon = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4m-4 4 4-4 4 4M4 16v4h16v-4"/></svg>';
const attachmentIcon = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m8 13 6-6a3 3 0 0 1 4 4l-8 8a5 5 0 0 1-7-7l9-9"/></svg>';
let activeEpisode = localStorage.getItem('reelsync_episode') || '';
let drawerMode = null, compareMode = false, selectedTask = null, activeFileIndex = 0;
let viewingVersion = null, verCompareMode = false, vidSyncOffset = 0, cmpLeftIdx = 0, cmpRightIdx = 0;
let stagedFiles = [], commentImages = [];
let drawerReworkTask = null;
let submitting = false;
let lyFrame = 1, lyPlaying = false, lyTimer = null;
let selCol = null, selShots = new Set(), isDraggingSel = false, dragAnchorIdx = -1, internalClip = [];
let ctxTargetShots = [];

// ==================== 1. 北京时间（UTC+8） ====================
function getBJ() { const n = new Date(); return new Date(n.getTime() + n.getTimezoneOffset() * 60000 + 8 * 3600000); }
function fmtBJ(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function nowTimeBJ() { const d = getBJ(); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }
function updateClock() {
  const d = getBJ();
  const el = document.getElementById('bjClock');
  if (el) el.textContent = `北京时间 ${fmtBJ(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}
setInterval(updateClock, 1000);

function getDueMeta(due) {
  if (!due) return { text: '未设日期', color: 'var(--muted)' };
  const diff = Math.round((new Date(due + 'T00:00:00Z') - new Date(fmtBJ(getBJ()) + 'T00:00:00Z')) / 86400000);
  if (diff < 0) return { text: `🔴 已逾期 ${Math.abs(diff)} 天`, color: '#f87171' };
  if (diff === 0) return { text: `🟠 今日截止（到期提醒）`, color: '#fbbf24' };
  if (diff <= (db?.config?.remindDays || 1)) return { text: `🟠 剩 ${diff} 天（即将到期）`, color: '#fbbf24' };
  return { text: `🟢 剩 ${diff} 天`, color: '#34d399' };
}

// ==================== 2. 网络与 WebSocket 实时同步 ====================
let writeQueue = null;
let deferredState = null;
let ws = null;
let reconnectTimer = null;
let lanUrl = '';

function scheduleReconnect() {
  reconnectTimer = setTimeout(() => {
    if (!IS_TODO_ONLY) {
      // Keep retrying this origin while the Electron main process checks for a moved host.
      window.reelDesktop?.rediscoverHost?.().catch(() => {});
    }
    if (IS_OFFLINE) scheduleReconnect();
    else connectWS();
  }, 2000);
}

const sessionEndpoints = new Set([
  '/api/precheck', '/api/paths/scan-episodes', '/api/ly/sync', '/api/session', '/api/state', '/api/episodes/archive', '/api/upload', '/api/comment-image', '/api/reviews/vfx-approve', '/api/reviews/vfx-status', '/api/reviews/video-status', '/api/reviews/image-status', '/api/reviews/comment', '/api/reviews/advance-stage'
]);
let sessionGeneration = 0;
let automaticLogin = null;
let logoutRequest = null;

async function rememberedLogin() {
  const desktop = await window.reelDesktop?.getRememberedLogin?.().catch(() => null);
  if (desktop?.phone && desktop.password) return desktop;
  try {
    const saved = JSON.parse(localStorage.getItem('reelsync_auth') || 'null');
    return saved?.phone && saved.password ? saved : null;
  } catch {
    return null;
  }
}

function useSession(user) {
  currentRole = user.name;
  currentUserId = user.id;
  // The WebSocket handshake must use the current session cookie.
  if (ws) {
    const previous = ws;
    ws = null;
    previous.close();
    connectWS();
  }
}

async function requestLogin(phone, password) {
  const response = await fetchJSON('/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, password }), signal: AbortSignal.timeout(10000)
  });
  if (!response.ok || !response.user) throw new Error(response.error || '登录失败');
  return response.user;
}

function recoverSession(generation, userId) {
  if (logoutRequest) return false;
  if (generation !== sessionGeneration) return Boolean(currentUserId && (!userId || userId === currentUserId));
  if (!automaticLogin) {
    automaticLogin = (async () => {
      const saved = await rememberedLogin();
      const activeUser = getCurrentUser();
      if (!saved || generation !== sessionGeneration || (activeUser && saved.phone !== activeUser.phone)) return false;
      const user = await requestLogin(saved.phone, saved.password);
      if (generation !== sessionGeneration || (userId && user.id !== userId)) return false;
      useSession(user);
      sessionGeneration++;
      return true;
    })().catch(() => false).finally(() => { automaticLogin = null; });
  }
  return automaticLogin;
}

async function fetchJSON(url, options) {
  const protectedRequest = sessionEndpoints.has(url.split('?')[0]) && (url !== '/api/state' || options?.method === 'POST');
  let generation = sessionGeneration;
  let userId = currentUserId;
  let response = await fetch(url, options);
  if (protectedRequest && response.status === 401 && !options?.signal?.aborted) {
    if (await recoverSession(generation, userId) && !logoutRequest && currentUserId
      && (!userId || currentUserId === userId) && !options?.signal?.aborted) {
      generation = sessionGeneration;
      userId = currentUserId;
      response = await fetch(url, options);
    }
    if (response.status === 401 && generation === sessionGeneration && !options?.signal?.aborted
      && !logoutRequest && currentUserId === userId) {
      currentRole = '';
      currentUserId = '';
      sessionGeneration++;
      if (url !== '/api/session' || userId) {
        const error = document.getElementById('loginError');
        error.textContent = '登录已失效，请重新登录';
        error.style.color = '#f87171';
        error.classList.remove('hidden');
      }
      renderAll();
    }
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || `请求失败 (HTTP ${response.status})`);
  return data;
}

function acceptState(state) {
  if (!state || !Array.isArray(state.users) || !Array.isArray(state.shots)) return;
  if (writeQueue) {
    if (!deferredState || (state._rev || 0) >= (deferredState._rev || 0)) deferredState = state;
    return;
  }
  if ((state._rev || 0) < (db?._rev || 0)) return;
  normalizeShotStatuses(state.shots);
  db = state;
  const shots = new Map(db.shots.map(shot => [shot.uid, shot]));
  if (notifyToast) {
    notifyToast.tasks = notifyToast.tasks.filter(task => {
      const shot = shots.get(task.shotUid);
      return !task.shotUid || (shot && getAssignee(shot, task.track) === task.maker);
    });
    if (notifyToast.tasks.length) renderNotifyToast();
    else clearNotifyToast();
  }
  document.getElementById('colFilterPopover')?.classList.add('hidden');
  renderAll();
}

function pushState(notify = null, applyChange = null, recoverPrimary = false) {
  if (!db || (!isAdmin() && !(recoverPrimary && canRecoverPrimary()))) return Promise.resolve(false);
  applyChange?.();
  writeQueue ??= { rev: db._rev || 0, tail: Promise.resolve(), count: 0, failed: false };
  const queue = writeQueue;
  const nextState = structuredClone(db);
  queue.count++;
  queue.tail = queue.tail.then(async () => {
    try {
      if (queue.failed) return false;
      const result = await fetchJSON('/api/state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ nextState, notify, baseRev: queue.rev })
      });
      if (!result.ok) throw new Error(result.error || '保存失败');
      // 旧主机未在 HTTP 响应返回版本号时，每次成功写入也会递增一次。
      queue.rev = result.rev ?? queue.rev + 1;
      return true;
    } catch (err) {
      queue.failed = true;
      showToast('保存失败', err.message);
      return false;
    } finally {
      if (--queue.count === 0) {
        if (queue.failed || !deferredState || (deferredState._rev || 0) < queue.rev) {
          try {
            const latest = await fetchJSON('/api/state', { signal: AbortSignal.timeout(5000) });
            if (!deferredState || (latest._rev || 0) >= (deferredState._rev || 0)) deferredState = latest;
          } catch (err) {
            if (queue.failed) showToast('状态刷新失败', '重新连接主机后可恢复最新状态');
          }
        }
        if (queue.count === 0) {
          writeQueue = null;
          if (deferredState) acceptState(deferredState);
          else if (!queue.failed) { db._rev = queue.rev; renderAll(); }
          deferredState = null;
        }
      }
    }
  });
  return queue.tail;
}

function connectWS() {
  if (ws) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(`${proto}://${location.host}`);
  ws = socket;
  socket.onopen = () => {
    const el = document.getElementById('wsStatus');
    if (el) { el.textContent = '● 已联机'; el.className = 'badge b-green'; }
  };
  socket.onmessage = (ev) => {
    if (ws !== socket) return;
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg?.type === 'state:sync') acceptState(msg.payload);
    else if (msg?.type === 'notify' && msg.payload) {
      const task = msg.payload;
      const shot = task.shotUid && (deferredState || db)?.shots.find(item => item.uid === task.shotUid);
      if (task.shotUid && (!shot || getAssignee(shot, task.track) !== task.maker)) return;
      showNotifyToast(task);
      if (!IS_TODO_ONLY && shot && currentUserId && task.recipientId === currentUserId && getCurrentUser()) {
        window.reelDesktop?.notifyShot?.({ ...task, shotId: shot.id });
      }
    }
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    const el = document.getElementById('wsStatus');
    if (el) { el.textContent = '○ 重连中...'; el.className = 'badge b-red'; }
    scheduleReconnect();
  };
}

window.addEventListener('pagehide', () => {
  clearTimeout(reconnectTimer);
  const socket = ws;
  ws = null;
  socket?.close();
});
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  if (IS_OFFLINE) scheduleReconnect();
  else connectWS();
});

let notifyToast = null;

function clearNotifyToast() {
  if (!notifyToast) return;
  clearTimeout(notifyToast.timer);
  notifyToast.el.remove();
  notifyToast = null;
}

function showNotifyToast(task) {
  if (!notifyToast) notifyToast = { el: createToast(), tasks: [] };
  notifyToast.tasks.push(task);
  renderNotifyToast();
  clearTimeout(notifyToast.timer);
  notifyToast.timer = setTimeout(clearNotifyToast, 4200);
}

function renderNotifyToast() {
  const { el, tasks } = notifyToast;
  const single = tasks.length === 1;
  const title = single ? tasks[0].title : `收到 ${tasks.length} 条新消息`;
  const body = single ? tasks[0].body : tasks.slice(0, 2)
    .map(task => String(task.body || task.title || '').slice(0, 50)).join(' · ');
  setToastContent(el, title, body, tasks.some(task => task.kind === 'image-revision'));
}

function showToast(title, body) {
  const el = createToast();
  setToastContent(el, title, body);
  setTimeout(() => el.remove(), 4200);
}

function createToast() {
  const c = document.getElementById('toastContainer');
  const el = document.createElement('div');
  const heading = document.createElement('strong');
  const message = document.createElement('div');
  message.style.cssText = 'color:var(--muted);margin-top:3px;';
  el.append(heading, message);
  c.appendChild(el);
  return el;
}

function setToastContent(el, title, body, imageRevision = false) {
  el.className = imageRevision ? 'toast image-revision-toast' : 'toast';
  el.firstElementChild.textContent = `${imageRevision ? '⚠' : '🔔'} ${title}`;
  el.lastElementChild.textContent = body;
}

// ==================== 3. 权限与状态辅助 ====================
function getUsers() {
  return (db && Array.isArray(db.users)) ? db.users : [];
}
function getCurrentUser() {
  return getUsers().find(u => u.id === currentUserId && u.status !== 'pending') || null;
}
function hasPerm(permKey) {
  const u = getCurrentUser();
  if (!u || !u.perms) return false;
  return Boolean(u.perms.all || u.perms[permKey]);
}
function isAdmin() {
  return ReelStatus.isLeaderOrAdmin(getCurrentUser());
}
function getImgMakers() {
  return getUsers().filter(u => u.status !== 'pending' && u.perms && (u.perms.all || u.perms.imgMake)).map(u => u.name);
}
function getVidMakers() {
  return getUsers().filter(u => u.status !== 'pending' && u.perms && (u.perms.all || u.perms.vidMake)).map(u => u.name);
}
function getImgReviewers() {
  return getUsers().filter(u => u.status !== 'pending' && u.perms && (u.perms.all || u.perms.imgReview)).map(u => u.name);
}
function getVidReviewers() {
  return getUsers().filter(u => u.status !== 'pending' && u.perms && (u.perms.all || u.perms.vidReview)).map(u => u.name);
}
function canReviewTrack(tk) { return tk === 'image' ? hasPerm('imgReview') : hasPerm('vidReview'); }
function latestReviewComment(cell) {
  let text = cell.latestComment || '';
  if (cell.status === 'approved' && cell.directApproval) {
    text = text.split('\n').filter(line => line !== '氛围帧有返修').join('\n');
  }
  const entry = cell.history?.at(-1);
  if (cell.status === 'rework' && entry?.toStatus === 'rework' && entry.comment
    && entry.comment !== historyStatusText(entry)) return entry.comment;
  // Older submissions stored a maker-name prefix in the preview as well as the actual comment.
  if (entry?.action?.startsWith('提交 V') && entry.comment && text.endsWith(`：${entry.comment}`)) return entry.comment;
  return text;
}
function getReviewLineage(shot, stage, track) {
  if (track === 'vfx') return [{ stage, cell: getCell(shot, stage, track) }];
  const index = STAGES.findIndex(item => item.key === stage);
  const lineage = STAGES.slice(0, index + 1)
    .filter(({ key }) => hasReviewStageStarted(shot, key))
    .map(({ key }) => ({ stage: key, cell: getCell(shot, key, track) }));
  const reset = lineage.findLastIndex(({ cell }) => cell.hideEarlierReviews);
  return reset < 0 ? lineage : lineage.slice(reset);
}
function getReviewPreview(shot, stage, track) {
  const lineage = getReviewLineage(shot, stage, track);
  return lineage.findLast(({ cell }) => latestReviewComment(cell) || cell.latestImages?.length
    || cell.history?.some(entry => entry.clearedReview))?.cell
    || getCell(shot, stage, track);
}
function isHandedOff(shot, stage) {
  const next = STAGES[STAGES.findIndex(item => item.key === stage) + 1];
  return Boolean(next && hasReviewStageStarted(shot, next.key));
}
function getReviewer(tk) { return tk === 'image' ? '图片组长' : '视频组长'; }
function getActiveStageKey(shot) {
  return STAGES.findLast(({ key }) => hasReviewStageStarted(shot, key))?.key || 'draft';
}
function getNextStage(shot, key) {
  const next = STAGES[STAGES.findIndex(stage => stage.key === key) + 1];
  if (next && getActiveVfxStage(shot) === 'done' && isStageDone(shot, key)
    && !hasReviewStageStarted(shot, next.key)) return next;
}
function canAdvanceStage() {
  return isAdmin() || canReviewTrack('image') || canReviewTrack('video');
}
window.advanceShotStage = async (id, key) => {
  const episode = getActiveEpisode();
  const shot = findShot(id, episode);
  if (!shot || !canAdvanceStage() || getActiveStageKey(shot) !== key) return;
  const next = getNextStage(shot, key);
  if (!next) return;
  const result = await writeReview('/api/reviews/advance-stage', { episode, from: key, uid: shot.uid, onlyApproved: true });
  if (!result?.changed) return;
  showToast(`已推进至${next.label}`, id);
  if (getActiveEpisode() === episode && episodeStage === key) switchEpisode(episode);
};
function makerCredit(maker, vfxMaker) {
  return `<strong class="current-maker">${escapeHtml(assigneeLabel(maker))}</strong>
    <small class="vfx-credit">特效：${escapeHtml(assigneeLabel(vfxMaker))}</small>`;
}

function displayedVfxStage(shot, stage) {
  return stage === getActiveStageKey(shot) && stage !== 'done' ? getActiveVfxStage(shot) : 'done';
}

function canAssignMaker(shot, field) {
  if (field === 'vfxAssignee') return shot.hasVfx;
  return field !== 'vidAssignee' || getActiveVfxStage(shot) === 'done';
}
function getCell(shot, sk, tk) { return tk === 'vfx' ? shot.vfx[sk] : shot.stages[sk][tk]; }

function recordStatusChange(cell, nextStatus, { user = currentRole, action = '状态变更', comment, version, images = [], allowSame = false } = {}) {
  const fromStatus = statusCode(cell.status);
  if (fromStatus === nextStatus && !allowSame) return false;
  const transition = { fromStatus, toStatus: nextStatus };
  cell.status = nextStatus;
  cell.history ??= [];
  cell.history.push({
    id: newReviewId(), authorId: getCurrentUser()?.id, time: nowTimeBJ(), recordedAt: Date.now(), user, action, ...transition, ...(version == null ? {} : { version }),
    comment: comment ?? historyStatusText(transition), images
  });
  return true;
}

function recordReviewStatus(shot, stageKey, trackKey, status, details) {
  const cell = getCell(shot, stageKey, trackKey);
  if (!isAdmin() || (status === 'approved' && !canReviewTrack(trackKey))) return false;
  return recordStatusChange(cell, status, details);
}

async function uploadCommentImage(file, precheckUid) {
  const body = new FormData();
  body.append('file', file);
  const result = await fetchJSON('/api/comment-image' + (precheckUid ? '?precheck=' + encodeURIComponent(precheckUid) : ''), { method: 'POST', body, signal: AbortSignal.timeout(30000) });
  if (!result.ok || typeof result.url !== 'string') throw new Error('参考图上传失败');
  return result.url;
}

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

// ==================== 4. 缩略图悬停/点击放大 ====================
window.showHoverImg = (e, src) => {
  const box = document.getElementById('hoverImgPreview'), img = document.getElementById('hoverImgEl');
  img.src = src; box.classList.remove('hidden');
  box.style.left = `${Math.min(e.clientX + 16, window.innerWidth - 390)}px`;
  box.style.top = `${Math.max(12, Math.min(e.clientY - 40, window.innerHeight - 300))}px`;
};
window.hideHoverImg = () => document.getElementById('hoverImgPreview').classList.add('hidden');
window.openClickImg = (e, src) => {
  e.stopPropagation(); hideHoverImg();
  document.getElementById('clickImgEl').src = src;
  document.getElementById('clickImgModal').classList.remove('hidden');
};
function escapeHtml(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value ?? '').replace(/[&<>"']/g, char => entities[char]);
}

function inlineArg(value) {
  return escapeHtml(JSON.stringify(String(value ?? '')));
}

function renderThumbStrip(imgs) {
  if (!imgs || !imgs.length) return '';
  return `<div class="thumb-strip">${imgs.map(src => `<img src="${escapeHtml(src)}" class="thumb-img" onmouseenter="showHoverImg(event,${inlineArg(src)})" onmousemove="showHoverImg(event,${inlineArg(src)})" onmouseleave="hideHoverImg()" onclick="openClickImg(event,${inlineArg(src)})" />`).join('')}</div>`;
}

// ==================== 5. 渲染：角色、周期、筛选统计、主表格 ====================
function renderRoleOptions() {
  const name = document.getElementById('currentUserName');
  const icon = document.getElementById('currentPermissionIcon');
  const user = getCurrentUser();
  if (!IS_TODO_ONLY) window.reelDesktop?.setNotificationUser?.(user ? { id: user.id, name: user.name } : null);
  if (user) {
    currentRole = user.name;
    const admin = isAdmin();
    name.textContent = currentRole;
    icon.textContent = admin ? '👑' : '🔒';
    icon.title = admin ? '管理权限' : '受限权限';
    icon.setAttribute('aria-label', icon.title);
    document.getElementById('loginModal').classList.add('hidden');
    return;
  }
  currentRole = '';
  name.textContent = '未登录';
  icon.textContent = '';
  icon.removeAttribute('title');
  icon.removeAttribute('aria-label');
  if (!IS_TODO_ONLY) document.getElementById('loginModal').classList.remove('hidden');
}

function renderDeadlines() {
  const admin = isAdmin();
  [['Image', 'image'], ['Vfx', 'vfx'], ['Video', 'video']].forEach(([cap, k]) => {
    const inp = document.getElementById(`dueDate${cap}`), meta = document.getElementById(`dueMeta${cap}`);
    inp.value = db.deadlines[k] || ''; inp.disabled = !admin;
    const m = getDueMeta(db.deadlines[k]);
    meta.textContent = m.text; meta.style.color = m.color;
  });
}

function getActiveEpisode() {
  const eps = (db && Array.isArray(db.config?.episodes) && db.config.episodes.length) ? db.config.episodes : ['EP401'];
  if (!activeEpisode || !eps.includes(activeEpisode)) {
    activeEpisode = (db?.config?.episode && eps.includes(db.config.episode)) ? db.config.episode : eps[0];
  }
  return activeEpisode;
}
function getEpShots(ep = getActiveEpisode()) {
  const defEp = db?.config?.episode || 'EP401';
  return (db?.shots || []).filter(s => (s.episode || defEp) === ep);
}
function findShot(id, episode = getActiveEpisode()) {
  return getEpShots(episode).find(shot => shot.id === id);
}
function getSelectedShot() {
  return selectedTask && findShot(selectedTask.shotId, selectedTask.episode);
}
function renderEpisodeSidebar() {
  const eps = (db && Array.isArray(db.config?.episodes) && db.config.episodes.length) ? db.config.episodes : ['EP401'];
  const cur = getActiveEpisode();
  const admin = isAdmin();
  const cntEl = document.getElementById('epCountBadge');
  if (cntEl) cntEl.textContent = `${eps.length} 集`;
  const titleEl = document.getElementById('currentEpTitle');
  if (titleEl) titleEl.textContent = cur; const pfxPrev = document.getElementById('shotPrefixPreview'); if (pfxPrev) pfxPrev.textContent = '_' + cur + '_SC';
  const addWrap = document.getElementById('epAddWrap');
  if (addWrap) addWrap.classList.toggle('hidden', !admin);
  const listEl = document.getElementById('epSidebarList');
  if (!listEl) return;
  const q = (document.getElementById('epSearchInput')?.value || '').trim().toLowerCase();
  const filteredEps = q ? eps.filter(ep => ep.toLowerCase().includes(q)) : eps;
  listEl.innerHTML = filteredEps.length === 0 ? `<div style="font-size:11px;color:var(--muted);text-align:center;padding:8px;">无匹配集数</div>` : filteredEps.map(ep => {
    const cnt = getEpShots(ep).length;
    const expanded = expandedEpisodes.has(ep);
    const archive = db.archivedEpisodes?.find(item => item.episode === ep);
    return `<div>
      <div class="ep-item ${ep === cur ? 'active' : ''}">
        <button type="button" class="ep-toggle" aria-expanded="${expanded}" aria-label="${escapeHtml(ep)} 环节" onclick="toggleEpisodeStages(${inlineArg(ep)})">▸</button>
        <button type="button" class="ep-name mono" onclick="switchEpisode(${inlineArg(ep)})">${escapeHtml(ep)}</button>
        <span class="badge b-muted" style="padding:1px 5px;font-size:10px;">${cnt}</span>
        ${archive ? '<span class="badge b-muted">已归档</span>' : ''}
        ${admin && eps.length > 1 ? `<button type="button" class="ep-delete" onclick="deleteEpisode(${inlineArg(ep)})" title="删除该集">✕</button>` : ''}
      </div>
      ${expanded ? `<div class="ep-stages">${STAGES.map(({ key, label }) => {
        const selected = ep === cur && episodeStage === key;
        return `<button type="button" aria-pressed="${selected}" onclick="switchEpisode(${inlineArg(ep)},${inlineArg(key)})">${label}</button>`;
      }).join('')}
        ${admin && !IS_OFFLINE ? `<button type="button" onclick="setEpisodeArchived(${inlineArg(ep)}, ${!archive})">${archive ? '取消归档' : '归档该集'}</button>` : ''}
      </div>` : ''}
    </div>`;
  }).join('');
}
window.toggleEpisodeStages = (ep) => {
  if (!expandedEpisodes.delete(ep)) expandedEpisodes.add(ep);
  renderEpisodeSidebar();
};
window.switchEpisode = (ep, stage = '') => {
  clearCellSelection();
  episodeStage = stage;
  closeDrawer();
  excludedOptions.clear();
  document.getElementById('colFilterPopover').classList.add('hidden');
  activeEpisode = ep;
  localStorage.setItem('reelsync_episode', ep);
  renderAll();
};
window.setEpisodeArchived = async (episode, archived) => {
  if (!isAdmin() || IS_OFFLINE) return;
  if (archived && !confirm('归档【' + episode + '】？归档满 20 天后将清理该集独有的返修图片。')) return;
  const result = await writeReview('/api/episodes/archive', { episode, archived });
  if (result) showToast(archived ? '集数已归档' : '已取消归档', episode);
};
window.deleteEpisode = (ep) => {
  if (!isAdmin()) return;
  if (!db.config.episodes || db.config.episodes.length <= 1) return showToast('无法删除', '至少保留 1 集');
  if (!confirm(`确定删除集数【${ep}】及其下所有镜头吗？`)) return;
  const defEp = db.config.episode || 'EP401';
  expandedEpisodes.delete(ep);
  db.config.episodes = db.config.episodes.filter(x => x !== ep);
  db.shots = db.shots.filter(s => (s.episode || defEp) !== ep);
  if (db.config.episode === ep) db.config.episode = db.config.episodes[0];
  if (activeEpisode === ep) { episodeStage = ''; activeEpisode = db.config.episodes[0]; localStorage.setItem('reelsync_episode', activeEpisode); }
  pushState({ title: '已删除集数', body: `已删除 ${ep}` });
};

function getStageShots() {
  return getEpShots().filter(shot => !episodeStage || hasReviewStageStarted(shot, episodeStage));
}
function getDisplayedStage(shot) {
  return episodeStage || getActiveStageKey(shot);
}
function getVisibleShots() {
  return getStageShots().filter(matchesShotFilters);
}
window.toggleReviewPreview = event => {
  event.stopPropagation();
  const button = event.currentTarget;
  const expanded = button.getAttribute('aria-expanded') !== 'true';
  button.setAttribute('aria-expanded', expanded);
  button.textContent = expanded ? '收起意见' : '展开意见';
  button.closest('[data-review-preview]').querySelector('.comment-box').hidden = !expanded;
};

function renderMasterTable() {
  updateFilterBadges();
  const tbody = document.getElementById('masterTableBody');
  const admin = isAdmin();
  const stageCls = { draft: 'b-blue', screening: 'b-amber', director: 'b-purple', done: 'b-green' };

  const expandedComments = new Set([...tbody.querySelectorAll('[data-review-preview] button[aria-expanded="true"]')]
    .map(button => button.closest('[data-review-preview]').dataset.reviewPreview));
  const list = getVisibleShots();
  tbody.innerHTML = list.map(shot => {
    const ak = getDisplayedStage(shot);
    const handedOff = ak !== 'done' && isHandedOff(shot, ak);
    const done = ak === 'done' || handedOff || isStageDone(shot, ak);
    const next = done && ak !== 'done' && getActiveStageKey(shot) === ak && getNextStage(shot, ak);
    const stLabel = STAGES.find(x => x.key === ak).label;
    const lyEmpty = !shot.ly?.frames?.length;
    const lyCls = shot.ly.animFixState === 'needs_fix' ? 'alert-red' : (shot.ly.animFixState === 'wait_img_reviewer' ? 'alert-amber' : '');
    const lyTag = shot.ly.animFixState === 'needs_fix' ? '<span style="color:#f87171;font-weight:600;">拍屏返修</span>'
      : shot.ly.animFixState === 'wait_img_reviewer' ? '<span style="color:#fbbf24;font-weight:600;">待图审确认</span>' : '';
    const shortShotId = shot.id.match(/SC\d+[a-z]*/gi)?.at(-1)?.toUpperCase() || '—';

    const vfxAk = displayedVfxStage(shot, ak);
    const vfxInProg = vfxAk !== 'done';
    const vfxDone = shot.hasVfx && getActiveVfxStage(shot) === 'done';
    const videoAssignable = canAssignMaker(shot, 'vidAssignee');
    const makerField = videoAssignable ? 'vidAssignee' : 'vfxAssignee';
    const vfxMaker = getAssignee(shot, 'vfx');
    const vidMakerCell = videoAssignable
      ? vfxDone ? makerCredit(shot.vidAssignee, vfxMaker) : `<div style="min-height:22px;">${escapeHtml(getAssignee(shot, 'video'))}</div>`
      : `<div class="vfx-maker"><span>✨ 特效</span>
        ${admin ? `<button type="button" onclick="openMakerPicker(event,${inlineArg(shot.id)},'vfxAssignee')" ondblclick="event.stopPropagation()" title="分配特效制作人">${escapeHtml(vfxMaker || '选择人员')}</button>` : `<span>${escapeHtml(vfxMaker)}</span>`}
      </div>`;

    const renderSub = (track, stage = displayedReviewStage(shot), title = '') => {
      const cell = getCell(shot, stage, track);
      const status = handedOff && track !== 'vfx' ? 'approved' : statusCode(cell.status);
      const meta = getStatusMeta(status, stage);
      const preview = getReviewPreview(shot, stage, track);
      const comment = latestReviewComment(preview);
      const hasComment = Boolean(comment || preview.latestImages?.length);
      const collapsible = ak !== 'done' && hasComment && ['upscale_1080', 'pending_1080', 'approved'].includes(status);
      const previewKey = JSON.stringify([shot.uid || shot.id, ak, stage, track, status, handedOff]);
      const expanded = !collapsible || expandedComments.has(previewKey);
      const picker = admin && track !== 'image' && !handedOff;
      const stClick = picker ? `onclick="event.stopPropagation();openStatusPicker(event,${inlineArg(shot.id)},${inlineArg(stage)},${inlineArg(track)})" title="点击切换状态" style="cursor:pointer;"` : '';
      return `<div class="sub-card status-frame ${meta.cls}" ${collapsible ? `data-review-preview="${escapeHtml(previewKey)}"` : ''} onclick="openTaskDrawer(${inlineArg(shot.id)},${inlineArg(stage)},${inlineArg(track)})">
        <div class="review-status">${title}<span class="badge ${meta.cls}" ${stClick}>${meta.label}${picker ? ' ▾' : ''}</span>
          ${collapsible ? `<button type="button" class="review-preview-toggle" aria-expanded="${expanded}" onclick="toggleReviewPreview(event)">${expanded ? '收起意见' : '展开意见'}</button>` : ''}
        </div>
        ${hasComment ? `<div class="comment-box" ${expanded ? '' : 'hidden'}>${escapeHtml(comment)}${renderThumbStrip(preview.latestImages)}</div>` : ''}
      </div>`;
    };

    const collapsedVfx = vfxDone
      ? approvedDetails('✨ 特效意见', `openTaskDrawer(${inlineArg(shot.id)},'draft','vfx')`, escapeHtml(latestReviewComment(shot.vfx.draft) || `特效${getStatusMeta('approved').label}`) + renderThumbStrip(shot.vfx.draft.latestImages)) : '';

    const vidReviewCell = vfxInProg
      ? renderSub('vfx', vfxAk, `<span style="color:#fbbf24;font-weight:600;">特效·初稿</span>`)
      : `${collapsedVfx}${renderSub('video')}`;

    const imageRevisionNotice = shot.imageRevisionNotices?.[displayedReviewStage(shot)]
      ? '<div class="image-revision-notice"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 9v4m0 4h.01M10.3 4.4 2.8 18a1.8 1.8 0 0 0 1.6 2.6h15.2a1.8 1.8 0 0 0 1.6-2.6L13.7 4.4a1.9 1.9 0 0 0-3.4 0Z"/></svg><span>氛围帧已修改</span></div>' : '';

    const defBadges = (shot.deferredIssues || []).filter(d => !d.resolved).map(d => `<span class="badge b-amber" style="margin-top:4px;">📌 留待${d.targetStage === 'screening' ? '审片' : '导审'}</span>`).join('');

    const noteHtml = shot.note
      ? `<div class="shot-note" ${admin ? `onclick="event.stopPropagation();editShotNote(${inlineArg(shot.id)})"` : ''}><span class="shot-note-label">备注</span><span>${escapeHtml(shot.note)}</span></div>`
      : '';
    const vfxBadgeBtn = admin
      ? `<button onclick="event.stopPropagation();toggleVfx(${inlineArg(shot.id)})" title="点击切换是否含特效" style="padding:1px 5px;font-size:10px;${shot.hasVfx ? 'background:rgba(245,158,11,0.2);border-color:rgba(245,158,11,0.5);color:#fbbf24;' : 'opacity:0.45;'}">✨${shot.hasVfx ? '特效' : ''}</button>`
      : (shot.hasVfx ? `<span class="badge b-amber" style="padding:1px 5px;font-size:10px;">✨ 特效</span>` : '');
    const noteAddBtn = admin ? `<button onclick="event.stopPropagation();editShotNote(${inlineArg(shot.id)})" title="编辑备注" style="padding:1px 4px;font-size:10px;opacity:0.5;border:none;background:transparent;">📝</button>` : '';

    return `<tr class="${done ? 'stage-complete' : ''}">
      <td data-col="id" data-batch-field="id" data-shot="${escapeHtml(shot.id)}" onmousedown="onCellMouseDown(event,'id',${inlineArg(shot.id)})" onmouseenter="onCellMouseEnter('id',${inlineArg(shot.id)})" class="shot-number-cell cursor-cell ${isCellSelected('id', shot.id) ? 'cell-selected' : ''}">
        <span class="shot-number mono">${escapeHtml(shot.id)}</span>
        <div class="shot-number-details"><span class="badge ${stageCls[ak]}">${stLabel}</span>${defBadges}${vfxBadgeBtn}${noteAddBtn}</div>
        ${next ? (canAdvanceStage()
          ? `<button type="button" class="stage-advance" onclick="advanceShotStage(${inlineArg(shot.id)},${inlineArg(ak)})">等待${next.label}中 →</button>`
          : `<div class="stage-waiting">等待${next.label}中</div>`) : ''}
        ${noteHtml}
      </td>
      <td><button type="button" class="sub-card capture-preview ${lyCls}${lyEmpty ? ' ly-empty' : ''}" onclick="openLyDrawer(${inlineArg(shot.id)})" aria-label="播放拍屏 ${escapeHtml(shortShotId)}${lyEmpty ? '，无拍屏' : ''}">
        <span class="capture-preview-name"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="4.5" width="19" height="15" rx="3"/><path d="m10 8.5 5 3.5-5 3.5Z"/></svg><span class="mono">${escapeHtml(shortShotId)}</span></span>
        ${lyEmpty ? '<span>无拍屏</span>' : ''}
        ${lyTag}
      </button></td>
      <td data-batch-field="imgAssignee" data-col="imgAssignee" data-shot="${escapeHtml(shot.id)}" onmousedown="onCellMouseDown(event,'imgAssignee',${inlineArg(shot.id)})" ondblclick="openMakerPicker(event,${inlineArg(shot.id)},'imgAssignee')" onmouseenter="onCellMouseEnter('imgAssignee',${inlineArg(shot.id)})" class="col-maker cursor-cell ${isCellSelected('imgAssignee', shot.id) ? 'cell-selected' : ''}">
        <div style="min-height:22px;">${escapeHtml(getAssignee(shot, 'image'))}</div>
      </td>
      <td class="review-cell" ${!handedOff && ak !== 'done' ? 'data-batch-field="image"' : ''} data-shot="${escapeHtml(shot.id)}">${renderPrecheck(shot)}${renderSub('image')}</td>
      <td data-batch-field="${makerField}" data-col="${makerField}" data-shot="${escapeHtml(shot.id)}" onmousedown="onCellMouseDown(event,${inlineArg(makerField)},${inlineArg(shot.id)})" ondblclick="openMakerPicker(event,${inlineArg(shot.id)},${inlineArg(makerField)})" onmouseenter="onCellMouseEnter(${inlineArg(makerField)},${inlineArg(shot.id)})" class="col-maker cursor-cell ${isCellSelected(makerField, shot.id) ? 'cell-selected' : ''}">${vidMakerCell}</td>
      <td class="review-cell" ${vfxInProg ? 'data-batch-field="vfx"' : (!handedOff && ak !== 'done' && videoAssignable ? 'data-batch-field="video"' : '')} data-shot="${escapeHtml(shot.id)}">${imageRevisionNotice}${vidReviewCell}</td>
    </tr>`;
  }).join('') + (admin ? `<tr><td data-col="id" data-shot="__NEW__" onmousedown="onCellMouseDown(event,'id','__NEW__')" class="mono cursor-cell ${isCellSelected('id', '__NEW__') ? 'cell-selected' : ''}" style="color:#60a5fa;">+ Ctrl+V 粘贴新镜头</td><td colspan="5" style="color:var(--muted);">单击此处按 Ctrl+V 可粘贴 Excel 整列镜头号</td></tr>` : '');
  syncSelClasses();
}
window.editShotNote = (id) => {
  if (!isAdmin()) return;
  const td = document.querySelector(`td[data-col="id"][data-shot="${CSS.escape(id)}"]`);
  if (!td || td.querySelector('.inline-note-inp')) return;
  const s = findShot(id);
  if (!s) return;
  const inp = document.createElement('input');
  inp.type = 'text';
  inp.className = 'inline-note-inp';
  inp.value = s.note || '';
  inp.placeholder = '输入备注后回车...';
  inp.style.cssText = 'width:100%;margin-top:4px;padding:3px 6px;font-size:11px;';
  inp.onclick = (e) => e.stopPropagation();
  const commit = () => { s.note = inp.value.trim(); pushState(); };
  inp.onblur = commit;
  inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } else if (e.key === 'Escape') { inp.remove(); } };
  td.appendChild(inp);
  inp.focus();
};

window.updateField = (id, f, v) => { if (!isAdmin()) return; findShot(id)[f] = v; pushState(); };
window.toggleVfx = (id) => { if (!isAdmin()) return; const s = findShot(id); s.hasVfx = !s.hasVfx; pushState(); };

// ==================== 6. 侧边窗：上传 / 审核 / 保留问题 / 红笔批注 / LY 对比 ====================
const lyCanvas = document.getElementById('lyCanvas'), lyCtx = lyCanvas.getContext('2d');
const lyPlayer = document.getElementById('lyPlayer');
const lyPlayerHome = document.getElementById('lyPlayerHome');
const lyFullscreen = document.getElementById('lyFullscreenDialog');
const lyDragButton = document.getElementById('btnLyDragFrame');
const lyImages = new Map();
let lyDrawId = 0, lyPlaybackId = 0, lyShotKey = null, lyDisplayedPath = null, lyDisplayedFrame = 1;

function lyFrameCount(shot) {
  return shot.ly.frames?.length || shot.ly.totalFrames || 48;
}

function lyMediaURL(path) {
  return '/api/media?p=' + encodeURIComponent(path);
}

function preloadLyImage(path) {
  if (!lyImages.has(path)) {
    const image = new Image();
    image.src = lyMediaURL(path);
    lyImages.set(path, image.decode().then(() => image, () => null));
  }
  return lyImages.get(path);
}

function updateLyControls(frame, total, path) {
  lyDisplayedFrame = frame;
  lyDisplayedPath = path;
  lyDragButton.disabled = !path;
  document.getElementById('lyFrameCounter').textContent = 'F' + String(frame).padStart(3, '0') + ' / F' + total;
  const scrubber = document.getElementById('lyScrubber');
  scrubber.max = total;
  scrubber.value = frame;
}

function drawLyPlaceholder(shot, frame, total) {
  lyCtx.fillStyle = '#111827';
  lyCtx.fillRect(0, 0, lyCanvas.width, lyCanvas.height);
  if (shot.ly.frames?.length) return;
  lyCtx.fillStyle = '#3b82f6';
  lyCtx.beginPath();
  lyCtx.arc(80 + (frame - 1) / Math.max(1, total - 1) * 300, 120, 24, 0, Math.PI * 2);
  lyCtx.fill();
  lyCtx.fillStyle = '#f8fafc';
  lyCtx.font = 'bold 13px monospace';
  lyCtx.fillText('LY · ' + shot.id + ' · F' + String(frame).padStart(3, '0'), 18, 28);
}

async function drawLyCanvas(shot) {
  if (!shot) return;
  const total = lyFrameCount(shot);
  const frame = lyFrame = Math.max(1, Math.min(lyFrame, total));
  const frames = shot.ly.frames || [];
  const path = frames[frame - 1];
  const shotKey = JSON.stringify([shot.episode, shot.uid || shot.id]);
  const drawId = ++lyDrawId;
  if (lyShotKey !== shotKey || !frames.length) {
    lyShotKey = shotKey;
    lyImages.clear();
    drawLyPlaceholder(shot, frame, total);
    updateLyControls(frame, total, null);
  }
  if (!path) return;
  const buffer = new Set();
  for (let offset = -1; offset <= 5; offset++) {
    const nearby = frames[(frame - 1 + offset + total) % total];
    if (nearby) buffer.add(nearby);
  }
  for (const cached of lyImages.keys()) {
    if (!buffer.has(cached)) lyImages.delete(cached);
  }
  const currentImage = preloadLyImage(path);
  for (const nearby of buffer) preloadLyImage(nearby);
  const image = await currentImage;
  if (!image || drawId !== lyDrawId) return;
  lyCtx.globalCompositeOperation = 'copy';
  lyCtx.drawImage(image, 0, 0, lyCanvas.width, lyCanvas.height);
  lyCtx.globalCompositeOperation = 'source-over';
  updateLyControls(frame, total, path);
}

function stopLy() {
  if (lyPlaying) {
    lyDrawId++;
    lyFrame = lyDisplayedFrame;
  }
  lyPlaybackId++;
  lyPlaying = false;
  clearTimeout(lyTimer);
  lyTimer = null;
  document.getElementById('btnLyPlay').textContent = '▶ 播放';
}

document.getElementById('btnLyPlay').onclick = () => {
  if (lyPlaying) {
    stopLy();
    return;
  }
  if (!getSelectedShot()) return;
  lyPlaying = true;
  const playbackId = ++lyPlaybackId;
  document.getElementById('btnLyPlay').textContent = '⏸ 暂停';
  const tick = async () => {
    const shot = getSelectedShot();
    if (!shot || playbackId !== lyPlaybackId) return;
    const start = performance.now();
    lyFrame = lyFrame % lyFrameCount(shot) + 1;
    await drawLyCanvas(shot);
    if (playbackId === lyPlaybackId) {
      lyTimer = setTimeout(tick, Math.max(0, 60 - (performance.now() - start)));
    }
  };
  lyTimer = setTimeout(tick, 60);
};

function seekLyFrame(frame) {
  stopLy();
  lyFrame = frame;
  drawLyCanvas(getSelectedShot());
}

document.getElementById('btnLyPrev').onclick = () => seekLyFrame(lyFrame - 1);
document.getElementById('btnLyNext').onclick = () => seekLyFrame(lyFrame + 1);
document.getElementById('lyScrubber').oninput = event => seekLyFrame(Number(event.target.value));
document.getElementById('btnMarkLyFrame').onclick = () => {
  const shot = getSelectedShot();
  if (isAdmin() && shot && !shot.ly.markedFrames.includes(lyDisplayedFrame)) {
    shot.ly.markedFrames.push(lyDisplayedFrame);
    shot.ly.markedFrames.sort((a, b) => a - b);
    pushState();
  }
};

function lyDownloadURL(path) {
  return lyMediaURL(path) + '&download=1';
}
lyDragButton.onclick = () => {
  if (!lyDisplayedPath) return;
  const link = document.createElement('a');
  link.href = lyDownloadURL(lyDisplayedPath);
  link.download = lyDisplayedPath.replaceAll('\\', '/').split('/').pop();
  link.click();
};
lyDragButton.ondragstart = event => {
  const path = lyDisplayedPath;
  if (!path || !event.dataTransfer) {
    event.preventDefault();
    return;
  }
  if (window.reelDesktop?.startFileDrag && hasPerm('manage')) {
    event.preventDefault();
    window.reelDesktop.startFileDrag(path);
    return;
  }
  const name = path.replaceAll('\\', '/').split('/').pop().replaceAll(':', '_');
  const url = new URL(lyDownloadURL(path), location.href).href;
  const mime = /\.webp$/i.test(name) ? 'image/webp' : /\.jpe?g$/i.test(name) ? 'image/jpeg' : 'image/png';
  event.dataTransfer.effectAllowed = 'copy';
  event.dataTransfer.setData('DownloadURL', mime + ':' + name + ':' + url);
  event.dataTransfer.setData('text/uri-list', url);
};

function restoreLyPlayer() {
  lyPlayerHome.append(lyPlayer);
}
document.getElementById('btnLyFullscreen').onclick = () => {
  lyFullscreen.append(lyPlayer);
  lyFullscreen.showModal();
};
document.getElementById('btnCloseLyFullscreen').onclick = () => lyFullscreen.close();
lyFullscreen.addEventListener('close', () => {
  if (!lyFullscreen.open) restoreLyPlayer();
});

// 审核画布红笔批注
const rCanvas = document.getElementById('reviewCanvas'), rCtx = rCanvas.getContext('2d');
let isDrawing = false, curStroke = null;
function historicalReviewVersions(cell) {
  const versions = Array.isArray(cell?.versions) ? cell.versions : [];
  return versions.filter(version => version?.version != null && Number.isSafeInteger(Number(version.version))
    && Number(version.version) !== Number(cell.version || 0))
    .sort((a, b) => Number(b.version) - Number(a.version));
}

function reviewVersionLabel(version) {
  return version.label || 'V' + version.version;
}

function getReviewVersionFiles(cell) {
  const archive = viewingVersion === null ? null : historicalReviewVersions(cell)
    .find(version => Number(version.version) === viewingVersion);
  return (archive ? archive.files : cell?.files) || [];
}

const reviewVersionSelect = document.getElementById('dwVersionSelect');
const compareVersionButton = document.getElementById('btnCompareVersion');

function getCurFile() {
  if (drawerMode !== 'task' || !selectedTask) return null;
  const shot = getSelectedShot();
  if (!shot) return null;
  const cell = getCell(shot, selectedTask.stageKey, selectedTask.trackKey);
  return getReviewVersionFiles(cell)[activeFileIndex] || null;
}
let reviewDrawId = 0;
function drawReviewCanvas() {
  const drawId = ++reviewDrawId;
  rCtx.clearRect(0, 0, 520, 270); rCtx.fillStyle = '#141923'; rCtx.fillRect(0, 0, 520, 270);
  const f = getCurFile();
  const drawStrokes = () => {
    if (!f || !f.strokes) return;
    rCtx.strokeStyle = '#ef4444'; rCtx.lineWidth = 2.5; rCtx.lineCap = 'round';
    f.strokes.forEach(pts => { if (pts.length < 2) return; rCtx.beginPath(); rCtx.moveTo(pts[0].x, pts[0].y); pts.slice(1).forEach(p => rCtx.lineTo(p.x, p.y)); rCtx.stroke(); });
  };
  if (f && f.url) {
    const img = new Image(); img.onload = () => { if (drawId === reviewDrawId) { rCtx.drawImage(img, 0, 0, 520, 270); drawStrokes(); } }; img.src = f.url;
  } else {
    rCtx.fillStyle = '#94a3b8'; rCtx.font = 'bold 14px monospace'; rCtx.textAlign = 'center';
    rCtx.fillText(f ? f.name : '尚未上传文件（支持拖拽上传）', 260, 135);
    drawStrokes();
  }
}
rCanvas.onmousedown = (e) => {
  if (!isAdmin() || e.button !== 0 || viewingVersion !== null) return;
  const f = getCurFile(); if (!f) return;
  const r = rCanvas.getBoundingClientRect();
  isDrawing = true; curStroke = [{ x: (e.clientX - r.left) * (520 / r.width), y: (e.clientY - r.top) * (270 / r.height) }];
  f.strokes = f.strokes || []; f.strokes.push(curStroke);
};
rCanvas.onmousemove = (e) => {
  if (!isAdmin() || !isDrawing) return;
  const r = rCanvas.getBoundingClientRect();
  curStroke.push({ x: (e.clientX - r.left) * (520 / r.width), y: (e.clientY - r.top) * (270 / r.height) });
  drawReviewCanvas();
};
window.addEventListener('mouseup', () => { isDrawing = false; });
document.getElementById('btnUndoDraw').onclick = () => { if (!isAdmin()) return; const f = getCurFile(); if (f && f.strokes?.length) { f.strokes.pop(); drawReviewCanvas(); } };
document.getElementById('btnClearDraw').onclick = () => { if (!isAdmin()) return; const f = getCurFile(); if (f) { f.strokes = []; drawReviewCanvas(); } };
document.getElementById('btnDragOriginal').ondragstart = (e) => {
  const f = getCurFile();
  const fp = f?.diskPath || f?.path;
  if (fp && !hasPerm('manage')) {
    const url = new URL(lyDownloadURL(fp), location.href).href;
    e.dataTransfer.setData('DownloadURL', 'application/octet-stream:' + f.name + ':' + url);
    return;
  }
  if (window.reelDesktop && fp) { e.preventDefault(); window.reelDesktop.startFileDrag(fp); }
  else showToast('拖出原图', fp || '当前文件尚未归档到共享盘，无法拖出原图');
};
window.openLyDrawer = (id) => { closeDrawer(); lyFrame = 1; drawerMode = 'ly'; compareMode = false; verCompareMode = false; selectedTask = { episode: getActiveEpisode(), shotId: id }; setDrawerOpen(true); renderDrawer(); };
window.openTaskDrawer = (id, sk, tk, vfxApprovalRequested = false) => { closeDrawer(); lyFrame = 1; drawerMode = 'task'; compareMode = false; verCompareMode = false; selectedTask = { episode: getActiveEpisode(), shotId: id, stageKey: sk, trackKey: tk, vfxApprovalRequested }; activeFileIndex = 0; viewingVersion = null; stagedFiles = []; commentImages = []; setDrawerOpen(true); renderDrawer(); };
function setDrawerOpen(open) {
  document.documentElement.classList.toggle('drawer-open', open);
  document.getElementById('page-main').inert = open;
  document.getElementById('topBar').inert = open;
  document.getElementById('drawerOverlay').classList.toggle('hidden', !open);
  document.getElementById('sideDrawer').classList.toggle('hidden', !open);
}
window.closeDrawer = () => {
  stopLy();
  lyDrawId++;
  lyShotKey = null;
  lyImages.clear();
  if (lyFullscreen.open) lyFullscreen.close();
  restoreLyPlayer();
  reviewDrawId++;
  reviewEdit = null;
  isDrawing = false;
  window._draftCommentText = '';
  delete document.getElementById('dwHistoryDetails').dataset.key;
  stagedFiles = []; commentImages = [];
  drawerMode = null; selectedTask = null; compareMode = false; verCompareMode = false;
  rCanvas.style.cursor = 'zoom-in';
  const video = document.getElementById('reviewVideo');
  if (video.hasAttribute('src')) {
    video.pause();
    video.removeAttribute('src');
    video.removeAttribute('data-src');
    video.load();
  }
  document.getElementById('verComparePane')?.replaceChildren();
  setDrawerOpen(false);
};
document.getElementById('btnToggleCompare').onclick = () => { compareMode = !compareMode; renderDrawer(); };

function precheckLabel(shot) {
  if (shot.precheck?.status === 'rework') return '拍屏有问题 · 返修';
  if (shot.precheck?.status === 'started') return '已开始制作';
  return ReelStatus.awaitingPrecheck(shot) ? '待检查' : '';
}

function approvedDetails(title, onclick, body) {
  return `<details class="status-frame ${getStatusMeta('approved').cls}" style="margin-bottom:6px;border-radius:6px;font-size:11px;"><summary style="padding:4px 8px;cursor:pointer;color:#fbbf24;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${title}（${getStatusMeta('approved').label} · 点击展开/折叠）</summary><div onclick="${onclick}" style="padding:6px 8px;border-top:1px solid rgba(245,158,11,0.2);cursor:pointer;">${body}</div></details>`;
}

function renderPrecheck(shot) {
  const label = precheckLabel(shot);
  if (!label) return '';
  if (shot.precheck?.status === 'started') {
    const opinions = shot.precheck.history?.filter(item => item.comment || item.images?.length) || [];
    return approvedDetails('拍屏检查意见', `openLyDrawer(${inlineArg(shot.id)})`,
      opinions.map(item => escapeHtml(item.comment) + renderThumbStrip(item.images)).join('<br>') || label);
  }
  const entry = shot.precheck?.history?.at(-1);
  const color = shot.precheck?.status === 'rework' ? 'b-red' : shot.precheck ? 'b-green' : 'b-amber';
  return `<div class="sub-card status-frame ${color}" onclick="openLyDrawer(${inlineArg(shot.id)})">
    <span class="badge ${color}">制作前拍屏检查 · ${label}</span>
    ${entry ? `<div class="comment-box">${escapeHtml(entry.comment)}${renderThumbStrip(entry.images)}</div>` : ''}</div>`;
}

function prependPrecheckActions(panel, shot) {
  const label = precheckLabel(shot);
  if (!label) return;
  const user = getCurrentUser();
  const row = document.createElement('div');
  row.textContent = '制作前拍屏检查 · ' + label;
  if (ReelStatus.canPrecheck(user, shot, 'reset')) {
    const reset = document.createElement('button');
    reset.id = 'precheckReset';
    reset.textContent = '撤回/重置拍屏检查';
    reset.className = 'btn-warn';
    reset.onclick = () => writeReview('/api/precheck', { uid: shot.uid, status: 'reset' });
    row.append(reset);
    row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px';
  }
  if (ReelStatus.canPrecheck(user, shot)) {
    const actions = document.createElement('div');
    actions.className = 'grid-2';
    actions.innerHTML = `<button class="btn-danger" id="precheckRework">返修 / 拍屏有问题</button>
      <button class="btn-success" id="startProduction">${shot.precheck?.status === 'rework' ? '通过（开始制作）' : '开始制作'}</button>`;
    actions.querySelector('#startProduction').onclick = () => writeReview('/api/precheck', { uid: shot.uid, status: 'started' });
    actions.querySelector('#precheckRework').onclick = event => openQuickRework(event, [{
      precheck: true, shotId: shot.id, episode: selectedTask.episode, uid: shot.uid
    }]);
    panel.prepend(actions);
  }
  panel.prepend(row);
}

function renderDrawer() {
  if (!selectedTask || !db) return;
  const shot = getSelectedShot();
  if (!shot || (drawerMode === 'task' && selectedTask.trackKey !== 'vfx'
    && !hasReviewStageStarted(shot, selectedTask.stageKey))) { closeDrawer(); return; }
  const drawer = document.getElementById('sideDrawer'), lyPane = document.getElementById('lyPane'), reviewPane = document.getElementById('reviewPane');
  const { stageKey, trackKey } = selectedTask;
  const cell = drawerMode === 'task' ? getCell(shot, stageKey, trackKey) : null;
  const versions = historicalReviewVersions(cell);
  const selectedArchive = versions.find(version => Number(version.version) === viewingVersion);
  if (!selectedArchive) viewingVersion = null;
  const selectedVersion = selectedArchive ? viewingVersion : Number(cell?.version || 0);
  const prevVer = versions.find(version => (!selectedArchive && selectedVersion === 0) || Number(version.version) < selectedVersion);
  if (!prevVer) verCompareMode = false;
  reviewVersionSelect.classList.toggle('hidden', drawerMode !== 'task');
  compareVersionButton.classList.toggle('hidden', !prevVer);
  const isLightTable = Boolean(compareMode || verCompareMode);
  drawer.classList.toggle('light-table', isLightTable);
  drawer.classList.toggle('wide', !isLightTable && compareMode);
  document.getElementById('visualGrid').style.gridTemplateColumns = compareMode ? '1fr 1fr' : '1fr';
  document.getElementById('dwShotId').textContent = shot.id;

  // 保留问题清单
  const defBox = document.getElementById('dwDeferredBox');
  if (shot.deferredIssues?.length) {
    defBox.classList.remove('hidden');
    document.getElementById('dwDeferredList').innerHTML = shot.deferredIssues.map(d => `<div style="display:flex;justify-content:space-between;gap:8px;${d.resolved ? 'opacity:0.5;text-decoration:line-through;' : ''}"><span><b>[留待${d.targetStage === 'screening' ? '审片' : '导审'}]</b> ${escapeHtml(d.from)}：${escapeHtml(d.text)}</span>${isAdmin() ? `<button onclick="toggleDeferred(${inlineArg(shot.id)},${Number(d.id)})">${d.resolved ? '已解决' : '标记解决'}</button>` : ''}</div>`).join('');
  } else defBox.classList.add('hidden');

  // LY 拍屏返修流转决策
  const lyBox = document.getElementById('lyFixFlowBox');
  if (shot.ly.animFixState === 'needs_fix') {
    lyBox.className = 'card'; lyBox.style.borderColor = '#ef4444';
    lyBox.innerHTML = `<div style="color:#f87171;font-weight:600;margin-bottom:6px;">🔴 拍屏需返修：${escapeHtml(shot.ly.animFixNote)}</div>${isAdmin() ? `<button class="btn-danger" onclick="markLyFixed(${inlineArg(shot.id)})">✅ 动画已改完 → 推送给图片审核人确认</button>` : ''}`;
  } else if (shot.ly.animFixState === 'wait_img_reviewer') {
    lyBox.className = 'card'; lyBox.style.borderColor = '#f59e0b';
    lyBox.innerHTML = `<div style="color:#fbbf24;font-weight:600;margin-bottom:6px;">🟠 拍屏已改完，待【${escapeHtml(db.reviewers.imgReviewer)}】决定：</div><div class="grid-2">${isAdmin() ? `<button class="btn-danger" onclick="decideLy(${inlineArg(shot.id)},true)">需要改图片（打回 ${escapeHtml(assigneeLabel(getAssignee(shot, 'image')))}）</button><button class="btn-success" onclick="decideLy(${inlineArg(shot.id)},false)">无需改图（直推视频/特效+视审）</button>` : ''}</div>`;
  } else lyBox.className = 'hidden';

  document.getElementById('lyMarkedList').innerHTML = (shot.ly.markedFrames || []).map(f => `<span class="badge b-amber" style="cursor:pointer;gap:4px;"><span onclick="seekLyFrame(${Number(f)})">📌 F${String(f).padStart(3, '0')}</span>${isAdmin() ? `<span onclick="event.stopPropagation();removeLyMark(${inlineArg(shot.id)},${Number(f)})" title="移除标记" style="color:#f87171;font-weight:700;">✕</span>` : ''}</span>`).join('');

  if (drawerMode === 'ly') {
    document.getElementById('btnToggleCompare').classList.add('hidden');
    lyPane.classList.remove('hidden'); reviewPane.classList.add('hidden');
    document.getElementById('reviewVideo').pause();
    const panel = document.getElementById('dwActionPanel');
    panel.replaceChildren();
    prependPrecheckActions(panel, shot);
    panel.classList.toggle('hidden', !panel.childElementCount);
    document.getElementById('dwHistoryWrap').classList.toggle('hidden', !precheckLabel(shot));
    document.getElementById('dwAssigneeInfo').replaceChildren();
    setHistoryDefault(shot, 'draft', 'image', false);
    renderReviewHistory(shot, 'draft', 'image', true);
    document.getElementById('dwStatusBadge').replaceChildren();
    document.getElementById('dwStageLabel').textContent = '拍屏序列帧';
    document.getElementById('dwPathBar').textContent = !hasPerm('manage') ? '' : `${db.config.lyRoot}\\${shot.ly.folder}`;
    drawLyCanvas(shot); return;
  }

  const handedOff = trackKey !== 'vfx' && episodeStage !== 'done' && isHandedOff(shot, stageKey);
  const meta = getStatusMeta(handedOff ? 'approved' : cell.status, stageKey);
  const assignee = getAssignee(shot, trackKey), reviewer = getReviewer(trackKey);
  const canUp = canSubmitMedia(getCurrentUser(), shot, stageKey, trackKey), canRev = canReviewTrack(trackKey);

  reviewPane.classList.remove('hidden'); document.getElementById('dwActionPanel').classList.remove('hidden'); document.getElementById('dwHistoryWrap').classList.remove('hidden');
  document.getElementById('btnToggleCompare').classList.toggle('hidden', trackKey !== 'image');
  lyPane.classList.toggle('hidden', !compareMode); if (compareMode) drawLyCanvas(shot);

  document.getElementById('dwStageLabel').textContent = `${trackKey === 'image' ? '图片' : (trackKey === 'vfx' ? '✨ 特效' : '视频')} · ${stageKey === 'draft' ? '初稿' : (stageKey === 'screening' ? '审片' : '导审')}`;
  const statusBadge = document.getElementById('dwStatusBadge');
  statusBadge.innerHTML = `<span class="badge ${meta.cls}">${meta.label}</span>`;
  if (trackKey !== 'image' && isAdmin() && !handedOff && (trackKey !== 'vfx' || getActiveVfxStage(shot) === stageKey)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `badge ${meta.cls}`;
    button.textContent = `${meta.label} ▾`;
    button.title = '切换状态';
    button.onclick = event => openStatusPicker(event, shot.id, stageKey, trackKey, selectedTask.episode, false);
    statusBadge.replaceChildren(button);
  }
  const assigneeInfo = document.getElementById('dwAssigneeInfo');
  const completedVfx = shot.hasVfx && getActiveVfxStage(shot) === 'done';
  if (completedVfx && trackKey !== 'image') assigneeInfo.innerHTML = makerCredit(shot.vidAssignee, shot.vfxAssignee);
  else assigneeInfo.textContent = `制作：${assigneeLabel(assignee)}`;
  if (isAdmin() && !(completedVfx && trackKey === 'vfx')) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '更改';
    button.setAttribute('aria-label', '更改制作人员');
    button.onclick = event => {
      event.stopPropagation();
      const field = { image: 'imgAssignee', video: 'vidAssignee', vfx: 'vfxAssignee' }[trackKey];
      openMakerMenu(event, field, [shot]);
    };
    assigneeInfo.append(' ', button);
  }
  assigneeInfo.append(` ｜ 审核：${reviewer}`);
  document.getElementById('dwPathBar').textContent = !hasPerm('manage') ? '' : trackKey === 'image'
    ? `${db.config.imageRoot}\\${assigneeLabel(assignee)}\\${stageKey === 'draft' ? '初稿' : (stageKey === 'screening' ? '审片' : '导审')}\\${shot.id}_1.png（同版覆盖）`
    : `${db.config.videoRoot}\\${selectedTask.episode}\\${stageKey === 'draft' ? 'MP4' : 'FIX'}\\${shot.id}.mp4（同名覆盖）`;

  const currentLabel = `V${cell.version || 1} 当前版`;
  const selectedLabel = selectedArchive ? reviewVersionLabel(selectedArchive) : currentLabel;
  const options = [new Option(currentLabel, 'current'), ...versions.map(version =>
    new Option(reviewVersionLabel(version), String(Number(version.version))))];
  const optionsKey = JSON.stringify(options.map(option => [option.value, option.text]));
  if (reviewVersionSelect.dataset.options !== optionsKey) {
    reviewVersionSelect.replaceChildren(...options);
    reviewVersionSelect.dataset.options = optionsKey;
  }
  reviewVersionSelect.value = viewingVersion === null ? 'current' : String(viewingVersion);
  reviewVersionSelect.disabled = !versions.length;
  const displayFiles = (selectedArchive ? selectedArchive.files : cell.files) || [];
  activeFileIndex = Math.max(0, Math.min(activeFileIndex, displayFiles.length - 1));

  const prevNotesBox = document.getElementById('dwPrevNotesBox');
  const prevNotesList = document.getElementById('dwPrevNotesList');
  const unresolvedPrev = (cell.history || []).filter(h => h.action && (h.action.includes('返修') || h.action.includes('退回') || h.action.includes('意见')) && !h.resolvedInVersion && h.version && h.version < cell.version);
  if (prevNotesBox && prevNotesList) {
    prevNotesBox.classList.toggle('hidden', handedOff || unresolvedPrev.length === 0);
    prevNotesList.innerHTML = unresolvedPrev.map((h, idx) => `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;background:var(--bg);padding:6px 8px;border-radius:6px;border:1px solid var(--border);font-size:11px;">
        <span><b>[V${escapeHtml(h.version)}${h.timecode ? ` @ ${escapeHtml(h.timecode)}` : ''}]</b> ${escapeHtml(h.user)}：${escapeHtml(h.comment)}</span>
        <div style="display:flex;gap:4px;">
          <button onclick="jumpToVersionNote(${Number(h.version)}, ${inlineArg(h.timecode || '')})" style="padding:2px 6px;">🔍 看原画面</button>
          <button onclick="jumpToCurrentNote(${inlineArg(h.timecode || '')})" style="padding:2px 6px;">▶ 在新版核对</button>
          ${isAdmin() ? `<button onclick="resolvePrevNote(${inlineArg(shot.id)},${inlineArg(stageKey)},${inlineArg(trackKey)},${idx})" class="btn-success" style="padding:2px 6px;">✅ 已解决</button>` : ''}
        </div>
      </div>
    `).join('');
  }

  const verCmpPane = document.getElementById('verComparePane');
  if (verCmpPane) {
    if (verCompareMode && prevVer) {
      drawer.classList.add('wide');
      verCmpPane.classList.remove('hidden');
      const previousLabel = reviewVersionLabel(prevVer);
      const oldFiles = prevVer.files || [];
      const newFiles = displayFiles;
      if (cmpLeftIdx >= oldFiles.length) cmpLeftIdx = 0;
      if (cmpRightIdx >= newFiles.length) cmpRightIdx = 0;
      const oldF = oldFiles[cmpLeftIdx] || oldFiles[0];
      const newF = newFiles[cmpRightIdx] || newFiles[0];
      const oldUrl = oldF ? (oldF.url || `/api/media?p=${encodeURIComponent(oldF.diskPath || oldF.path || '')}`) : '';
      const newUrl = newF ? (newF.url || `/api/media?p=${encodeURIComponent(newF.diskPath || newF.path || '')}`) : '';
      const isVidCmp = trackKey === 'video' || trackKey === 'vfx';
      if (isVidCmp) {
        verCmpPane.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
            <span style="font-weight:700;color:#60a5fa;">🔀 视频对比：${escapeHtml(previousLabel)} vs ${escapeHtml(selectedLabel)}</span>
            <div style="display:flex;gap:4px;">
              <button onclick="syncCmpVideos('play')" class="btn-primary" style="padding:3px 8px;">▶ 同步播放</button>
              <button onclick="syncCmpVideos('pause')" style="padding:3px 8px;">⏸ 同步暂停</button>
              <button onclick="alignCmpVideos()" class="btn-warn" style="padding:3px 8px;">🎯 以此处对齐</button>
              <button onclick="verCompareMode=false;renderDrawer()" style="padding:3px 8px;">✕ 退出对比</button>
            </div>
          </div>
          <div class="grid-2">
            <div><div style="font-size:11px;color:#fbbf24;margin-bottom:4px;">旧版：${escapeHtml(previousLabel)}</div><video id="cmpVidOld" src="${escapeHtml(oldUrl)}" controls playsinline style="width:100%;max-height:240px;background:#000;border-radius:6px;"></video></div>
            <div><div style="font-size:11px;color:#34d399;margin-bottom:4px;">新版：${escapeHtml(selectedLabel)}</div><video id="cmpVidNew" src="${escapeHtml(newUrl)}" controls playsinline style="width:100%;max-height:240px;background:#000;border-radius:6px;"></video></div>
          </div>`;
      } else {
        const m = window.cmpImgMode || 'side';
        const stageHtml = m === 'overlay'
          ? `<div style="position:relative;width:100%;max-width:1100px;margin:0 auto;background:#05070a;border-radius:6px;overflow:hidden;"><img src="${escapeHtml(oldUrl)}" style="width:100%;display:block;object-fit:contain;" /><img id="cmpOverlayTop" src="${escapeHtml(newUrl)}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain;opacity:${window.cmpOverlayAlpha ?? 0.5};" /></div><div style="display:flex;align-items:center;gap:8px;justify-content:center;width:100%;"><span style="font-size:11px;color:#fbbf24;">旧版</span><input type="range" min="0" max="100" value="${Math.round((window.cmpOverlayAlpha ?? 0.5)*100)}" oninput="window.cmpOverlayAlpha=this.value/100;document.getElementById('cmpOverlayTop').style.opacity=window.cmpOverlayAlpha" style="width:240px;" /><span style="font-size:11px;color:#34d399;">新版</span></div>`
          : (m === 'wipe'
            ? `<div style="position:relative;width:100%;max-width:1100px;margin:0 auto;background:#05070a;border-radius:6px;overflow:hidden;"><img src="${escapeHtml(newUrl)}" style="width:100%;display:block;object-fit:contain;" /><div id="cmpWipeLayer" style="position:absolute;inset:0;overflow:hidden;clip-path:inset(0 ${100-(window.cmpWipePct ?? 50)}% 0 0);"><img src="${escapeHtml(oldUrl)}" style="width:100%;height:100%;object-fit:contain;" /></div><div id="cmpWipeLine" style="position:absolute;top:0;bottom:0;left:${window.cmpWipePct ?? 50}%;width:2px;background:#3b82f6;pointer-events:none;"></div></div><div style="display:flex;align-items:center;gap:8px;justify-content:center;width:100%;"><span style="font-size:11px;color:#fbbf24;">A 旧版</span><input type="range" min="0" max="100" value="${window.cmpWipePct ?? 50}" oninput="window.cmpWipePct=+this.value;document.getElementById('cmpWipeLayer').style.clipPath='inset(0 '+(100-this.value)+'% 0 0)';document.getElementById('cmpWipeLine').style.left=this.value+'%'" style="width:280px;" /><span style="font-size:11px;color:#34d399;">B 新版</span></div>`
            : `<div class="grid-2" style="width:100%;"><div><div style="font-size:11px;color:#fbbf24;margin-bottom:4px;text-align:center;">旧版：${escapeHtml(previousLabel)} (${escapeHtml(oldF?.name || '')})</div><img src="${escapeHtml(oldUrl)}" style="width:100%;object-fit:contain;background:#05070a;border-radius:6px;cursor:zoom-in;" onclick="openClickImg(event,${inlineArg(oldUrl)})" /></div><div><div style="font-size:11px;color:#34d399;margin-bottom:4px;text-align:center;">新版：${escapeHtml(selectedLabel)} (${escapeHtml(newF?.name || '')})</div><img id="cmpRightImg" src="${escapeHtml(newUrl)}" style="width:100%;object-fit:contain;background:#05070a;border-radius:6px;cursor:zoom-in;" onclick="openClickImg(event,${inlineArg(newUrl)})" /></div></div>`);
        verCmpPane.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;width:100%;">
            <div style="display:flex;gap:4px;">
              <button onclick="window.cmpImgMode='side';renderDrawer()" class="${m==='side'?'btn-primary':''}" style="padding:3px 8px;">◫ 并排</button>
              <button onclick="window.cmpImgMode='overlay';renderDrawer()" class="${m==='overlay'?'btn-primary':''}" style="padding:3px 8px;">◐ 叠加</button>
              <button onclick="window.cmpImgMode='wipe';renderDrawer()" class="${m==='wipe'?'btn-primary':''}" style="padding:3px 8px;">⇄ A/B卷帘</button>
            </div>
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
              <select onchange="cmpLeftIdx=+this.value;renderDrawer()" style="padding:2px 5px;">${oldFiles.map((f, i) => `<option value="${i}" ${i === cmpLeftIdx ? 'selected' : ''}>旧图 ${i + 1}</option>`).join('')}</select>
              <select onchange="cmpRightIdx=+this.value;renderDrawer()" style="padding:2px 5px;">${newFiles.map((f, i) => `<option value="${i}" ${i === cmpRightIdx ? 'selected' : ''}>新图 ${i + 1}</option>`).join('')}</select>
              ${m==='side' ? `<button class="btn-warn" style="padding:3px 8px;" onmousedown="document.getElementById('cmpRightImg').src=${inlineArg(oldUrl)}" onmouseup="document.getElementById('cmpRightImg').src=${inlineArg(newUrl)}" onmouseleave="document.getElementById('cmpRightImg').src=${inlineArg(newUrl)}">👁 按住看旧版</button>` : ''}
              <button onclick="verCompareMode=false;renderDrawer()" style="padding:3px 8px;">✕ 退出</button>
            </div>
          </div>${stageHtml}`;
      }
    } else {
      verCmpPane.classList.add('hidden');
      verCmpPane.replaceChildren();
    }
  }

  const multiBar = document.getElementById('multiImageBar');
  const idxCounter = document.getElementById('imgIndexCounter');
  if (displayFiles.length > 0) {
    multiBar.classList.remove('hidden');
    multiBar.innerHTML = displayFiles.map((f, i) => `<button onclick="activeFileIndex=${i};renderDrawer()" class="${i === activeFileIndex ? 'btn-primary' : ''}">${trackKey === 'image' ? `图 ${i + 1}` : escapeHtml(f.name || `视频 ${i + 1}`)}</button>`).join('');
    if (idxCounter) { idxCounter.textContent = `${activeFileIndex + 1} / ${displayFiles.length}`; idxCounter.classList.remove('hidden'); }
  } else {
    multiBar.classList.add('hidden');
    if (idxCounter) idxCounter.classList.add('hidden');
  }
  document.getElementById('btnPrevImg')?.classList.toggle('hidden', displayFiles.length <= 1 || activeFileIndex <= 0);
  document.getElementById('btnNextImg')?.classList.toggle('hidden', displayFiles.length <= 1 || activeFileIndex >= displayFiles.length - 1);

  const isVidTrack = trackKey === 'video' || trackKey === 'vfx';
  const curFile = displayFiles[activeFileIndex] || displayFiles[0] || null;
  const curFilePath = curFile?.diskPath || curFile?.path || '';
  const curFileUrl = curFile?.url || (curFilePath ? `/api/media?p=${encodeURIComponent(curFilePath)}` : '');
  const download = document.getElementById('downloadReviewMedia');
  const downloadable = curFileUrl.startsWith('/api/media?');
  download.classList.toggle('hidden', !downloadable);
  if (downloadable) {
    download.href = curFileUrl + '&download=1';
    download.download = curFile.name || '';
  } else {
    download.removeAttribute('href');
  }
  const revCanvas = document.getElementById('reviewCanvas');
  const revVideo = document.getElementById('reviewVideo');
  const hintEl = document.getElementById('reviewCanvasHint');
  if (isVidTrack) {
    revCanvas?.classList.add('hidden');
    revVideo.classList.toggle('hidden', !curFileUrl);
    if (hintEl) hintEl.textContent = curFile ? `🎬 ${curFile.name}` : '尚未上传视频';
    if (revVideo && revVideo.getAttribute('data-src') !== curFileUrl) {
      revVideo.setAttribute('data-src', curFileUrl);
      if (curFileUrl) { revVideo.src = curFileUrl; revVideo.load(); }
      else { revVideo.removeAttribute('src'); revVideo.load(); }
    }
    if (revVideo) {
      revVideo.onerror = () => {
        if (hintEl && curFileUrl) hintEl.textContent = `⚠ 视频编码暂不支持网页直播（如 H.265/MOV），请转 H.264 MP4 或在共享盘直接播放`;
      };
    }
  } else {
    revCanvas.classList.toggle('hidden', !curFileUrl);
    revVideo?.classList.add('hidden');
    if (revVideo) { revVideo.pause(); }
    if (hintEl) hintEl.textContent = '按住鼠标左键可直接画红圈批注';
  }
  const canStageMedia = canUp && meta.queue === 'production' && viewingVersion === null;
  const emptyMedia = document.getElementById('reviewMediaEmpty');
  emptyMedia.classList.toggle('hidden', Boolean(curFileUrl));
  emptyMedia.innerHTML = canStageMedia
    ? `<span>拖拽${isVidTrack ? '视频' : '图片'}到此处</span><button type="button" id="pickEmptyMedia" title="选择文件" aria-label="选择文件">${filePickerIcon}</button>`
    : `尚未上传${isVidTrack ? '视频' : '图片'}`;
  hintEl.classList.toggle('hidden', !curFileUrl);
  document.getElementById('btnDragOriginal').classList.toggle('hidden', isVidTrack || !curFileUrl);
  document.getElementById('btnZoomReview')?.classList.toggle('hidden', isVidTrack || !curFile);
  document.getElementById('btnUndoDraw')?.classList.toggle('hidden', !isAdmin() || isVidTrack || !curFileUrl || viewingVersion !== null);
  document.getElementById('btnClearDraw')?.classList.toggle('hidden', !isAdmin() || isVidTrack || !curFileUrl || viewingVersion !== null);
  document.getElementById('btnDeleteCurFile')?.classList.toggle('hidden', !isAdmin() || !curFile || viewingVersion !== null);

  if (document.getElementById('btnZoomReview')) document.getElementById('btnZoomReview').onclick = () => {
    if (!curFile) return;
    const src = curFileUrl || revCanvas.toDataURL();
    document.getElementById('clickImgEl').src = src;
    document.getElementById('clickImgModal').classList.remove('hidden');
  };
  document.getElementById('btnDeleteCurFile').onclick = async () => {
    if (!isAdmin() || !cell.files.length || viewingVersion !== null) return;
    const removed = cell.files.splice(activeFileIndex, 1)[0];
    activeFileIndex = Math.max(0, Math.min(activeFileIndex, cell.files.length - 1));
    if (cell.files.length === 0) cell.status = 'todo';
    await pushState({ title: '已删除文件', body: `${shot.id} 已移除 ${removed?.name || '文件'}` });
  };

  const panel = document.getElementById('dwActionPanel');
  const vfxStage = getActiveVfxStage(shot);
  const directApproval = canRev && trackKey !== 'vfx' && !handedOff
    && (trackKey !== 'video' || vfxStage === 'done')
    && (meta.queue === 'production' || cell.status === 'locked');
  const vfxRecovery = trackKey === 'vfx' && shot.hasVfx && stageKey === 'draft' && vfxStage === 'done'
    && (!getAssignee(shot, 'video') || shot.stages[getActiveStageKey(shot)]?.video?.status === 'locked');
  const vfxApproval = trackKey === 'vfx' && canRev && (vfxRecovery || (selectedTask.vfxApprovalRequested && vfxStage === stageKey));
  if (handedOff) {
    panel.textContent = '已交接至下一环节';
  } else if (meta.queue === 'production' && !vfxApproval) {
    panel.innerHTML = !canUp ? `<div style="text-align:center;color:var(--muted);">🔒 当前账号无权上传此任务</div>` : `
      <div class="media-upload-controls">
        ${curFileUrl && canStageMedia ? `<button type="button" id="pickPresentMedia" title="选择文件" aria-label="选择文件">${filePickerIcon}</button>` : ''}
        <input id="fileInput" type="file" ${isVidTrack ? 'accept="video/*"' : 'multiple accept="image/*"'} class="hidden" />
        ${stagedFiles.length ? `<span>已选 ${stagedFiles.length} 个文件</span>` : ''}
      </div>
      ${stagedFiles.length ? `<button id="btnClearStaged" style="color:#f87171;">🗑 清空已选文件</button>` : ''}
      <textarea id="dwSubmitNote" rows="2" placeholder="提交说明（可选）..."></textarea>
      <button id="btnDoSubmit" class="btn-primary">上传到共享盘并推送给 ${escapeHtml(reviewer)}</button>
    `;
    if (canUp) {
      const fi = document.getElementById('fileInput');
      const picker = document.getElementById(curFileUrl ? 'pickPresentMedia' : 'pickEmptyMedia');
      if (picker) picker.onclick = () => fi.click();
      fi.onchange = () => stageReviewMedia(fi.files);
      document.getElementById('btnClearStaged')?.addEventListener('click', () => { stagedFiles = []; renderDrawer(); });
      const submitButton = document.getElementById('btnDoSubmit');
      const originalStatus = cell.status;
      submitButton.disabled = submitting;
      submitButton.onclick = async () => {
        if (submitting || !canSubmitMedia(getCurrentUser(), getSelectedShot(), stageKey, trackKey)) return;
        if (!isAdmin() && !stagedFiles.length) return showToast('请选择文件', '上传后才能推送审核');
        submitting = true;
        submitButton.disabled = true;
        const task = selectedTask;
        const files = stagedFiles.slice();
        const actor = currentRole;
        const note = document.getElementById('dwSubmitNote').value.trim();
        const nextVer = (cell.version || 0) + 1;
        let uploadedFiles = [{ name: trackKey === 'image' ? `${shot.id}_1.png` : `${shot.id}.mp4`, strokes: [] }];
        let histFiles = uploadedFiles;
        let baselineRec = null;
        try {
          let submitted = false;
          if (files.length) {
            const fd = new FormData();
            fd.append('note', note);
            fd.append('shotId', shot.id); fd.append('stageKey', stageKey); fd.append('trackKey', trackKey);
            fd.append('episode', task.episode); fd.append('nextVersion', String(nextVer));
            files.forEach(f => fd.append('files', f));
            const result = await fetchJSON('/api/upload', { method: 'POST', body: fd });
            if (!result.ok) throw new Error(result.error || '共享盘写入失败');
            submitted = result.submitted;
            if (submitted && (db._rev || 0) < result.rev) acceptState(await fetchJSON('/api/state'));
            uploadedFiles = result.files;
            histFiles = result.historyFiles || result.files;
            baselineRec = result.baselineRecord || null;
          }

          if (submitted) {
            if (selectedTask === task) { stagedFiles = []; viewingVersion = null; renderDrawer(); }
          } else {
            if (!isAdmin()) throw new Error('请升级主机后再提交');
            const currentShot = findShot(shot.id, task.episode);
            const currentCell = currentShot && getCell(currentShot, stageKey, trackKey);
            if (!currentCell || currentRole !== actor
              || (currentCell.version || 0) !== nextVer - 1 || currentCell.status !== originalStatus) {
              throw new Error('任务状态已变更，请刷新后重新提交');
            }
            currentCell.version = nextVer;
            if (trackKey === 'image') currentCell.escalatedFromVideo = false;
            currentCell.files = uploadedFiles;
            if (!Array.isArray(currentCell.versions)) currentCell.versions = [];
            if (baselineRec) currentCell.versions.push(baselineRec);
            currentCell.versions.push({ version: nextVer, label: `V${nextVer}`, time: nowTimeBJ(), user: actor, files: histFiles });
            const message = note || `已归档 ${uploadedFiles.map(x => x.name).join(', ')}`;
            currentCell.latestComment = message;
            currentCell.latestImages = [];
            const submittedStatus = originalStatus === 'upscale_1080' ? 'pending_1080' : 'pending';
            recordStatusChange(currentCell, submittedStatus, { user: actor, action: `提交 V${nextVer}`, version: nextVer, comment: message });
            if (selectedTask === task) { stagedFiles = []; viewingVersion = null; }
            const saved = await pushState();
            if (!saved) return;
          }

          const localDir = (localStorage.getItem('reelsync_local_img_dir') || '').trim();
          if (files.length && trackKey === 'image' && localDir && window.reelDesktop?.saveLocalBackup) {
            try {
              const stageLabel = STAGES.find(x => x.key === stageKey)?.label || '初稿';
              let count = 0;
              // 逐个编码，避免整批文件同时进入渲染进程和 IPC。
              for (const [index, file] of files.entries()) {
                const dataUrl = await new Promise((resolve, reject) => {
                  const reader = new FileReader();
                  reader.onload = () => resolve(reader.result);
                  reader.onerror = () => reject(reader.error);
                  reader.onabort = () => reject(new Error('文件读取中断'));
                  reader.readAsDataURL(file);
                });
                const backup = await window.reelDesktop.saveLocalBackup({ localDir, makerName: actor, stageLabel, shotId: shot.id, files: [{ name: file.name, dataUrl }], offset: index });
                if (!backup?.ok) throw new Error(backup?.error || '无法写入备份目录');
                count += backup.count;
              }
              showToast('本地备份成功', `已同步保存 ${count} 张原图到 ${localDir}`);
            } catch (err) { showToast('本地备份失败', err.message); }
          }
        } catch (err) {
          showToast('上传失败', err.message);
        } finally {
          submitting = false;
          const button = document.getElementById('btnDoSubmit');
          if (button) button.disabled = false;
        }
      };
    }
  } else if (vfxApproval || (meta.queue === 'review' && cell.status !== 'wait_confirm')) {
    const showVfxMaker = trackKey === 'vfx' && stageKey === 'draft';
    panel.innerHTML = !canRev ? `<div style="text-align:center;color:#fbbf24;">⏳ 等待 ${escapeHtml(reviewer)} 审核</div>` : `
      <div id="reviewCommentComposer" class="review-comment-composer">
        <textarea id="dwCommentInput" rows="2" placeholder="填写审核意见，可粘贴或拖入图片..."></textarea>
        <button id="btnAddCmtImg" type="button" title="附上意见图片" aria-label="附上意见图片">${attachmentIcon}</button>
        <input id="cmtImgInput" type="file" multiple accept="image/*" class="hidden" />
      </div>
      <label style="color:#f87171;"><input id="chkPushLy" type="checkbox" /> 推送拍屏</label>
      ${renderThumbStrip(commentImages)}
      <div class="grid-2"><button id="btnReject" class="btn-danger">打回返修（→ ${escapeHtml(assigneeLabel(assignee))}）</button><button id="btnApprove" class="btn-success">审核通过</button></div>
      ${trackKey === 'video' ? `<div id="drawerReworkChoices" class="drawer-rework-choices hidden" role="group" aria-label="返修范围">
        <button type="button" id="btnReworkVideoOnly">仅视频返修</button>
        <button type="button" id="btnReworkWithImage">同时返给图片（氛围帧）</button>
      </div>` : ''}
    `;
    if (canRev) {
      const task = selectedTask;
      const input = document.getElementById('dwCommentInput');
      const pushLy = document.getElementById('chkPushLy');
      pushLy.checked = Boolean(task.pushLy);
      pushLy.onchange = () => { task.pushLy = pushLy.checked; };
      const reject = document.getElementById('btnReject');
      if (vfxRecovery) reject.classList.add('hidden');
      const approve = document.getElementById('btnApprove');
      if (showVfxMaker) approve.textContent = '审核通过 ▸';
      if (vfxRecovery) approve.textContent = '推送混制';
      reject.disabled = approve.disabled = Boolean(task.pendingCommentUploads || drawerReworkTask === task || task.vfxSaving);
      input.value = window._draftCommentText || '';
      input.oninput = () => { window._draftCommentText = input.value; };
      const uploadCmtFile = async (file) => {
        if (!file || drawerReworkTask === task) return;
        task.pendingCommentUploads = (task.pendingCommentUploads || 0) + 1;
        reject.disabled = approve.disabled = true;
        for (const button of document.querySelectorAll('#drawerReworkChoices button')) button.disabled = true;
        try {
          const url = await uploadCommentImage(file);
          if (selectedTask === task) commentImages.push(url);
        } catch (err) {
          showToast('参考图上传失败', err.message);
        } finally {
          task.pendingCommentUploads--;
          if (selectedTask === task) renderDrawer();
        }
      };
      document.getElementById('btnAddCmtImg').onclick = () => document.getElementById('cmtImgInput').click();
      document.getElementById('cmtImgInput').onchange = (event) => Array.from(event.target.files).forEach(uploadCmtFile);
      input.onpaste = (event) => Array.from(event.clipboardData?.items || []).filter(item => item.type.startsWith('image/')).forEach(item => uploadCmtFile(item.getAsFile()));
      const composer = document.getElementById('reviewCommentComposer');
      composer.ondragover = event => event.preventDefault();
      composer.ondrop = event => {
        event.preventDefault();
        for (const file of event.dataTransfer.files) if (file.type.startsWith('image/')) void uploadCmtFile(file);
      };
      const approveReview = async maker => {
        const msg = document.getElementById('dwCommentInput').value.trim();
        if (trackKey === 'vfx') {
          if (task.vfxSaving || task.pendingCommentUploads) return;
          task.vfxSaving = true;
          reject.disabled = approve.disabled = true;
          try {
            const result = await writeReview('/api/reviews/vfx-approve', {
              uid: shot.uid, stage: stageKey, maker, comment: msg, images: [...commentImages], pushLy: pushLy.checked
            });
            if (result && selectedTask === task) {
              closeDrawer();
              showToast('已推送混制', maker || shot.id);
            }
          } finally {
            task.vfxSaving = false;
            if (selectedTask === task) renderDrawer();
          }
          return;
        }
        const imgs = [...commentImages]; commentImages = [];
        window._draftCommentText = '';
        if (pushLy.checked) { shot.ly.animFixState = 'needs_fix'; shot.ly.animFixNote = msg || '动画需修改'; }
        cell.latestComment = `${reviewer}：${msg || '通过'}`; cell.latestImages = imgs;
        recordReviewStatus(shot, stageKey, trackKey, 'approved', { action: '审核通过', comment: msg || '通过', images: imgs });
        if (trackKey === 'image' && shot.stages[stageKey].video.status === 'locked'
          && getActiveVfxStage(shot) === 'done') shot.stages[stageKey].video.status = 'todo';
        else if (trackKey === 'video') closeDrawer();
        await pushState();
      };
      const rejectReview = withImage => submitDrawerRework(task, cell, input.value, '打回返修', {
        images: [...commentImages], pushLy: pushLy.checked, withImage
      });
      const choices = document.getElementById('drawerReworkChoices');
      if (choices) {
        reject.setAttribute('aria-controls', choices.id);
        reject.setAttribute('aria-expanded', 'false');
        reject.onclick = () => {
          const expanded = choices.classList.toggle('hidden') === false;
          reject.setAttribute('aria-expanded', expanded);
        };
        document.getElementById('btnReworkVideoOnly').onclick = () => rejectReview(false);
        document.getElementById('btnReworkWithImage').onclick = () => rejectReview(true);
      } else {
        reject.onclick = () => rejectReview(false);
      }
      approve.onclick = event => {
        if (showVfxMaker) openVfxRecipients(event, shot, approveReview);
        else approveReview();
      };
    }
  } else if (cell.status === 'wait_confirm') {
    panel.innerHTML = !canRev ? `<div style="text-align:center;color:#22d3ee;">⏳ 待 ${escapeHtml(reviewer)} 确认是否需要返修</div>` : `
      <textarea id="dwConfirmNote" rows="2" placeholder="补充意见（选填）..."></textarea>
      <div class="grid-2"><button id="btnConfirmRework" class="btn-danger">确认返修（→ ${escapeHtml(assigneeLabel(assignee))}）</button><button id="btnDismissRework" class="btn-success">无需返修</button></div>
    `;
    if (canRev) {
      bindDrawerRework('btnConfirmRework', 'dwConfirmNote', cell, '确认返修');
      document.getElementById('btnDismissRework').onclick = async () => {
        if (!canReviewTrack(trackKey)) return;
        cell.escalatedFromVideo = false;
        recordReviewStatus(shot, stageKey, trackKey, 'approved', { action: '无需返修' });
        await pushState();
      };
    }
  } else if (cell.status === 'approved' && canRev) {
    panel.innerHTML = `
      <div style="color:#34d399;font-weight:600;">✅ ${meta.label}（审核人可随时撤回继续返修）：</div>
      <textarea id="dwReopenNote" rows="2" placeholder="填写新意见..."></textarea>
      <button id="btnReopen" class="btn-danger">↩ 撤回通过并继续返修（→ ${escapeHtml(assigneeLabel(assignee))}）</button>
    `;
    bindDrawerRework('btnReopen', 'dwReopenNote', cell, '撤回通过·继续返修');
  } else {
    panel.innerHTML = `<div style="text-align:center;color:var(--muted);">${meta.label}</div>`;
  }

  if (directApproval) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn-success';
    button.textContent = '直接通过';
    button.onclick = async () => {
      if (!canReviewTrack(trackKey)) return;
      button.disabled = true;
      cell.latestComment = '通过';
      cell.latestImages = [];
      if (!recordReviewStatus(shot, stageKey, trackKey, 'approved', { action: '直接通过', comment: '通过' })) return;
      if (trackKey === 'image' && shot.stages[stageKey].video.status === 'locked' && vfxStage === 'done') {
        shot.stages[stageKey].video.status = 'todo';
      }
      await pushState();
    };
    panel.append(button);
  }

  if (cell.status !== 'locked' && (trackKey === 'vfx' || stageKey === 'director' || !isHandedOff(shot, stageKey))) {
    appendResetActions(panel, trackKey, [{ uid: shot.uid, stage: stageKey }], cell.status);
  }

  if (trackKey === 'image' && stageKey === 'draft') prependPrecheckActions(panel, shot);
  setHistoryDefault(shot, stageKey, trackKey, handedOff);
  renderReviewHistory(shot, stageKey, trackKey);
  drawReviewCanvas();
}

function setHistoryDefault(shot, stage, track, handedOff) {
  const history = document.getElementById('dwHistoryDetails');
  const checking = drawerMode === 'ly' || (track === 'image' && stage === 'draft' && shot.stages.draft.image.status === 'todo');
  const status = checking ? shot.precheck?.status : null;
  const key = JSON.stringify([shot.uid || shot.id, drawerMode, stage, track, handedOff, status]);
  if (history.dataset.key === key) return;
  history.dataset.key = key;
  history.querySelector('summary').textContent = checking && status === 'started'
    ? '拍屏检查意见与流转记录' : '意见与流转记录';
  history.open = !handedOff && status !== 'started';
}

function reviewRecordTime(entry) {
  if (Number.isFinite(entry.recordedAt)) return entry.recordedAt;
  const time = entry.time || '';
  // Older dated records were stored in Beijing local time; some client records have no date.
  const local = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?$/.test(time);
  return Date.parse(local ? time.replace(' ', 'T') + '+08:00' : time) || 0;
}

function renderReviewHistory(shot, stage, track, precheckOnly = false) {
  const list = document.getElementById('dwHistoryList');
  const assignments = (shot.assignmentHistory || []).filter(entry => !entry.track || entry.track === track).map(entry => ({ entry, assignment: true }));
  const legacy = track === 'vfx' ? shot.vfx?.director : null;
  if (legacy) {
    for (const entry of legacy.history || []) assignments.push({ source: 'director', entry });
  }
  const checks = track === 'image' && stage === 'draft' ? (shot.precheck?.history || []).map(entry => ({
    source: stage, precheck: true,
    entry: { ...entry, action: '制作前拍屏检查 · ' + (entry.status === 'rework' ? '返修' : '开始制作') }
  })) : [];
  const records = (precheckOnly ? checks : checks.concat(assignments, getReviewLineage(shot, stage, track).flatMap(({ stage: source, cell }) => {
    let submittedVersion = null;
    return (cell.history || []).flatMap(entry => {
      const submitted = entry.action?.match(/^提交 V(\d+)$/);
      if (submitted) submittedVersion = Number(submitted[1]);
      const version = entry.version == null ? submittedVersion : Number(entry.version);
      if (viewingVersion !== null && source === stage && version !== null && version !== viewingVersion) return [];
      return [{ source, entry }];
    });
  }))).reverse()
    .sort((a, b) => reviewRecordTime(b.entry) - reviewRecordTime(a.entry));
  const latest = records.find(record => !record.assignment && (record.entry.clearedReview || isReviewOpinion(record.entry)));
  const ordered = latest ? [latest, ...records.filter(record => record !== latest)] : records;
  const approved = getCell(shot, stage, track).status === 'approved' || (track !== 'vfx' && isHandedOff(shot, stage));
  const reviews = ordered.map(record => {
    const { source, entry, assignment } = record;
    if (assignment) return `<article class="review-record">
      <div class="review-record-body">${Object.hasOwn(entry, 'vfxMaker') ? '推送混制：' + makerCredit(entry.assignee, entry.vfxMaker) : escapeHtml(trackLabels[entry.track]) + '制作人员变更为：' + escapeHtml(assigneeLabel(entry.assignee))}</div>
      <footer class="review-record-meta">${escapeHtml(entry.user)} · ${escapeHtml(entry.time)}</footer>
    </article>`;
    const from = getStatusMeta(entry.fromStatus, source), to = getStatusMeta(entry.toStatus, source);
    const transition = entry.fromStatus && entry.toStatus;
    const comment = reviewRecordComment(entry);
    const author = getUsers().find(user => user.id === entry.authorId);
    const editable = !record.precheck && isAdmin() && !(track === 'vfx' && source === 'director') && (comment || entry.images?.length) && canEditReview(getCurrentUser(), author);
    const editing = editable && reviewEdit?.id === entry.id && reviewEdit.source === source;
    return `<article class="review-record${record === latest && !entry.clearedReview && !approved ? ' review-record-highlight' : ''}">
      ${editing ? `<form class="review-edit-form"><div class="review-comment-composer">
        <textarea aria-label="意见正文" maxlength="8000">${escapeHtml(reviewEdit.text)}</textarea>
        <button type="button" data-choose-review-image title="附上意见图片" aria-label="附上意见图片">${attachmentIcon}</button>
        <input type="file" accept="image/*" multiple class="hidden" />
      </div><div data-review-edit-images></div><div><button type="submit" class="btn-primary">保存</button> <button type="button" data-clear-review>清空意见及附图</button> <button type="button" data-cancel-review>取消</button></div></form>`
        : `<div class="review-record-main">${comment ? `<div class="review-record-body">${escapeHtml(comment)}</div>` : ''}
          ${editable ? `<button type="button" data-edit-review="${escapeHtml(entry.id)}" data-review-stage="${source}" title="编辑意见" aria-label="编辑意见"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m4 16-1 5 5-1L20 8l-4-4L4 16z"/></svg></button>` : ''}</div>`}
      ${editing ? '' : renderThumbStrip(entry.images)}
      <footer class="review-record-meta">
        <span class="review-record-transition">${transition ? `<span class="${from.cls}">${from.label}</span> → <span class="${to.cls}">${to.label}</span>` : ''}</span>
        <span class="review-record-byline">${source !== stage ? STAGES.find(item => item.key === source).label + ' · ' : ''}${escapeHtml(author?.name || entry.user)} · ${escapeHtml(historyActionLabel(entry.action, source))} · ${escapeHtml(entry.time)}${entry.editedAt ? ' · 已编辑' : ''}</span>
      </footer>
    </article>`;
  }).join('');
  list.innerHTML = reviews || '暂无记录';
  list.onclick = event => {
    const button = event.target.closest('[data-edit-review],[data-cancel-review]');
    if (!button) return;
    const record = records.find(({ source, entry, assignment }) =>
      !assignment && source === button.dataset.reviewStage && entry.id === button.dataset.editReview);
    const entry = record?.entry;
    reviewEdit = entry ? {
      id: entry.id, source: record.source, text: reviewRecordComment(entry),
      images: [...(entry.images || [])], uploading: 0
    } : null;
    renderReviewHistory(shot, stage, track);
    list.querySelector('textarea')?.focus();
  };
  const form = list.querySelector('form');
  if (form) {
    const input = form.querySelector('textarea');
    const file = form.querySelector('input[type=file]');
    const draft = reviewEdit;
    const images = form.querySelector('[data-review-edit-images]');
    const submit = form.querySelector('button[type=submit]');
    function showImages() {
      images.innerHTML = draft.images.map((url, index) => `<div class="review-edit-image">${renderThumbStrip([url])}
        <button type="button" data-remove-review-image="${index}" aria-label="移除附图" title="移除附图">×</button></div>`).join('');
      submit.disabled = Boolean(draft.uploading);
    }
    form.querySelector('[data-clear-review]').onclick = () => {
      input.value = draft.text = '';
      draft.images = [];
      showImages();
    };
    images.onclick = event => {
      if (!event.target.matches('[data-remove-review-image]')) return;
      draft.images.splice(Number(event.target.dataset.removeReviewImage), 1);
      showImages();
    };
    async function addImages(files) {
      const accepted = [...files].filter(item => item.type.startsWith('image/'));
      if (!accepted.length) return;
      draft.uploading++;
      showImages();
      try {
        for (const item of accepted) {
          if (reviewEdit !== draft) break;
          draft.images.push(await uploadCommentImage(item));
        }
      } catch (error) { showToast('附图上传失败', error.message); }
      finally {
        draft.uploading--;
        if (reviewEdit === draft && selectedTask) renderDrawer();
      }
    }
    form.querySelector('[data-choose-review-image]').onclick = () => file.click();
    file.onchange = () => { void addImages(file.files); file.value = ''; };
    form.onpaste = event => void addImages(event.clipboardData.files);
    form.ondragover = event => event.preventDefault();
    form.ondrop = event => { event.preventDefault(); void addImages(event.dataTransfer.files); };
    input.oninput = () => { draft.text = input.value; };
    showImages();
    form.onsubmit = async event => {
      event.preventDefault();
      if (draft.uploading) return;
      submit.disabled = true;
      const result = await writeReview('/api/reviews/comment', {
        uid: shot.uid, stage: draft.source, track, id: draft.id, comment: input.value, images: draft.images
      });
      if (result && reviewEdit === draft) {
        reviewEdit = null;
        if (selectedTask) renderDrawer();
      } else submit.disabled = false;
    };
  }
}

window.toggleDeferred = (shotId, id) => { if (!isAdmin()) return; const s = findShot(shotId); const d = s.deferredIssues.find(x => x.id === id); if (d) d.resolved = !d.resolved; pushState(); };
window.markLyFixed = (id) => { if (!isAdmin()) return; findShot(id).ly.animFixState = 'wait_img_reviewer'; pushState(); };
window.decideLy = (id, needImg) => {
  if (!isAdmin()) return;
  const s = findShot(id), ak = getActiveStageKey(s); s.ly.animFixState = 'none';
  if (needImg) recordReviewStatus(s, ak === 'done' ? 'director' : ak, 'image', 'rework', { action: '拍屏后需改图', allowSame: true });
  pushState(needImg ? null : { title: '拍屏无需改图', body: id });
};

// ==================== 7. Excel 式单元格多选 & Ctrl+C / Ctrl+V & 右键多选删除 ====================
function isCellSelected(col, shotId) { return selCol === col && selShots.has(shotId); }
function syncSelClasses() {
  for (const cell of document.querySelectorAll('#masterTableBody td[data-shot]')) {
    const field = cell.dataset.col || cell.dataset.batchField;
    cell.classList.toggle('cell-selected', isCellSelected(field, cell.dataset.shot));
  }
}
function clearCellSelection() {
  selCol = null;
  selShots = new Set();
  rightDrag = null;
  isDraggingSel = false;
  dragAnchorIdx = -1;
  syncSelClasses();
  document.getElementById('makerPickerMenu').classList.add('hidden');
  document.getElementById('shotContextMenu').classList.add('hidden');
}
window.onCellMouseDown = (e, col, shotId) => {
  if (e.button !== 0) return;
  if (!isAdmin() || ['SELECT', 'BUTTON', 'TEXTAREA', 'INPUT'].includes(e.target.tagName)) return;
  const shots = getVisibleShots();
  const idx = shots.findIndex(s => s.id === shotId);
  if (e.shiftKey && selCol === col && dragAnchorIdx >= 0 && idx >= 0) {
    const [a, b] = [Math.min(dragAnchorIdx, idx), Math.max(dragAnchorIdx, idx)];
    selShots = new Set(shots.slice(a, b + 1).map(s => s.id));
  } else if ((e.ctrlKey || e.metaKey) && shotId !== '__NEW__') {
    if (selCol !== col) { selCol = col; selShots = new Set(); }
    if (selShots.has(shotId)) selShots.delete(shotId); else selShots.add(shotId);
    dragAnchorIdx = idx;
  } else {
    selCol = col; selShots = new Set([shotId]); dragAnchorIdx = idx; isDraggingSel = shotId !== '__NEW__';
  }
  syncSelClasses();
};
window.onCellMouseEnter = (col, shotId) => {
  if (!isDraggingSel || selCol !== col || dragAnchorIdx < 0 || shotId === '__NEW__') return;
  const shots = getVisibleShots();
  const idx = shots.findIndex(s => s.id === shotId);
  const [a, b] = [Math.min(dragAnchorIdx, idx), Math.max(dragAnchorIdx, idx)];
  selShots = new Set(shots.slice(a, b + 1).map(s => s.id));
  syncSelClasses();
};
window.addEventListener('mouseup', () => { isDraggingSel = false; });

function hasEditableSelection() {
  return ['id', 'imgAssignee', 'vidAssignee', 'vfxAssignee', 'vfx'].includes(selCol) && selShots.size > 0;
}
function applyPaste(values) {
  if (!isAdmin() || !hasEditableSelection() || !values.length) return;
  const setVal = (shot, raw) => {
    if (selCol === 'vfx') shot.hasVfx = ['是', '1', 'true', 'y', '特效', '有'].includes(raw.toLowerCase());
    else if (selCol === 'id') { shot.id = raw; shot.ly.folder = raw; }
    else if (canAssignMaker(shot, selCol)) shot[selCol] = raw;
  };
  if (selCol === 'id' && selShots.has('__NEW__')) {
    values.forEach(raw => {
      const id = raw.split(/\t|,/)[0].trim();
      if (id && !getEpShots().some(s => s.id === id)) db.shots.push({ id, episode: getActiveEpisode(), note: '', hasVfx: false, imgAssignee: '', vfxAssignee: null, vidAssignee: '', ly: { folder: id, frames: [], totalFrames: 48, markedFrames: [], animFixState: 'none', animFixNote: '' }, vfx: createEmptyVfx(), stages: createEmptyStages() });
    });
    pushState(); return;
  }
  if (values.length > 1 && selShots.size === 1) {
    const epShots = getVisibleShots();
    const startIdx = epShots.findIndex(s => s.id === Array.from(selShots)[0]);
    if (startIdx < 0) return;
    values.forEach((raw, off) => {
      if (startIdx + off < epShots.length) setVal(epShots[startIdx + off], raw);
      else if (selCol === 'id' && !getEpShots().some(s => s.id === raw)) db.shots.push({ id: raw, episode: getActiveEpisode(), note: '', hasVfx: false, imgAssignee: '', vfxAssignee: null, vidAssignee: '', ly: { folder: raw, frames: [], totalFrames: 48, markedFrames: [], animFixState: 'none', animFixNote: '' }, vfx: createEmptyVfx(), stages: createEmptyStages() });
    });
    pushState(); return;
  }
  getEpShots().filter(s => selShots.has(s.id)).forEach((s, i) => setVal(s, values.length === 1 ? values[0] : values[i % values.length]));
  pushState();
}

document.addEventListener('keydown', (e) => {
  if (!isAdmin() || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && hasEditableSelection()) {
    internalClip = getEpShots().filter(s => selShots.has(s.id)).map(s => selCol === 'vfx' ? (s.hasVfx ? '是' : '否') : s[selCol]);
    navigator.clipboard?.writeText(internalClip.join('\n')).catch(() => {});
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v' && hasEditableSelection() && internalClip.length) {
    setTimeout(() => { if (!window._sysPaste) applyPaste(internalClip); window._sysPaste = false; }, 20);
  }
});
document.addEventListener('paste', (e) => {
  if (!isAdmin() || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) || !hasEditableSelection()) return;
  const text = e.clipboardData?.getData('text/plain');
  if (text) { e.preventDefault(); window._sysPaste = true; applyPaste(text.split(/\r?\n/).map(x => x.trim()).filter(Boolean)); }
});

function openShotContextMenu(e, shots) {
  if (!isAdmin()) return;
  ctxTargetShots = shots.map(shot => shot.id);
  const m = document.getElementById('shotContextMenu');
  document.getElementById('ctxDeleteLabel').textContent = `删除选中的 ${ctxTargetShots.length} 个镜头`;
  document.getElementById('btnCtxRenameShot').classList.toggle('hidden', ctxTargetShots.length !== 1);
  addVfxApproval(m, shots);
  showReviewMenu(e, m);
}
const renameShotDialog = document.getElementById('renameShotDialog');
const renameShotNumber = document.getElementById('renameShotNumber');
let renameTarget = null;

document.getElementById('btnCtxRenameShot').onclick = () => {
  if (!isAdmin() || ctxTargetShots.length !== 1) return;
  const episode = getActiveEpisode();
  const shot = findShot(ctxTargetShots[0], episode);
  if (!shot) return;
  const parts = shot.id.match(/^(.*?)([0-9]+)([^0-9]*)$/);
  if (!parts) return showToast('无法重命名镜头', '镜头号中没有可修改的数字编号');
  const [, prefix, number, suffix] = parts;
  renameTarget = { episode, id: shot.id, uid: shot.uid, prefix, width: number.length, suffix };
  document.getElementById('renameShotPrefix').textContent = prefix;
  document.getElementById('renameShotSuffix').textContent = suffix;
  renameShotNumber.value = number;
  renameShotNumber.setCustomValidity('');
  renameShotDialog.showModal();
  renameShotNumber.select();
};
document.getElementById('btnCancelRenameShot').onclick = () => renameShotDialog.close();
renameShotNumber.oninput = () => renameShotNumber.setCustomValidity('');
document.getElementById('renameShotForm').onsubmit = async event => {
  event.preventDefault();
  if (!isAdmin() || !renameTarget) return;
  const { episode, id, uid, prefix, width, suffix } = renameTarget;
  const shot = findShot(id, episode);
  if (!shot || shot.uid !== uid) {
    renameShotDialog.close();
    return showToast('无法重命名镜头', '镜头已更新，请重新选择');
  }
  const newId = prefix + renameShotNumber.value.padStart(width, '0') + suffix;
  if (newId === id) return renameShotDialog.close();
  if (getEpShots(episode).some(other => other.id.toLowerCase() === newId.toLowerCase())) {
    renameShotNumber.setCustomValidity('当前集数已存在该镜头号');
    return renameShotNumber.reportValidity();
  }
  shot.id = newId;
  if (shot.ly.folder === id && !shot.ly.frames.length) shot.ly.folder = newId;
  if (selectedTask?.episode === episode && selectedTask.shotId === id) closeDrawer();
  clearCellSelection();
  renameShotDialog.close();
  if (await pushState()) showToast('镜头已重命名', id + ' → ' + newId);
};

document.getElementById('btnCtxDeleteShots').onclick = () => {
  if (!isAdmin()) return;
  const del = new Set(ctxTargetShots);
  const selected = new Set(getEpShots());
  db.shots = db.shots.filter(s => !selected.has(s) || !del.has(s.id));
  clearCellSelection();
  pushState();
};
document.addEventListener('click', () => document.getElementById('shotContextMenu').classList.add('hidden'));

// ==================== 8. 独立待办浮窗 & 目录与权限管理 ====================
function renderTodoFloat(target) {
  const items = [];
  const shots = IS_TODO_ONLY || target?.openTodo ? db.shots : db.shots.filter(shot => !hasShotFilters() || ((shot.episode || db.config.episode) === getActiveEpisode() && (!episodeStage || hasReviewStageStarted(shot, episodeStage)) && matchesShotFilters(shot)));
  shots.forEach(s => {
    const episode = s.episode || db.config.episode || 'EP401';
    const ak = getActiveStageKey(s);
    if (s.ly.animFixState === 'wait_img_reviewer' && hasPerm('imgReview')) items.push({ shotId: s.id, episode, type: 'ly', label: '🟠 拍屏待图审确认', sub: s.ly.animFixNote });
    const addTask = (sk, tk, label) => {
      const cell = getCell(s, sk, tk);
      const { label: statusLabel, queue } = getStatusMeta(cell.status, sk);
      const maker = getAssignee(s, tk);
      const needsProduction = queue === 'production' && maker && maker === currentRole && canSubmitMedia(getCurrentUser(), s, sk, tk);
      const needsReview = queue === 'review' && canReviewTrack(tk);
      if (!needsProduction && !needsReview) return;
      items.push({ shotId: s.id, episode, sk, tk, credit: tk === 'video' && s.hasVfx ? s.vfxAssignee : null, label: `${label}（${statusLabel}）`, sub: [`制作：${assigneeLabel(maker)}`, latestReviewComment(cell)].filter(Boolean).join(' · ') });
    };
    const vk = getActiveVfxStage(s);
    if (vk !== 'done') addTask(vk, 'vfx', '✨ 特效');
    if (ak !== 'done') {
      addTask(ak, 'image', '🖼 图片');
      if (vk === 'done') addTask(ak, 'video', '🎬 视频');
    }
  });
  document.getElementById('todoFloatBadge').textContent = items.length;
  document.getElementById('todoFloatRole').textContent = `(${currentRole})`;
  document.getElementById('todoFloatBody').innerHTML = items.length === 0 ? `<div style="text-align:center;color:var(--muted);padding:16px;">🎉 暂无待办</div>` : items.map(it => `<div class="sub-card" onclick="handleTodoClick(${inlineArg(it.shotId)},${inlineArg(it.type || 'task')},${inlineArg(it.sk || '')},${inlineArg(it.tk || '')},${inlineArg(it.episode)})"><div style="display:flex;justify-content:space-between;font-weight:600;"><span class="mono">${escapeHtml(it.shotId)}</span><span>${escapeHtml(it.label)}</span></div><div style="font-size:11px;color:var(--muted);margin-top:2px;">${escapeHtml(it.sub)}${it.credit ? `<small class="vfx-credit">特效：${escapeHtml(it.credit)}</small>` : ''}</div></div>`).join('');
  if (!target?.shotUid) return;
  const shot = db.shots.find(s => s.uid === target.shotUid);
  if (!shot) return;
  const matches = it => it.shotId === shot.id && it.episode === (shot.episode || db.config.episode || 'EP401');
  let index = items.findIndex(it => matches(it) && (target.kind === 'ly'
    ? it.type === 'ly' : it.tk === target.track && (!target.stage || it.sk === target.stage)));
  if (index < 0) index = items.findIndex(matches);
  const row = document.getElementById('todoFloatBody').children[index];
  if (row) {
    row.style.outline = '2px solid var(--primary)';
    row.scrollIntoView({ block: 'nearest' });
    return true;
  }
}

window.closeTodoWin = () => {
  if (IS_TODO_ONLY) {
    if (window.reelDesktop?.closeTodoWindow) window.reelDesktop.closeTodoWindow();
    else window.close();
  } else {
    document.getElementById('todoFloatingWin').classList.add('hidden');
  }
};
window.handleTodoClick = (shotId, type, sk, tk, episode) => {
  if (IS_TODO_ONLY && window.reelDesktop?.focusMainShot) {
    window.reelDesktop.focusMainShot({ shotId, type, sk, tk, episode });
    return;
  }
  const shot = episode ? findShot(shotId, episode) : findShot(shotId) || db?.shots.find(s => s.id === shotId);
  if (!shot) return;
  const ep = shot.episode || db?.config?.episode || 'EP401';
  const stage = sk && tk !== 'vfx' ? sk : '';
  if (stage) expandedEpisodes.add(ep);
  activePage = 'main';
  switchEpisode(ep, stage);
  if (type === 'ly') openLyDrawer(shotId);
  else openTaskDrawer(shotId, sk, tk);
};
if (!IS_TODO_ONLY && window.reelDesktop?.onFocusShot) {
  window.reelDesktop.onFocusShot(target => {
    if (target.openTodo) {
      if (!getCurrentUser() || target.recipientId !== currentUserId) return;
      document.getElementById('todoFloatingWin').classList.remove('hidden');
      document.getElementById('todoFloatBody').classList.remove('hidden');
      const located = renderTodoFloat(target);
      // A completed task can still have an unread notification. Locate its shot below.
      if (located || !target.shotUid) return;
    }
    if (!target.shotUid) {
      return handleTodoClick(target.shotId, target.type, target.sk, target.tk, target.episode);
    }
    if (!getCurrentUser() || target.recipientId !== currentUserId) return;
    const shot = db.shots.find(item => item.uid === target.shotUid);
    if (!shot || (target.track === 'vfx' && !shot.hasVfx)) return;
    const stage = target.stage || (target.track === 'vfx' ? 'draft' : getActiveStageKey(shot));
    handleTodoClick(shot.id, target.kind === 'ly' ? 'ly' : 'task', stage, target.track, shot.episode);
  });
}

document.getElementById('btnToggleTodoWin').onclick = () => {
  if (window.reelDesktop) window.reelDesktop.openTodoWindow();
  else document.getElementById('todoFloatingWin').classList.toggle('hidden');
};
document.getElementById('btnMinTodoWin').onclick = () => {
  if (IS_TODO_ONLY && window.reelDesktop?.minimizeTodoWindow) window.reelDesktop.minimizeTodoWindow();
  else document.getElementById('todoFloatBody').classList.toggle('hidden');
};

const revealedSecrets = new Set();
window.toggleRevealSecret = (key) => {
  if (revealedSecrets.has(key)) revealedSecrets.delete(key);
  else revealedSecrets.add(key);
  renderManage();
};
function maskPhone(p) {
  const s = String(p || '');
  return s.length >= 7 ? `${s.slice(0, 3)}****${s.slice(-4)}` : '****';
}

const permKeys = ['all', 'imgMake', 'imgReview', 'vidMake', 'vidReview', 'manage'];
const permissionPresets = [
  ['氛围帧组长', ['imgMake', 'imgReview']],
  ['氛围帧组员', ['imgMake']],
  ['视频组长 / 混制组长', ['vidMake', 'vidReview']],
  ['视频/特效组员', ['vidMake']],
  ['管理员', permKeys]
];
function effectivePerms(user) {
  return Object.fromEntries(permKeys.map(key => [key, Boolean(user.perms?.all || user.perms?.[key])]));
}

function canRecoverPrimary() {
  return getCurrentUser()?.id === 'u_admin' && !hasPerm('manage') && !getUsers().some(u => u.perms?.all);
}
document.getElementById('btnRestoreAll').onclick = () => {
  if (canRecoverPrimary()) pushState(null, () => {
    getCurrentUser().perms = Object.fromEntries(permKeys.map(key => [key, true]));
  }, true);
};
function renderManage() {
  const admin = hasPerm('manage');
  document.getElementById('btnRestoreAll').classList.toggle('hidden', !canRecoverPrimary());
  const localInp = document.getElementById('cfgLocalImageDir');
  if (localInp) localInp.value = localStorage.getItem('reelsync_local_img_dir') || '';
  document.getElementById('sharedDirCard')?.classList.toggle('hidden', !admin);
  document.getElementById('memberPermCard')?.classList.toggle('hidden', !hasPerm('manage'));
  if (!admin) return;

  document.getElementById('cfgVideoRoot').value = db.config.videoRoot;
  document.getElementById('cfgImageRoot').value = db.config.imageRoot;
  document.getElementById('cfgLyRoot').value = db.config.lyRoot;
  document.getElementById('commentImageRootSetting').classList.toggle('hidden', !hasPerm('manage'));
  document.getElementById('cfgCommentImageRoot').value = db.config.commentImageRoot || '';
  const histInp = document.getElementById('cfgHistoryRoot');
  if (histInp) histInp.value = db.config.historyRoot || '';
  const epEl = document.getElementById('manageActiveEp');
  if (epEl) epEl.textContent = getActiveEpisode();

  const pendingUsers = getUsers().filter(u => u.status === 'pending');
  const pendingBox = document.getElementById('pendingRegBox');
  const pendingList = document.getElementById('pendingRegList');
  if (pendingBox && pendingList) {
    pendingBox.classList.toggle('hidden', pendingUsers.length === 0);
    pendingList.innerHTML = pendingUsers.map(u => `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;background:var(--bg);padding:6px 10px;border-radius:6px;border:1px solid var(--border);">
        <span><b>${escapeHtml(u.name)}</b> <span class="mono" style="color:var(--muted);">(${escapeHtml(maskPhone(u.phone))})</span> 申请加入</span>
        <div style="display:flex;gap:6px;">
          <button onclick="approveUser(${inlineArg(u.id)})" class="btn-success" style="padding:3px 10px;">✅ 批准加入</button>
          <button onclick="removeMember(${inlineArg(u.id)})" class="btn-danger" style="padding:3px 10px;">✕ 拒绝</button>
        </div>
      </div>
    `).join('');
  }

  document.getElementById('memberListWrap').innerHTML = getUsers().filter(u => u.status !== 'pending').map(u => {
    const perms = effectivePerms(u);
    const preset = permissionPresets.find(([, keys]) => permKeys.every(key => perms[key] === keys.includes(key)));
    const showPhone = revealedSecrets.has(`p_${u.id}`);
    const showPwd = revealedSecrets.has(`w_${u.id}`);
    return `
    <tr>
      <td><input value="${escapeHtml(u.name)}" onchange="editUserField(${inlineArg(u.id)},'name',this.value)" style="width:96px;font-weight:700;" title="修改后回车或点击空白处自动保存" /></td>
      <td style="white-space:nowrap;">
        ${showPhone
          ? `<input value="${escapeHtml(u.phone)}" onchange="editUserField(${inlineArg(u.id)},'phone',this.value)" class="mono" style="width:110px;" /> <button onclick="toggleRevealSecret(${inlineArg('p_' + u.id)})" title="隐藏" style="padding:2px 5px;">🙈</button>`
          : `<span class="mono" style="color:var(--muted);cursor:pointer;" onclick="toggleRevealSecret(${inlineArg('p_' + u.id)})" title="点击查看/修改">${escapeHtml(maskPhone(u.phone))} 👁</span>`}
      </td>
      <td style="white-space:nowrap;">
        ${showPwd
          ? `<input type="password" placeholder="输入新密码" onchange="editUserField(${inlineArg(u.id)},'password',this.value)" class="mono" style="width:76px;" /> <button onclick="toggleRevealSecret(${inlineArg('w_' + u.id)})" title="隐藏" style="padding:2px 5px;">🙈</button>`
          : `<span class="mono" style="color:var(--muted);cursor:pointer;" onclick="toggleRevealSecret(${inlineArg('w_' + u.id)})" title="设置新密码">••••••</span>`}
      </td>
      <td><select aria-label="权限预设 / 角色" style="padding:4px 6px;font-size:12px;" onchange="setUserPreset(${inlineArg(u.id)},this.value)">
        <option disabled ${preset ? '' : 'selected'}>自定义</option>
        ${permissionPresets.map(([name]) => `<option ${preset?.[0] === name ? 'selected' : ''}>${name}</option>`).join('')}
      </select></td>
      ${permKeys.map(pk => `<td style="text-align:center;"><input type="checkbox" data-perm="${pk}" ${perms[pk] ? 'checked' : ''} onchange="toggleUserPerm(${inlineArg(u.id)},${inlineArg(pk)},this.checked)" /></td>`).join('')}
      <td style="text-align:center;white-space:nowrap;">
        <button onclick="removeMember(${inlineArg(u.id)})" style="color:#f87171;">移除</button>
      </td>
    </tr>
  `;
  }).join('');
}

window.editUserField = (uid, field, val) => {
  if (!isAdmin()) return;
  const u = getUsers().find(x => x.id === uid);
  if (!u || !val.trim()) return;
  const oldName = u.name;
  u[field] = val.trim();
  if (field === 'name') {
    if (currentRole === oldName) { currentRole = u.name; localStorage.setItem('reelsync_role', currentRole); }
    if (getUsers().every(member => member === u || member.name !== oldName)) {
      for (const shot of db.shots) {
        for (const field of ['imgAssignee', 'vidAssignee', 'vfxAssignee']) {
          if (shot[field] === oldName) shot[field] = u.name;
        }
      }
    }
    if (db.reviewers.imgReviewer === oldName) db.reviewers.imgReviewer = u.name;
    if (db.reviewers.vidReviewer === oldName) db.reviewers.vidReviewer = u.name;
  }
  pushState();
};
window.approveUser = (uid) => {
  if (!isAdmin()) return;
  const u = getUsers().find(x => x.id === uid);
  if (!u) return;
  u.status = 'approved';
  pushState({ title: '已批准新成员', body: `${u.name}（${u.phone}）已批准加入，现在可以登录！` });
};
function updateMemberPerms(uid, change) {
  if (!hasPerm('manage')) return;
  const user = getUsers().find(u => u.id === uid);
  if (!user) return;
  const perms = change(effectivePerms(user));
  if (!perms.manage && !getUsers().some(u => u !== user && u.status !== 'pending' && ReelStatus.reviewRoleRank(u))) {
    showToast('无法更改权限', '至少保留 1 名管理员');
  } else {
    // Check authorization before applying a change that may revoke our own access.
    pushState(null, () => {
      if (uid === currentUserId && user.perms?.all && perms.manage && !perms.all) user.canRestoreAll = true;
      user.perms = perms;
    });
  }
  renderManage();
}
window.setUserPreset = (uid, name) => {
  const preset = permissionPresets.find(([label]) => label === name);
  if (preset) updateMemberPerms(uid, () => Object.fromEntries(permKeys.map(key => [key, preset[1].includes(key)])));
};
window.toggleUserPerm = (uid, pk, checked) => {
  updateMemberPerms(uid, perms => {
    if (pk === 'all') return Object.fromEntries(permKeys.map(key => [key, checked]));
    perms[pk] = checked;
    const canRestore = uid === currentUserId && (uid === 'u_admin' || getCurrentUser()?.canRestoreAll);
    perms.all = Boolean(hasPerm('all') || canRestore) && permKeys.every(key => key === 'all' || perms[key]);
    return perms;
  });
};
window.removeMember = (uid) => {
  if (!isAdmin()) return;
  const admins = getUsers().filter(u => u.status !== 'pending' && (u.perms?.all || u.perms?.manage));
  if (admins.length === 1 && admins[0].id === uid) return showToast('无法移除', '至少保留 1 名管理员');
  db.users = getUsers().filter(u => u.id !== uid);
  pushState();
};
document.getElementById('btnAddMember').onclick = () => {
  if (!isAdmin()) return;
  const name = document.getElementById('newMemberName').value.trim();
  const phone = document.getElementById('newMemberPhone').value.trim();
  const password = document.getElementById('newMemberPwd').value.trim() || '123456';
  if (!name || !phone) return showToast('请填写完整', '请输入姓名和手机号');
  if (getUsers().some(u => u.phone === phone)) return showToast('手机号已存在', '该手机号已注册');
  db.users.push({ id: 'u_' + Date.now(), name, phone, password, status: 'approved', perms: { all: false, imgMake: true, imgReview: false, vidMake: false, vidReview: false, manage: false } });
  document.getElementById('newMemberName').value = '';
  document.getElementById('newMemberPhone').value = '';
  pushState({ title: '添加成员成功', body: `已添加 ${name}（${phone}），请在下方勾选权限` });
};
window.pickDirInto = async (inputId) => {
  if (inputId !== 'cfgLocalImageDir' && !hasPerm('manage')) return;
  if (!window.reelDesktop?.pickFolder) return showToast('仅桌面端支持', '请在 Windows 桌面端点击选择文件夹');
  const p = await window.reelDesktop.pickFolder();
  if (p) {
    const el = document.getElementById(inputId);
    if (el) el.value = p;
  }
};
document.getElementById('btnSaveConfig').onclick = () => {
  if (!hasPerm('manage')) return;
  db.config.videoRoot = document.getElementById('cfgVideoRoot').value.trim();
  db.config.imageRoot = document.getElementById('cfgImageRoot').value.trim();
  db.config.lyRoot = document.getElementById('cfgLyRoot').value.trim();
  if (hasPerm('manage')) db.config.commentImageRoot = document.getElementById('cfgCommentImageRoot').value.trim();
  db.config.historyRoot = (document.getElementById('cfgHistoryRoot')?.value || '').trim();
  db.config.episode = getActiveEpisode();
  pushState({ title: '目录配置已保存', body: `当前集数：${getActiveEpisode()}` });
};
async function scanDirectory(url, title, payload, summary) {
  if (!isAdmin()) return;
  try {
    const result = await fetchJSON(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    if (!result.ok) throw new Error(result.error || '请求失败');
    showToast(title, result.message || summary(result));
  } catch (err) { showToast('目录操作失败', err.message); }
}
document.getElementById('btnScanEpisodes').onclick = () => scanDirectory('/api/paths/scan-episodes', '扫描完成', {
  videoRoot: document.getElementById('cfgVideoRoot').value.trim()
}, result => `已识别集数：${result.episodes.join(', ')}`);
document.getElementById('btnSyncLyEpisode').onclick = () => scanDirectory('/api/ly/sync', 'LY 拍屏同步', {
  episode: getActiveEpisode()
}, result => `已同步 ${result.synced} 个镜头序列帧`);

// 登录 / 注册切换 + 回车登录
document.getElementById('tabLogin').onclick = () => {
  document.getElementById('tabLogin').className = 'btn-primary';
  document.getElementById('tabRegister').className = '';
  document.getElementById('loginForm').classList.remove('hidden');
  document.getElementById('registerForm').classList.add('hidden');
};
document.getElementById('tabRegister').onclick = () => {
  document.getElementById('tabRegister').className = 'btn-primary';
  document.getElementById('tabLogin').className = '';
  document.getElementById('registerForm').classList.remove('hidden');
  document.getElementById('loginForm').classList.add('hidden');
};
let _lastWinMode = '';
let _autoLoginTried = false;

async function doLogin(silent = false) {
  const phone = document.getElementById('loginPhone').value.trim();
  const password = document.getElementById('loginPassword').value;
  const remember = document.getElementById('chkRememberPwd')?.checked;
  const errEl = document.getElementById('loginError');
  if (IS_OFFLINE) {
    if (!phone || !password) {
      if (!silent) { errEl.textContent = '请输入手机号和密码'; errEl.style.color = '#f87171'; errEl.classList.remove('hidden'); }
      return;
    }
    if (!window.reelDesktop?.authStartHost) {
      if (!silent) { errEl.textContent = '未搜索到在线主机，请等待管理员上线'; errEl.style.color = '#f87171'; errEl.classList.remove('hidden'); }
      return;
    }
    if (!silent) { errEl.textContent = '⏳ 正在验证管理员身份并启动本机为主机...'; errEl.style.color = '#60a5fa'; errEl.classList.remove('hidden'); }
    try {
      const res = await window.reelDesktop.authStartHost(phone, password, remember);
      if (!res?.ok && !silent) {
        errEl.textContent = res?.error || '未搜索到在线主机，仅管理员可启动主机';
        errEl.style.color = '#f87171';
        errEl.classList.remove('hidden');
      }
    } catch (e) {
      if (!silent) { errEl.textContent = '启动失败：' + e.message; errEl.style.color = '#f87171'; errEl.classList.remove('hidden'); }
    }
    return;
  }
  let user;
  try {
    await logoutRequest;
    await automaticLogin;
    user = await requestLogin(phone, password);
    acceptState(await fetchJSON('/api/state', { signal: AbortSignal.timeout(10000) }));
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.color = '#f87171';
    errEl.classList.remove('hidden');
    return;
  }
  errEl.classList.add('hidden');
  useSession(user);
  sessionGeneration++;
  if (user.perms?.all || user.perms?.manage) {
    window.reelDesktop?.syncAdminsCache?.([{ phone, password, name: currentRole }]);
  }
  localStorage.setItem('reelsync_role', currentRole);
  if (window.reelDesktop?.rememberLogin) {
    localStorage.removeItem('reelsync_auth');
    const saved = await window.reelDesktop.rememberLogin(remember ? { phone, password } : null).catch(() => false);
    if (!saved && remember) showToast('未保存密码', '系统安全存储不可用');
  } else if (remember) {
    localStorage.setItem('reelsync_auth', JSON.stringify({ phone, password, autoLogin: true }));
  } else {
    localStorage.removeItem('reelsync_auth');
  }
  const epSearch = document.getElementById('epSearchInput');
  if (epSearch) epSearch.value = '';
  document.getElementById('loginModal').classList.add('hidden');
  renderAll();
}
document.getElementById('btnConfirmLogin').onclick = () => doLogin(false);
['loginPhone', 'loginPassword'].forEach(id => {
  document.getElementById(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(false); });
});
document.getElementById('btnConfirmRegister').onclick = async () => {
  const name = document.getElementById('regName').value.trim();
  const phone = document.getElementById('regPhone').value.trim();
  const password = document.getElementById('regPassword').value;
  const msgEl = document.getElementById('regMsg');
  let r;
  try {
    r = await fetchJSON('/api/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, phone, password }) });
  } catch (err) { r = { ok: false, error: err.message }; }
  msgEl.textContent = r.ok ? r.message : (r.error || '注册失败');
  msgEl.style.color = r.ok ? '#34d399' : '#f87171';
  msgEl.classList.remove('hidden');
};
document.getElementById('btnLogout').onclick = () => {
  clearNotifyToast();
  sessionGeneration++;
  logoutRequest ??= Promise.resolve(automaticLogin)
    .then(() => fetch('/api/logout', { method: 'POST', signal: AbortSignal.timeout(5000) }))
    .catch(() => {})
    .finally(() => { logoutRequest = null; });

  closeDrawer();
  activePage = 'main';
  revealedSecrets.clear();
  currentRole = '';
  currentUserId = '';
  localStorage.removeItem('reelsync_role');
  localStorage.removeItem('reelsync_auth');
  window.reelDesktop?.rememberLogin?.(null).catch(() => {});
  document.getElementById('loginPassword').value = '';
  renderAll();
};
document.getElementById('brandHome')?.addEventListener('click', () => { activePage = 'main'; closeDrawer(); renderAll(); });
document.getElementById('btnViewManage').onclick = () => { activePage = 'manage'; renderAll(); };
document.getElementById('btnSaveLocalDir')?.addEventListener('click', () => {
  const dir = (document.getElementById('cfgLocalImageDir')?.value || '').trim();
  localStorage.setItem('reelsync_local_img_dir', dir);
  showToast('本地目录已保存', dir ? `上传图片时将自动备份到：${dir}` : '已关闭本地图片备份');
});
function createEpisodeShot(id, episode, note = '') {
  return {
    id, episode, note, hasVfx: false,
    imgAssignee: '',
    vfxAssignee: null,
    vidAssignee: '',
    ly: { folder: id, frames: [], totalFrames: 48, markedFrames: [], animFixState: 'none', animFixNote: '' },
    vfx: createEmptyVfx(), stages: createEmptyStages()
  };
}

function manualAddShot() {
  if (!isAdmin()) return;
  const inp = document.getElementById('manualShotId');
  let rawId = (inp?.value || '').trim();
  const pfx = (document.getElementById('shotPrefix')?.value || 'LQ').trim();
  if (pfx) localStorage.setItem('reelsync_shot_prefix', pfx);
  const mId = rawId.match(/^(\d+)([a-zA-Z]*)$/); const id = mId ? `${pfx ? pfx + '_' : ''}${getActiveEpisode()}_SC${mId[1].padStart(3, '0')}${mId[2]}` : rawId;
  if (!id) return showToast('请输入镜头号', '例如 SC01_001');
  if (getEpShots().some(s => s.id === id)) return showToast('镜头已存在', `${getActiveEpisode()} 中已有 ${id}`);
  db.shots.push(createEpisodeShot(id, getActiveEpisode()));
  inp.value = '';
  pushState({ title: '已新增镜头', body: `${getActiveEpisode()} 新增镜头 ${id}` });
}
document.getElementById('btnManualAddShot')?.addEventListener('click', manualAddShot);
document.getElementById('manualShotId')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') manualAddShot(); });
const advanceStageButton = document.getElementById('btnOpenAdvanceStage');
const advanceStageDialog = document.getElementById('advanceStageDialog');
const screeningScope = document.getElementById('screeningScope');
const onlyApprovedStage = document.getElementById('onlyApprovedStage');

function currentEpisodeStage() {
  const shots = getEpShots();
  return episodeStage || STAGES.find(({ key }) => shots.some(shot => getActiveStageKey(shot) === key))?.key || 'draft';
}

function nextEpisodeStage(from) {
  return STAGES[STAGES.findIndex(({ key }) => key === from) + 1];
}

function renderAdvanceStageButton() {
  const target = nextEpisodeStage(currentEpisodeStage());
  advanceStageButton.classList.toggle('hidden', !target || !canAdvanceStage() || IS_OFFLINE);
  if (target) advanceStageButton.textContent = `一键${target.label}`;
}

advanceStageButton.onclick = () => {
  const from = currentEpisodeStage();
  const target = nextEpisodeStage(from);
  if (!canAdvanceStage() || !target) return;
  const episode = getActiveEpisode();
  advanceStageDialog.dataset.episode = episode;
  advanceStageDialog.dataset.from = from;
  document.getElementById('advanceStageTitle').textContent = `一键${target.label}`;
  const sourceLabel = STAGES.find(({ key }) => key === from).label;
  document.getElementById('advanceStageScope').textContent = `${episode} 将把符合条件的镜头从${sourceLabel}推进至${target.label}，并保留原环节的审核记录。`;
  const screening = target.key === 'screening' && canReviewTrack('video');
  document.getElementById('screeningScopeOption').classList.toggle('hidden', !screening);
  screeningScope.value = 'feedback';
  document.getElementById('onlyApprovedStageOption').classList.toggle('hidden', screening || target.key === 'done' || !canReviewTrack('video'));
  onlyApprovedStage.checked = true;
  advanceStageDialog.showModal();
};
document.getElementById('btnCancelAdvanceStage').onclick = () => advanceStageDialog.close();
document.getElementById('advanceStageForm').onsubmit = async event => {
  event.preventDefault();
  if (!canAdvanceStage()) return;
  const button = document.getElementById('btnConfirmAdvanceStage');
  const { episode, from } = advanceStageDialog.dataset;
  button.disabled = true;
  try {
    const screening = from === 'draft' && canReviewTrack('video');
    const onlyApproved = screening ? screeningScope.value !== 'all'
      : nextEpisodeStage(from).key === 'done' || !canReviewTrack('video') || onlyApprovedStage.checked;
    const result = await writeReview('/api/reviews/advance-stage', {
      episode, from, onlyApproved, includeFeedback: screening && screeningScope.value === 'feedback'
    });
    if (!result) return;
    advanceStageDialog.close();
    showToast(result.feedback.title, result.feedback.body);
    if (result.changed && getActiveEpisode() === episode && (!episodeStage || episodeStage === from)) {
      expandedEpisodes.add(episode);
      switchEpisode(episode, nextEpisodeStage(from).key);
    }
  } finally {
    button.disabled = false;
  }
};
['Image', 'Vfx', 'Video'].forEach(cap => {
  const k = cap.toLowerCase();
  document.getElementById(`dueDate${cap}`).onchange = (e) => { if (!isAdmin()) return; db.deadlines[k] = e.target.value; pushState(); };
});
async function restoreLogin() {
  try {
    const auto = await window.reelDesktop?.consumeHostLogin?.();
    const query = new URLSearchParams(location.search);
    const legacy = { phone: query.get('autophone'), password: query.get('autopwd') };
    if (legacy.phone && legacy.password) history.replaceState({}, '', '/');
    if (!IS_OFFLINE && !auto && !legacy.phone) {
      const session = await fetchJSON('/api/session').catch(() => null);
      if (session?.user && !logoutRequest) {
        useSession(session.user);
        renderAll();
      }
      return;
    }
    const credentials = auto || (legacy.phone && legacy.password ? legacy : await rememberedLogin());
    if (!credentials?.phone || !credentials?.password) return;
    document.getElementById('loginPhone').value = credentials.phone;
    document.getElementById('loginPassword').value = credentials.password;
    if (auto) document.getElementById('chkRememberPwd').checked = auto.remember !== false;
    if (!IS_OFFLINE && (auto || legacy.phone)) await doLogin(true);
  } catch (err) { console.warn(err.message); }
}

function renderAll() {
  if (!hasPerm('manage')) {
    document.getElementById('sharedDirCard').classList.add('hidden');
    document.querySelectorAll('#sharedDirCard input').forEach(input => { input.value = ''; });
    document.getElementById('dwPathBar').textContent = '';
    document.getElementById('headerPathSummary').textContent = '';
  }
  if (!db) return;
  updateClock();

  if (!IS_OFFLINE && !_autoLoginTried) {
    _autoLoginTried = true;
    void restoreLogin();
  }

  renderRoleOptions();
  if (IS_TODO_ONLY) {
    document.getElementById('topBar').classList.add('hidden');
    document.getElementById('page-main').classList.add('hidden');
    document.getElementById('page-manage').classList.add('hidden');
    const win = document.getElementById('todoFloatingWin');
    win.classList.remove('hidden'); win.style.position = 'static'; win.style.width = '100%'; win.style.height = '100vh'; win.style.borderRadius = '0';
    renderTodoFloat();
    return;
  }

  // 未登录时：缩成 440x520 小登录窗，彻底隐藏主界面大窗口
  if (!currentRole || !getCurrentUser()) {
    if (_lastWinMode !== 'login') { _lastWinMode = 'login'; window.reelDesktop?.setWindowMode('login'); }
    if (selectedTask) closeDrawer();
    document.getElementById('topBar').classList.add('hidden');
    document.getElementById('page-main').classList.add('hidden');
    document.getElementById('page-manage').classList.add('hidden');
    return;
  }

  // 登录后：展开为 1440x880 主窗口
  if (_lastWinMode !== 'main') { _lastWinMode = 'main'; window.reelDesktop?.setWindowMode('main'); }
  document.getElementById('topBar').classList.remove('hidden');
  const admin = isAdmin();
  document.getElementById('btnMarkLyFrame').classList.toggle('hidden', !admin);
  if (!admin) {
    if (selCol) clearCellSelection();
    document.getElementById('shotContextMenu').classList.add('hidden');
    document.getElementById('makerPickerMenu').classList.add('hidden');
    renameShotDialog.close();
  }
  document.getElementById('btnViewManage').classList.remove('hidden');
  document.getElementById('manualAddShotWrap')?.classList.toggle('hidden', !admin);
  document.getElementById('btnSyncLyEpisode').classList.toggle('hidden', !admin || IS_OFFLINE);
  const pendingCnt = getUsers().filter(u => u.status === 'pending').length;
  const regBadge = document.getElementById('pendingRegBadge');
  if (regBadge) { regBadge.textContent = pendingCnt; regBadge.classList.toggle('hidden', pendingCnt === 0); }
  document.getElementById('page-main').classList.toggle('hidden', activePage !== 'main');
  document.getElementById('page-manage').classList.toggle('hidden', activePage !== 'manage');
  document.getElementById('headerPathSummary').textContent = !hasPerm('manage') ? '' : `视频：${db.config.videoRoot}\\${getActiveEpisode()}\\[MP4|FIX]\\镜头号.mp4 ｜ 图片：${db.config.imageRoot}\\制作人\\阶段\\镜头号_1.png`;
  try {
    renderEpisodeSidebar();
    renderAdvanceStageButton();
    renderDeadlines();
    renderMasterTable();
    renderTodoFloat();
    if (activePage === 'manage') renderManage();
    if (selectedTask) renderDrawer();
  } catch (err) {
    console.error('renderAll error:', err);
  }
}

function addNewEpisode() {
  if (!isAdmin()) return;
  const inp = document.getElementById('newEpName');
  const ep = (inp?.value || '').trim();
  if (!ep) return showToast('请输入集数', '例如 EP0405');
  if (!Array.isArray(db.config.episodes)) db.config.episodes = [];
  if (db.config.episodes.includes(ep)) {
    switchEpisode(ep);
    inp.value = '';
    document.getElementById('newEpModal')?.classList.add('hidden');
    return showToast('集数已存在', `已切换到 ${ep}`);
  }
  db.config.episodes.push(ep);
  episodeStage = '';
  excludedOptions.clear();
  activeEpisode = ep;
  localStorage.setItem('reelsync_episode', ep);
  inp.value = '';
  document.getElementById('newEpModal')?.classList.add('hidden');
  pushState({ title: '已新建集数', body: `新增集数 ${ep}，已切换至该集` });
}
document.getElementById('btnOpenNewEpModal')?.addEventListener('click', () => {
  document.getElementById('newEpModal')?.classList.remove('hidden');
  setTimeout(() => document.getElementById('newEpName')?.focus(), 50);
});
document.getElementById('btnAddEp')?.addEventListener('click', addNewEpisode);
document.getElementById('newEpName')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') addNewEpisode(); });
document.getElementById('epSearchInput')?.addEventListener('input', () => renderEpisodeSidebar());
document.getElementById('btnHideEpSidebar')?.addEventListener('click', () => {
  document.getElementById('epSidebar')?.classList.add('hidden');
  document.getElementById('epShowBar')?.classList.remove('hidden');
});
document.getElementById('btnShowEpSidebar')?.addEventListener('click', () => {
  document.getElementById('epSidebar')?.classList.remove('hidden');
  document.getElementById('epShowBar')?.classList.add('hidden');
});

document.getElementById('btnOpenConfigFile').onclick = () => {
  if (!hasPerm('manage')) return;
  if (window.reelDesktop) window.reelDesktop.openConfigFile();
  else showToast('配置文件说明', 'Windows 桌面端点击此按钮可直接用记事本打开 reelsync.config.json');
};
let _updating = false;
async function handleCheckUpdate() {
  if (_updating) return showToast('正在更新', '正在检测或下载更新，请稍候...');
  if (IS_OFFLINE && !window.reelDesktop?.checkForUpdate) return showToast('检测更新失败', '当前页面无法连接更新服务');
  _updating = true;
  const buttons = [document.getElementById('btnCheckUpdate'), document.getElementById('btnLoginCheckUpdate')].filter(Boolean);
  const reset = buttons.map(button => button.textContent);
  const status = document.getElementById('loginUpdateStatus');
  const report = (title, message = '') => {
    status.textContent = message ? `${title} · ${message}` : title;
    status.classList.remove('hidden');
    if (document.getElementById('loginModal').classList.contains('hidden')) showToast(title, message);
  };
  buttons.forEach(button => { button.disabled = true; button.textContent = '检测中…'; });
  report('正在检测更新…');
  let unsubscribe;
  try {
    const appVersion = await window.reelDesktop?.getAppVersion?.();
    const query = appVersion ? `?currentVersion=${encodeURIComponent(appVersion)}` : '';
    const result = window.reelDesktop?.checkForUpdate ? await window.reelDesktop.checkForUpdate()
      : await fetchJSON('/api/check-update' + query, { signal: AbortSignal.timeout(16000) });
    if (result.error || result.needOpenBrowser) throw new Error(result.message || '网络连接失败，请稍后重试');
    if (result.hasUpdate && result.downloadUrl && window.reelDesktop?.downloadAndInstallUpdate) {
      report(`发现新版本 v${result.latestVersion}`, `正在下载 ${result.assetName || '最新版安装包'}`);
      unsubscribe = window.reelDesktop.onUpdateProgress?.(({ percent, downloadedMB, totalMB }) => {
        buttons.forEach(button => { button.textContent = `⬇ 更新中 ${percent}% (${downloadedMB}/${totalMB}MB)`; });
      });
      const installed = await window.reelDesktop.downloadAndInstallUpdate(result.downloadUrl, result.assetName);
      if (!installed.ok) throw new Error(installed.error || '更新失败');
    } else if (result.hasUpdate) {
      report(`发现新版本 v${result.latestVersion}`, result.downloadUrl ? '请在 Windows 桌面端安装更新' : '未找到匹配的安装包，请稍后重试');
    } else {
      report(`当前已是最新版本 v${appVersion || result.currentVersion}`);
    }
  } catch (err) {
    report('更新失败', err.message);
  } finally {
    if (typeof unsubscribe === 'function') unsubscribe();
    _updating = false;
    buttons.forEach((button, index) => { button.disabled = false; button.textContent = reset[index]; });
  }
}
document.getElementById('btnCheckUpdate').onclick = handleCheckUpdate;
document.getElementById('btnLoginCheckUpdate').onclick = handleCheckUpdate;

const _srvInp = document.getElementById('loginServerUrl');
if (_srvInp) {
  const savedSrv = localStorage.getItem('reelsync_server_url');
  if (!IS_OFFLINE && location.origin.startsWith('http') && !location.hostname.startsWith('127.')) {
    _srvInp.value = location.origin;
  } else if (savedSrv) {
    _srvInp.value = savedSrv;
  }
}
async function doConnectServer() {
  const inp = document.getElementById('loginServerUrl');
  const errEl = document.getElementById('loginError');
  const url = (inp?.value || '').trim();
  if (!url) return;
  localStorage.setItem('reelsync_server_url', url);
  if (window.reelDesktop?.connectToServer) {
    if (errEl) { errEl.textContent = '正在连接主机...'; errEl.style.color = '#60a5fa'; errEl.classList.remove('hidden'); }
    let res;
    try { res = await window.reelDesktop.connectToServer(url); }
    catch (err) { res = { ok: false, error: err.message }; }
    if (!res.ok && errEl) {
      errEl.textContent = res.error || '连接失败';
      errEl.style.color = '#f87171';
      errEl.classList.remove('hidden');
    }
  } else {
    location.href = /^https?:\/\//i.test(url) ? url : `http://${url}`;
  }
}
document.getElementById('btnConnectServer')?.addEventListener('click', doConnectServer);
document.getElementById('loginServerUrl')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') doConnectServer(); });

document.getElementById('btnCopyHostAddress').onclick = async () => {
  if (!lanUrl) return;
  try {
    if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
    await navigator.clipboard.writeText(lanUrl);
  } catch {
    const address = document.getElementById('manageHostAddress');
    address.focus();
    address.select();
    if (!document.execCommand('copy')) return showToast('请复制已选中的主控地址', lanUrl);
  }
  showToast('已复制主控地址', lanUrl);
};

if (IS_OFFLINE) {
  if (window.reelDesktop?.rediscoverHost) scheduleReconnect();
  const st = document.getElementById('loginHostStatus');
  if (st) {
    st.textContent = '○ 未搜到主机（点击重试）';
    st.className = 'badge b-amber';
    st.onclick = () => window.reelDesktop?.retryDiscover();
  }
  void restoreLogin();
} else {
  if (IS_TODO_ONLY) document.getElementById('loginModal').classList.add('hidden');
  fetchJSON('/api/info').then(info => {
    if (!info.lanUrl) return;
    lanUrl = info.lanUrl;
    document.getElementById('manageHostAddress').value = lanUrl;
    document.getElementById('btnCopyHostAddress').disabled = false;
    document.getElementById('loginHostStatus').textContent = `● 已连主机 :${info.port}`;
  }).catch(() => {});

  fetchJSON('/api/state').then(data => { if (!db) acceptState(data); }).catch(() => {});
  connectWS();
}

// ==================== v1.2.0 审片导航、版本对比与意见追踪 ====================
function stepShot(delta) {
  if (!selectedTask || !db) return;
  const { episode, stageKey, trackKey } = selectedTask;
  const stage = episodeStage === 'done' && stageKey === 'director' && trackKey !== 'vfx' ? 'done' : stageKey;
  const list = getEpShots(episode).filter(shot => !stage || trackKey === 'vfx' || hasReviewStageStarted(shot, stage));
  const idx = list.findIndex(s => s.id === selectedTask.shotId);
  if (idx < 0) return;
  const next = list[idx + delta];
  if (!next) return;
  stopLy();
  selectedTask = { ...selectedTask, shotId: next.id };
  lyFrame = 1; stagedFiles = []; commentImages = [];
  window._draftCommentText = '';
  activeFileIndex = 0; viewingVersion = null; verCompareMode = false;
  renderDrawer();
}
function stepImage(delta) {
  if (!selectedTask || !db || drawerMode === 'ly') return;
  const shot = getSelectedShot();
  if (!shot) return;
  const cell = getCell(shot, selectedTask.stageKey, selectedTask.trackKey);
  const files = getReviewVersionFiles(cell);
  const next = activeFileIndex + delta;
  if (next >= 0 && next < files.length) {
    activeFileIndex = next;
    renderDrawer();
  }
}
document.getElementById('btnPrevShot')?.addEventListener('click', () => stepShot(-1));
document.getElementById('btnNextShot')?.addEventListener('click', () => stepShot(1));
document.getElementById('btnPrevImg')?.addEventListener('click', () => stepImage(-1));
document.getElementById('btnNextImg')?.addEventListener('click', () => stepImage(1));
function selectReviewVersion(version) {
  if (!selectedTask || drawerMode !== 'task') return;
  viewingVersion = version;
  activeFileIndex = cmpLeftIdx = cmpRightIdx = vidSyncOffset = 0;
  reviewEdit = null;
  renderDrawer();
}

reviewVersionSelect.addEventListener('change', () => {
  selectReviewVersion(reviewVersionSelect.value === 'current' ? null : Number(reviewVersionSelect.value));
});
compareVersionButton.addEventListener('click', () => { verCompareMode = !verCompareMode; renderDrawer(); });

document.addEventListener('keydown', (e) => {
  const focus = document.activeElement;
  if (!selectedTask || focus?.matches('input, textarea, select') || focus?.isContentEditable) return;
  if (e.code === 'Space' || e.key === ' ') {
    if (!lyFullscreen.open && (quickReworkDraft || document.querySelector('dialog[open]'))) return;
    e.preventDefault();
    if (e.repeat) return;
    const old = document.getElementById('cmpVidOld');
    const video = document.getElementById('reviewVideo');
    if (lyFullscreen.open || drawerMode === 'ly' || compareMode) {
      document.getElementById('btnLyPlay').click();
    } else if (verCompareMode && old) {
      syncCmpVideos(old.paused && document.getElementById('cmpVidNew').paused ? 'play' : 'pause');
    } else if (video.getClientRects().length) {
      if (video.paused) video.play().catch(() => {});
      else video.pause();
    }
    return;
  }
  if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); stepShot(-1); }
  else if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); stepShot(1); }
  else if (!e.altKey && !e.ctrlKey && e.key === 'ArrowLeft') { e.preventDefault(); stepImage(-1); }
  else if (!e.altKey && !e.ctrlKey && e.key === 'ArrowRight') { e.preventDefault(); stepImage(1); }
});

window.syncCmpVideos = (action) => {
  const vOld = document.getElementById('cmpVidOld'), vNew = document.getElementById('cmpVidNew');
  if (!vOld || !vNew) return;
  if (action === 'play') {
    vNew.currentTime = Math.max(0, vOld.currentTime + vidSyncOffset);
    vOld.play().catch(() => {}); vNew.play().catch(() => {});
  } else {
    vOld.pause(); vNew.pause();
  }
};
window.alignCmpVideos = () => {
  const vOld = document.getElementById('cmpVidOld'), vNew = document.getElementById('cmpVidNew');
  if (!vOld || !vNew) return;
  vidSyncOffset = vNew.currentTime - vOld.currentTime;
  showToast('已对齐时间点', `新版偏移 ${vidSyncOffset >= 0 ? '+' : ''}${vidSyncOffset.toFixed(2)}s，点击「同步播放」将保持对齐`);
};
window.jumpToVersionNote = (ver, tc) => {
  if (!selectedTask || !db) return;
  const shot = getSelectedShot();
  const cell = shot ? getCell(shot, selectedTask.stageKey, selectedTask.trackKey) : null;
  if (historicalReviewVersions(cell).some(version => Number(version.version) === ver)) selectReviewVersion(ver);
  if (tc) {
    const v = document.getElementById('reviewVideo');
    if (v) setTimeout(() => { v.currentTime = parseFloat(tc) || 0; }, 200);
  }
};
window.jumpToCurrentNote = (tc) => {
  selectReviewVersion(null);
  if (tc) {
    const v = document.getElementById('reviewVideo');
    if (v) setTimeout(() => { v.currentTime = parseFloat(tc) || 0; }, 200);
  }
};
window.resolvePrevNote = async (shotId, sk, tk, idx) => {
  if (!isAdmin()) return;
  const shot = findShot(shotId);
  const cell = shot ? getCell(shot, sk, tk) : null;
  if (!cell) return;
  const list = (cell.history || []).filter(h => h.action && (h.action.includes('返修') || h.action.includes('退回') || h.action.includes('意见')) && !h.resolvedInVersion && h.version && h.version < cell.version);
  if (list[idx]) list[idx].resolvedInVersion = `V${cell.version}`;
  await pushState({ title: '复核完成', body: `${shotId} 该条旧版意见已标记在 V${cell.version} 解决` });
};

// ==================== v1.3.1 极简齿轮菜单 + Logo/ESC 回主页 + 点击 LY 放大 ====================
document.getElementById('btnGearMenu')?.addEventListener('click', (e) => {
  e.stopPropagation();
  document.getElementById('gearDropdown')?.classList.toggle('hidden');
});
document.addEventListener('click', () => document.getElementById('gearDropdown')?.classList.add('hidden'));

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !lyFullscreen.open) {
    if (!batchMenu.classList.contains('hidden') || !document.getElementById('shotContextMenu').classList.contains('hidden')) {
      clearCellSelection();
      return;
    }
    clearCellSelection();
    if (quickReworkDraft) { closeQuickRework(); return; }
    const modal = document.getElementById('clickImgModal');
    if (modal && !modal.classList.contains('hidden')) { modal.classList.add('hidden'); return; }
    if (selectedTask) { closeDrawer(); return; }
    if (activePage !== 'main') { activePage = 'main'; renderAll(); }
  }
});

// ==================== v1.3.2 预览区直拖上传 + 右键批量特效 ====================
function stageReviewMedia(files) {
  if (!selectedTask || viewingVersion !== null || !document.getElementById('fileInput')) return;
  const image = selectedTask.trackKey === 'image';
  const accepted = Array.from(files).filter(file => {
    if (image) return file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif|tiff?|heic|tga|exr|psd)$/i.test(file.name);
    return file.type.startsWith('video/') || /\.(mp4|mov|mkv|avi|webm|m4v|mpg|mpeg|mts|mxf|flv|3gp)$/i.test(file.name);
  });
  if (!accepted.length) return;
  stagedFiles = image ? accepted : accepted.slice(0, 1);
  renderDrawer();
}
const reviewPane = document.getElementById('reviewPane');
reviewPane.ondragover = event => {
  if (!document.getElementById('fileInput') || viewingVersion !== null) return;
  event.preventDefault();
  reviewPane.classList.add('media-dragging');
};
reviewPane.ondragleave = event => {
  if (!reviewPane.contains(event.relatedTarget)) reviewPane.classList.remove('media-dragging');
};
reviewPane.ondrop = event => {
  event.preventDefault();
  reviewPane.classList.remove('media-dragging');
  stageReviewMedia(event.dataTransfer.files);
};
document.getElementById('btnCtxSetVfxOn')?.addEventListener('click', () => {
  if (!isAdmin()) return;
  const set = new Set(ctxTargetShots);
  getEpShots().forEach(s => { if (set.has(s.id)) s.hasVfx = true; });
  clearCellSelection();
  pushState({ title: '批量标记特效', body: '已将 ' + set.size + ' 个镜头标记为特效' });
});
document.getElementById('btnCtxSetVfxOff')?.addEventListener('click', () => {
  if (!isAdmin()) return;
  const set = new Set(ctxTargetShots);
  getEpShots().forEach(s => { if (set.has(s.id)) s.hasVfx = false; });
  clearCellSelection();
  pushState({ title: '批量取消特效', body: '已取消 ' + set.size + ' 个镜头的特效标记' });
});

// ==================== v1.4.0 点击表头多选勾选筛选 + 双击/右键选人 + 前缀记忆 ====================
const _pfxInp = document.getElementById('shotPrefix');
if (_pfxInp) {
  const savedPfx = localStorage.getItem('reelsync_shot_prefix');
  if (savedPfx) _pfxInp.value = savedPfx;
}
const reviewStatusOptions = Object.keys(statuses).map(key => [key, getStatusMeta(key, 'screening').label]);
const filterGroups = {
  vfx: [[['yes', '✨ 含特效'], ['no', '普通镜头']]],
  ly: [[['fix', '需返修/待确认'], ['ok', '正常']]],
  imgComment: [[['has', '有意见'], ['none', '无意见']], reviewStatusOptions],
  vidComment: [[['has', '有意见'], ['none', '无意见']], reviewStatusOptions]
};
const excludedOptions = new Map();

function getFilterGroups(col) {
  const values = new Set(getStageShots().flatMap(shot => shotFilterValues(shot)[col]));
  for (const value of excludedOptions.get(col) || []) values.add(value);
  if (col === 'imgMaker' || col === 'vidMaker') {
    return values.size ? [[...values].map(name => [name, name || '空白'])] : [];
  }
  return (filterGroups[col] || []).map(group => group.filter(([value]) => values.has(value))).filter(group => group.length);
}

function hasShotFilters() {
  return [...excludedOptions.values()].some(excluded => excluded.size);
}

function shotFilterValues(shot) {
  const stage = getDisplayedStage(shot);
  const handedOff = stage !== 'done' && isHandedOff(shot, stage);
  const vfxStage = displayedVfxStage(shot, stage);
  const review = track => {
    const vfx = track === 'video' && vfxStage !== 'done';
    const key = vfx ? vfxStage : displayedReviewStage(shot);
    const reviewTrack = vfx ? 'vfx' : track;
    const preview = getReviewPreview(shot, key, reviewTrack);
    const status = handedOff ? 'approved' : statusCode(getCell(shot, key, reviewTrack).status);
    return [latestReviewComment(preview) || preview.latestImages?.length ? 'has' : 'none', Object.hasOwn(statuses, status) ? status : 'locked'];
  };
  const videoAssignable = canAssignMaker(shot, 'vidAssignee');
  const makers = [getAssignee(shot, videoAssignable ? 'video' : 'vfx')];
  if (videoAssignable && shot.hasVfx && getAssignee(shot, 'vfx')) makers.push(getAssignee(shot, 'vfx'));
  return {
    vfx: [shot.hasVfx ? 'yes' : 'no'],
    ly: [shot.ly.animFixState && shot.ly.animFixState !== 'none' ? 'fix' : 'ok'],
    imgMaker: [getAssignee(shot, 'image')], vidMaker: makers,
    imgComment: review('image'), vidComment: review('video')
  };
}

function matchesShotFilters(shot) {
  const values = shotFilterValues(shot);
  return [...excludedOptions].every(([col, excluded]) => {
    const selected = values[col].map(value => !excluded.has(value));
    return col === 'vidMaker' ? selected.some(Boolean) : selected.every(Boolean);
  });
}

window.openColFilter = (event, col) => {
  event.stopPropagation();
  const pop = document.getElementById('colFilterPopover');
  const groups = getFilterGroups(col);
  if (!pop) return;
  if (!groups.length) { pop.classList.add('hidden'); return; }
  const options = groups.flat();
  const excluded = excludedOptions.get(col) || new Set();
  excludedOptions.set(col, excluded);
  pop.innerHTML = '<div><button type="button" data-action="all">全选</button> <button type="button" data-action="invert">反选</button> <button type="button" data-action="done">完成</button></div>'
    + groups.map(group => '<div>' + group.map(([value, label]) =>
      `<label style="display:flex;align-items:center;gap:6px;"><input type="checkbox" value="${escapeHtml(value)}" ${excluded.has(value) ? '' : 'checked'} />${escapeHtml(label)}</label>`
    ).join('') + '</div>').join('<hr>');
  const refresh = () => { renderMasterTable(); renderTodoFloat(); };
  pop.onchange = e => {
    if (e.target.type !== 'checkbox') return;
    if (e.target.checked) excluded.delete(e.target.value);
    else excluded.add(e.target.value);
    refresh();
  };
  pop.onclick = e => {
    e.stopPropagation();
    const action = e.target.dataset.action;
    if (action === 'done') return pop.classList.add('hidden');
    if (!['all', 'invert'].includes(action)) return;
    for (const [value] of options) {
      if (action === 'all' || excluded.has(value)) excluded.delete(value);
      else excluded.add(value);
    }
    for (const input of pop.querySelectorAll('input')) input.checked = !excluded.has(input.value);
    refresh();
  };
  pop.style.left = Math.max(0, Math.min(event.clientX, window.innerWidth - 195)) + 'px';
  pop.style.top = Math.max(0, Math.min(event.clientY + 8, window.innerHeight - 310)) + 'px';
  pop.classList.remove('hidden');
};
function updateFilterBadges() {
  for (const col of [...Object.keys(filterGroups), 'imgMaker', 'vidMaker']) {
    const excluded = excludedOptions.get(col) || new Set();
    document.getElementById('fBadge_' + col)?.classList.toggle('hidden', !excluded.size);
  }
}
document.addEventListener('click', () => document.getElementById('colFilterPopover').classList.add('hidden'));
window.openMakerPicker = (event, shotId, field) => {
  if (!isAdmin()) return;
  const shot = findShot(shotId);
  if (!shot) return;
  event.preventDefault();
  event.stopPropagation();
  openMakerMenu(event, field, [shot]);
};
function openMakerMenu(e, field, shots, selection) {
  if (!isAdmin()) return;
  const menu = document.getElementById('makerPickerMenu');
  shots = shots.filter(shot => canAssignMaker(shot, field));
  if (!menu || !shots.length) return;
  const episode = shots[0].episode || db.config.episode;
  const activeEpisode = getActiveEpisode();
  const list = field === 'imgAssignee' ? getImgMakers() : getVidMakers();
  const track = { imgAssignee: 'image', vidAssignee: 'video', vfxAssignee: 'vfx' }[field];
  const title = `<div class="picker-title">${trackLabels[track]}制作人员${selection ? ` · ${shots.length} 个镜头` : ''}</div>`;
  menu.innerHTML = title + '<button type="button" data-maker-choice="">清空人员</button>' +
    list.map(name => `<button type="button" data-maker-choice="${escapeHtml(name)}">👤 ${escapeHtml(name)}</button>`).join('');
  for (const button of menu.querySelectorAll('[data-maker-choice]')) {
    button.onclick = async () => {
      menu.classList.add('hidden');
      if (!isAdmin() || getActiveEpisode() !== activeEpisode) return;
      const value = button.dataset.makerChoice;
      const assignee = value;
      const ids = new Set(shots.map(shot => shot.uid || shot.id));
      const changed = db.shots.filter(shot => (shot.episode || db.config.episode) === episode && ids.has(shot.uid || shot.id)
        && canAssignMaker(shot, field) && shot[field] !== assignee);
      if (!changed.length) { if (selection === selShots) clearCellSelection(); return; }
      for (const shot of changed) shot[field] = assignee;
      if (await pushState() && selection === selShots) clearCellSelection();
    };
  }
  positionPicker(e, menu, 150, 220);
}
document.addEventListener('click', () => {
  document.getElementById('colFilterPopover')?.classList.add('hidden');
  document.getElementById('makerPickerMenu')?.classList.add('hidden');
});

// ==================== v1.5.0 移除拍屏标记 + 画面左右拖拽 Scrub 播放 ====================
window.removeLyMark = (shotId, frame) => {
  if (!isAdmin()) return;
  const s = findShot(shotId);
  if (!s) return;
  s.ly.markedFrames = (s.ly.markedFrames || []).filter(x => x !== frame);
  pushState();
};
(function initDragScrub() {
  let lyDrag = false, lyStartX = 0, lyStartF = 1;
  const lc = document.getElementById('lyCanvas');
  if (lc) {
    lc.draggable = false;
    lc.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      stopLy(); lyDrag = true; lyStartX = e.clientX; lyStartF = lyFrame;
    });
    window.addEventListener('mousemove', (e) => {
      if (!lyDrag || !selectedTask || !db) return;
      const shot = getSelectedShot();
      if (!shot) return;
      const total = lyFrameCount(shot);
      const delta = Math.round((e.clientX - lyStartX) / 8);
      lyFrame = Math.max(1, Math.min(total, lyStartF + delta));
      drawLyCanvas(shot);
    });
    window.addEventListener('mouseup', () => { lyDrag = false; });
  }
  let vidDrag = false, vidStartX = 0, vidStartT = 0;
  const rv = document.getElementById('reviewVideo');
  if (rv) {
    rv.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || !rv.duration) return;
      const rect = rv.getBoundingClientRect();
      if (e.clientY > rect.bottom - 42) return; // 留出底部原生控制条
      vidDrag = true; vidStartX = e.clientX; vidStartT = rv.currentTime;
    });
    window.addEventListener('mousemove', (e) => {
      if (!vidDrag || !rv.duration) return;
      const dt = ((e.clientX - vidStartX) / 260) * Math.min(rv.duration, 10);
      rv.currentTime = Math.max(0, Math.min(rv.duration, vidStartT + dt));
    });
    window.addEventListener('mouseup', () => { vidDrag = false; });
  }
})();

async function writeReview(path, payload) {
  if ((path !== '/api/precheck' && !isAdmin()) || reviewRequest) return null;
  reviewRequest = true;
  try {
    if (writeQueue && !await writeQueue.tail) return null;
    const result = await fetchJSON(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, baseRev: db._rev || 0 }), signal: AbortSignal.timeout(15000)
    });
    if ((result.state._rev || 0) >= (db._rev || 0)) acceptState(result.state);
    return result;
  } catch (error) {
    showToast('保存失败', error.message);
    return null;
  } finally {
    reviewRequest = false;
  }
}

function positionPicker(event, menu, width, height) {
  menu.style.left = Math.max(0, Math.min(event.clientX, window.innerWidth - width)) + 'px';
  menu.style.top = Math.max(0, Math.min(event.clientY, window.innerHeight - height)) + 'px';
  menu.classList.remove('hidden');
}

function displayedReviewStage(shot) {
  const stage = getDisplayedStage(shot);
  return stage === 'done' ? 'director' : stage;
}

const batchTable = document.getElementById('masterTableBody');
const batchMenu = document.getElementById('makerPickerMenu');

function canBatchField(field) {
  if (field === 'image') return hasPerm('manage') || canReviewTrack('image');
  if (field === 'video' || field === 'vfx') return hasPerm('manage') || canReviewTrack('video');
  return isAdmin();
}

function batchCells(field) {
  return [...batchTable.querySelectorAll(`td[data-batch-field="${field}"]`)];
}

document.addEventListener('pointerdown', event => {
  if (!batchMenu.contains(event.target)) batchMenu.classList.add('hidden');
  const context = document.getElementById('shotContextMenu');
  if (!context.contains(event.target)) context.classList.add('hidden');
}, true);

function showReviewMenu(event, menu) {
  menu.style.overflowY = 'auto';
  menu.style.maxHeight = 'min(260px, 100vh)';
  menu.style.maxWidth = '100vw';
  menu.style.minWidth = 'min(160px, 100vw)';
  menu.style.left = menu.style.top = '0px';
  menu.classList.remove('hidden');
  positionPicker(event, menu, menu.offsetWidth, menu.offsetHeight);
}

function openVfxRecipients(event, shot, onSelect) {
  event.stopPropagation();
  if (!canReviewTrack('vfx')) return;
  const names = new Set([getAssignee(shot, 'vfx'), getAssignee(shot, 'video'), currentRole, ...getVidMakers()]);
  batchMenu.innerHTML = '<div class="picker-title">推送给混制制作人</div>';
  for (const name of names) {
    if (!name || !getUsers().some(user => user.name === name && user.status !== 'pending')) continue;
    const button = document.createElement('button');
    button.dataset.recipient = name;
    button.textContent = name === currentRole ? name + '（本人）' : name;
    button.onclick = () => {
      batchMenu.classList.add('hidden');
      onSelect(name);
    };
    batchMenu.append(button);
  }
  showReviewMenu(event, batchMenu);
}

function addVfxApproval(menu, shots) {
  menu.querySelector('[data-vfx-approve]')?.remove();
  const [shot] = shots;
  if (shots.length !== 1 || !canReviewTrack('vfx') || getActiveVfxStage(shot) !== 'draft'
    || shot.vfx.draft.status === 'locked') return;
  const button = document.createElement('button');
  button.dataset.vfxApprove = '';
  button.textContent = '审核通过并推送给… ▸';
  button.onclick = event => {
    menu.classList.add('hidden');
    openVfxRecipients(event, shot, async maker => {
      const saved = await writeReview('/api/reviews/vfx-approve', { uid: shot.uid, stage: 'draft', maker });
      if (saved) {
        clearCellSelection();
        showToast('已推送混制', maker);
      }
    });
  };
  menu.prepend(button);
}

function appendResetActions(container, track, targets, currentStatus) {
  if (!canBatchField(track)) return;
  const menu = container === batchMenu;
  for (const clearReview of (menu ? [false, true] : [true])) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = clearReview ? '清空（重置状态）' : '切回待制作';
    button.title = clearReview ? '切回待制作并清空该栏位全部审核意见、附图和历史记录，保留制作人和上传文件' : '保留当前审核意见和附图';
    button.disabled = !clearReview && currentStatus === 'todo';
    if (menu) button.dataset.batchStatus = clearReview ? 'clear' : 'todo';
    else button.id = 'btnClearReview';
    button.onclick = async () => {
      if (menu) batchMenu.classList.add('hidden');
      const saved = await writeReview(`/api/reviews/${track}-status`, { targets, status: 'todo', clearReview });
      if (saved && menu) clearCellSelection();
    };
    container.append(button);
  }
}

function openBatchStatusMenu(event, track, shots, selection) {
  if (!isAdmin()) return;
  const episode = getActiveEpisode();
  const targets = shots.map(shot => ({
    uid: shot.uid, shotId: shot.id, episode, trackKey: track,
    stageKey: track === 'vfx' ? getActiveVfxStage(shot) : displayedReviewStage(shot)
  }));
  const label = trackLabels[track];
  const choices = track === 'vfx' ? ['todo', 'rework']
    : track === 'image' ? ['todo', 'pending', 'rework', 'approved'] : videoReviewStatuses;
  batchMenu.innerHTML = `<div class="picker-title">切换 ${targets.length} 项${label}状态</div>` + choices.filter(status => status !== 'todo' && (status !== 'approved' || canReviewTrack(track))).map(status =>
    `<button type="button" data-batch-status="${status}">${getStatusMeta(status, episodeStage || targets[0].stageKey).label}</button>`
  ).join('');
  for (const button of batchMenu.querySelectorAll('[data-batch-status]')) {
    button.onclick = async event => {
      batchMenu.classList.add('hidden');
      if (!canBatchField(track)) return;
      const status = button.dataset.batchStatus;
      if (status === 'rework') {
        openQuickRework(event, targets);
        return;
      }
      const saved = await writeReview(`/api/reviews/${track}-status`, {
        targets: targets.map(({ uid, stageKey }) => ({ uid, stage: stageKey })), status
      });
      if (saved && selection === selShots) clearCellSelection();
    };
  }
  appendResetActions(batchMenu, track, targets.map(({ uid, stageKey }) => ({ uid, stage: stageKey })));
  if (track === 'vfx') addVfxApproval(batchMenu, shots);
  showReviewMenu(event, batchMenu);
}

document.addEventListener('mousedown', event => {
  batchContextPending = false;
  const cell = event.target.closest('#masterTableBody td');
  if (event.target.closest('#makerPickerMenu, #shotContextMenu')) return;
  if (event.button === 0) {
    if (!cell?.dataset.col || cell.dataset.col !== selCol) clearCellSelection();
    return;
  }
  if (event.button !== 2) return;
  if (!cell?.dataset.batchField) {
    if (!cell?.dataset.col || cell.dataset.col !== selCol) clearCellSelection();
    return;
  }
  const field = cell.dataset.batchField;
  if (!canBatchField(field)) { clearCellSelection(); return; }
  event.preventDefault();
  batchMenu.classList.add('hidden');
  document.getElementById('shotContextMenu').classList.add('hidden');
  const id = cell.dataset.shot;
  selShots = new Set(isCellSelected(field, id) ? selShots : [id]);
  selCol = field;
  isDraggingSel = false;
  dragAnchorIdx = -1;
  rightDrag = { field, anchor: id, end: id };
  batchContextPending = true;
  syncSelClasses();
}, true);

function updateRightDrag(cell) {
  if (!cell || cell.dataset.shot === rightDrag.end) return;
  const cells = batchCells(rightDrag.field);
  const from = cells.findIndex(item => item.dataset.shot === rightDrag.anchor);
  const to = cells.indexOf(cell);
  if (from === -1 || to === -1) return;
  rightDrag.end = cell.dataset.shot;
  selShots = new Set(cells.slice(Math.min(from, to), Math.max(from, to) + 1).map(item => item.dataset.shot));
  syncSelClasses();
}

document.addEventListener('mousemove', event => {
  if (rightDrag && (event.buttons & 2)) updateRightDrag(event.target.closest('#masterTableBody td[data-batch-field]'));
});
document.addEventListener('mouseup', event => {
  if (event.button !== 2 || !rightDrag) return;
  updateRightDrag(event.target.closest('#masterTableBody td[data-batch-field]'));
  const { field } = rightDrag;
  rightDrag = null;
  if (!canBatchField(field)) { clearCellSelection(); return; }
  const visible = new Set(batchCells(field).map(cell => cell.dataset.shot));
  const shots = getEpShots().filter(shot => visible.has(shot.id) && selShots.has(shot.id));
  if (!shots.length) { clearCellSelection(); return; }
  if (field === 'id') openShotContextMenu(event, shots);
  else if (field === 'image' || field === 'video' || field === 'vfx') openBatchStatusMenu(event, field, shots, selShots);
  else openMakerMenu(event, field, shots, selShots);
});
document.addEventListener('contextmenu', event => {
  const cell = event.target.closest('#masterTableBody td[data-batch-field]');
  if (batchContextPending || rightDrag) {
    batchContextPending = false;
    event.preventDefault();
    event.stopPropagation();
  } else if (cell && canBatchField(cell.dataset.batchField)) event.preventDefault();
}, true);
window.addEventListener('blur', clearCellSelection);

const QUICK_STATUSES = videoReviewStatuses;
window.openStatusPicker = (event, shotId, stageKey, trackKey, episode = getActiveEpisode(), allowQuickRework = true) => {
  if (!isAdmin()) return;
  event.preventDefault(); event.stopPropagation();
  const menu = document.getElementById('makerPickerMenu');
  const shot = findShot(shotId, episode);
  if (!menu || !shot) return;
  const cell = getCell(shot, stageKey, trackKey);
  if (!cell) return;
  menu.innerHTML = QUICK_STATUSES.filter(status => status !== 'todo' && (trackKey !== 'vfx' || status !== 'director_review') && (allowQuickRework || status !== 'rework')
    && (status !== 'approved' || canReviewTrack(trackKey))).map(status =>
    `<button ${cell.status === status ? `aria-current="true" ${status === 'rework' ? '' : 'disabled'}` : ''} onclick="setQuickStatus(${inlineArg(shotId)},${inlineArg(stageKey)},${inlineArg(trackKey)},${inlineArg(status)},${inlineArg(episode)},event)" style="width:100%;text-align:left;border:none;background:transparent;">${getStatusMeta(status, stageKey).label}</button>`
  ).join('');
  appendResetActions(menu, trackKey, [{ uid: shot.uid, stage: stageKey }], cell.status);
  showReviewMenu(event, menu);
};
window.setQuickStatus = (shotId, stageKey, trackKey, nextStatus, episode = getActiveEpisode(), event) => {
  if (!isAdmin() || !QUICK_STATUSES.includes(nextStatus)) return;
  const shot = findShot(shotId, episode);
  const cell = shot && getCell(shot, stageKey, trackKey);
  if (!cell || (nextStatus === 'approved' && !canReviewTrack(trackKey))) return;
  if (nextStatus === 'todo') {
    batchMenu.classList.add('hidden');
    if (!canBatchField(trackKey)) return;
    return writeReview(`/api/reviews/${trackKey}-status`, {
      targets: [{ uid: shot.uid, stage: stageKey }], status: nextStatus
    });
  }
  if (trackKey === 'vfx' && (nextStatus === 'director_review' || getActiveVfxStage(shot) !== stageKey)) return;
  if (trackKey === 'vfx' && nextStatus === 'approved') {
    document.getElementById('makerPickerMenu')?.classList.add('hidden');
    if (canReviewTrack('vfx') && episode === getActiveEpisode() && getActiveVfxStage(shot) === stageKey) {
      openTaskDrawer(shotId, stageKey, 'vfx', true);
    }
    return;
  }
  if (nextStatus === 'rework') openQuickRework(event, [{ shotId, stageKey, trackKey, episode }]);
  document.getElementById('makerPickerMenu')?.classList.add('hidden');
  if (nextStatus === 'rework' || !recordReviewStatus(shot, stageKey, trackKey, nextStatus)) return;
  const saved = pushState();
  renderAll();
  return saved;
};

const quickReworkForm = document.getElementById('quickRework');
const quickReworkNote = document.getElementById('quickReworkNote');
const quickReworkFiles = document.getElementById('quickReworkFiles');
const quickReworkError = document.getElementById('quickReworkError');
let quickReworkDraft = null;

function positionQuickRework() {
  if (!quickReworkDraft) return;
  const { x, y } = quickReworkDraft;
  const { width, height } = quickReworkForm.getBoundingClientRect();
  quickReworkForm.style.left = `${Math.max(8, Math.min(x + 8, window.innerWidth - width - 8))}px`;
  quickReworkForm.style.top = `${Math.max(8, Math.min(y + 8, window.innerHeight - height - 8))}px`;
}

function renderQuickReworkImages() {
  const list = document.getElementById('quickReworkImages');
  list.replaceChildren(...quickReworkDraft.images.map((item, index) => {
    const figure = document.createElement('figure');
    const img = document.createElement('img');
    img.src = item.preview || item.url;
    img.alt = item.file?.name || '参考图';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `删除参考图 ${index + 1}`);
    remove.disabled = quickReworkDraft.sending;
    remove.onclick = () => {
      if (item.preview) URL.revokeObjectURL(item.preview);
      quickReworkDraft.images.splice(index, 1);
      renderQuickReworkImages();
    };
    figure.append(img, remove);
    return figure;
  }));
  positionQuickRework();
}

function closeQuickRework() {
  if (!quickReworkDraft || quickReworkDraft.sending) return;
  const { images, trigger } = quickReworkDraft;
  for (const item of images) if (item.preview) URL.revokeObjectURL(item.preview);
  quickReworkDraft = null;
  quickReworkForm.classList.add('hidden');
  quickReworkForm.classList.remove('dragging');
  document.getElementById('quickReworkImages').replaceChildren();
  quickReworkForm.reset();
  quickReworkError.textContent = '';
  if (trigger?.isConnected && trigger.getClientRects().length) trigger.focus();
}

function reworkTarget(task) {
  const shot = findShot(task.shotId, task.episode);
  return { shot, cell: shot && getCell(shot, task.stageKey, task.trackKey) };
}

function applyRework(shot, cell, task, { comment, images = [], action, pushLy, withImage }) {
  comment = comment.trim() || defaultReworkComment(task.stageKey);
  cell.latestComment = comment;
  cell.latestImages = images;
  if (pushLy) {
    shot.ly.animFixState = 'needs_fix';
    shot.ly.animFixNote = comment;
  }
  recordReviewStatus(shot, task.stageKey, task.trackKey, 'rework', { action, comment, images, allowSame: true });
  if (withImage) {
    const message = comment;
    const image = shot.stages[task.stageKey].image;
    recordStatusChange(image, 'wait_confirm', { action: '视频审核退回待确认', comment: message, images, allowSame: true });
    image.escalatedFromVideo = true;
    image.latestComment = `🚨[视审退回·待确认] ${message}`;
    image.latestImages = images;
  }
}

async function submitDrawerRework(task, cell, note, action, options = {}) {
  if (drawerReworkTask || task.pendingCommentUploads || selectedTask !== task || !canReviewTrack(task.trackKey)) return;
  const target = reworkTarget(task);
  if (target.cell !== cell) return;
  drawerReworkTask = task;
  const panel = document.getElementById('dwActionPanel');
  for (const control of panel.querySelectorAll('button, input, textarea')) control.disabled = true;
  try {
    applyRework(target.shot, cell, task, { ...options, comment: note, action });
    const saved = await pushState();
    if (saved && selectedTask === task) {
      window._draftCommentText = '';
      commentImages = [];
      task.pushLy = false;
    }
  } finally {
    drawerReworkTask = null;
    if (selectedTask === task) renderDrawer();
  }
}

function bindDrawerRework(buttonId, inputId, cell, action) {
  const task = selectedTask;
  const input = document.getElementById(inputId);
  input.value = window._draftCommentText || '';
  input.oninput = () => { window._draftCommentText = input.value; };
  const button = document.getElementById(buttonId);
  button.disabled = drawerReworkTask === task;
  button.onclick = () => submitDrawerRework(task, cell, input.value, action);
}

function quickReworkTarget(task) {
  if (task.precheck) {
    const shot = findShot(task.shotId, task.episode);
    return shot?.uid === task.uid && ReelStatus.canPrecheck(getCurrentUser(), shot)
      ? { shot, cell: shot.precheck || {} } : null;
  }
  const { shot, cell } = reworkTarget(task);
  if (!cell || (task.uid && task.uid !== shot.uid) || !canBatchField(task.trackKey)) return null;
  const editable = task.trackKey === 'vfx' ? getActiveVfxStage(shot) === task.stageKey
    : hasReviewStageStarted(shot, task.stageKey) && !isHandedOff(shot, task.stageKey)
      && (task.trackKey !== 'video' || getActiveVfxStage(shot) === 'done');
  return editable ? { shot, cell } : null;
}

function openQuickRework(event, tasks) {
  if (!tasks.length || quickReworkDraft?.sending) return;
  const targets = [];
  for (const task of tasks) {
    const target = quickReworkTarget(task);
    if (!target) return;
    const { shot, cell } = target;
    targets.push({
      task: { ...task, uid: shot.uid }, status: cell.status, version: cell.version, historyLength: cell.history?.length || 0
    });
  }
  event?.stopPropagation();
  closeQuickRework();
  const trigger = event?.currentTarget;
  const rect = trigger?.getBoundingClientRect();
  quickReworkDraft = {
    targets, actorId: currentUserId,
    x: event?.clientX || rect?.left || window.innerWidth / 2,
    y: event?.clientY || rect?.bottom || window.innerHeight / 2,
    trigger, images: []
  };
  quickReworkNote.value = '';
  const scope = tasks.length === 1 ? tasks[0].shotId : `${tasks.length} 个镜头`;
  document.getElementById('quickReworkTitle').textContent = `${scope} · 返修意见`;
  quickReworkForm.classList.remove('hidden');
  renderQuickReworkImages();
  quickReworkNote.focus();
}

function addQuickReworkFiles(files) {
  if (!quickReworkDraft || quickReworkDraft.sending) return;
  for (const file of files) {
    if (file.type.startsWith('image/') && file.size <= 20 * 1024 * 1024) {
      quickReworkDraft.images.push({ file, preview: URL.createObjectURL(file) });
    } else {
      quickReworkError.textContent = '请选择不超过 20 MB 的图片';
    }
  }
  renderQuickReworkImages();
}

quickReworkForm.onpaste = event => {
  const files = Array.from(event.clipboardData?.files || []).filter(file => file.type.startsWith('image/'));
  if (!files.length) return;
  event.preventDefault();
  addQuickReworkFiles(files);
};
quickReworkForm.ondragover = event => { event.preventDefault(); quickReworkForm.classList.add('dragging'); };
quickReworkForm.ondragleave = event => {
  if (!quickReworkForm.contains(event.relatedTarget)) quickReworkForm.classList.remove('dragging');
};
quickReworkForm.ondrop = event => {
  event.preventDefault();
  quickReworkForm.classList.remove('dragging');
  addQuickReworkFiles(event.dataTransfer.files);
};
quickReworkFiles.onchange = () => { addQuickReworkFiles(quickReworkFiles.files); quickReworkFiles.value = ''; };
document.getElementById('quickReworkPick').onclick = () => quickReworkFiles.click();
document.getElementById('quickReworkCancel').onclick = closeQuickRework;
quickReworkNote.onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    quickReworkForm.requestSubmit();
  }
};
window.addEventListener('resize', positionQuickRework);

function setQuickReworkSending(draft, sending) {
  draft.sending = sending;
  for (const control of quickReworkForm.querySelectorAll('button,input,textarea')) control.disabled = sending;
}

quickReworkForm.onsubmit = async event => {
  event.preventDefault();
  const draft = quickReworkDraft;
  if (!draft || draft.sending) return;
  const comment = quickReworkNote.value.trim();
  function currentTargets() {
    return draft.targets.map(({ task, status, version, historyLength }) => {
      const target = quickReworkTarget(task);
      if (!target || draft.actorId !== currentUserId) throw new Error('镜头或审核权限已变更');
      const { cell } = target;
      if (cell.status !== status || cell.version !== version || (cell.history?.length || 0) !== historyLength) {
        throw new Error('审核项已被更新，请取消后重新打开');
      }
      return { ...target, task };
    });
  }
  setQuickReworkSending(draft, true);
  quickReworkError.textContent = '';
  try {
    const first = currentTargets()[0].task;
    const precheckUid = first.precheck ? first.uid : null;
    for (const item of draft.images) {
      if (!item.url) item.url = await uploadCommentImage(item.file, precheckUid);
    }
    const images = draft.images.map(item => item.url);
    const targets = currentTargets();
    let saved;
    if (precheckUid) {
      saved = await writeReview('/api/precheck', { uid: precheckUid, status: 'rework', comment, images });
    } else {
      for (const { shot, cell, task } of targets) {
        applyRework(shot, cell, task, { comment, images, action: '返修意见' });
      }
      saved = await pushState();
    }
    if (!saved) throw new Error('返修未保存，请重试');
    setQuickReworkSending(draft, false);
    closeQuickRework();
    renderAll();
  } catch (err) {
    setQuickReworkSending(draft, false);
    quickReworkError.textContent = err.message;
    positionQuickRework();
  }
};
