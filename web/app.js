// ReelSync (镜联) Client App — 100% 本地零外网依赖 + WebSocket 局域网实时联动
const IS_TODO_ONLY = new URLSearchParams(location.search).get('mode') === 'todo';
const IS_OFFLINE = location.protocol === 'file:' || new URLSearchParams(location.search).get('offline') === '1';

let db = null;
let currentRole = localStorage.getItem('reelsync_role') || '';
let activePage = 'main';
let activeEpisode = localStorage.getItem('reelsync_episode') || '';
let filters = { ly: '', vfx: '', imgMaker: '', imgComment: '', vidMaker: '', vidComment: '' };
let drawerMode = null, compareMode = false, selectedTask = null, activeFileIndex = 0;
let viewingVersionIdx = null, verCompareMode = false, vidSyncOffset = 0, cmpLeftIdx = 0, cmpRightIdx = 0;
let stagedFiles = [], commentImages = [];
let submitting = false;
let lyFrame = 1, lyPlaying = false, lyTimer = null;
let selCol = null, selShots = new Set(), isDraggingSel = false, dragAnchorIdx = -1, internalClip = [];
let ctxTargetShots = [];

const STAGES = [{ key: 'draft', label: '初稿' }, { key: 'screening', label: '审片' }, { key: 'director', label: '导审' }];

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

async function fetchJSON(url, options) {
  const response = await fetch(url, options);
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
  db = state;
  if (window.reelDesktop?.syncAdminsCache) {
    const admins = db.users
      .filter(u => u.status !== 'pending' && (u.perms?.all || u.perms?.manage))
      .map(u => ({ phone: u.phone, password: u.password, name: u.name }));
    window.reelDesktop.syncAdminsCache(admins);
  }
  renderAll();
}

function pushState(notify = null) {
  if (!db) return Promise.resolve(false);
  writeQueue ??= { rev: db._rev || 0, tail: Promise.resolve(), count: 0, failed: false };
  const queue = writeQueue;
  const nextState = structuredClone(db);
  const actor = currentRole;
  queue.count++;
  queue.tail = queue.tail.then(async () => {
    try {
      if (queue.failed) return false;
      const result = await fetchJSON('/api/state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ nextState, notify, actor, baseRev: queue.rev })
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
    if (el) { el.textContent = lanUrl ? `● 主控地址 ${lanUrl}` : '● 已联机'; el.className = 'badge b-green'; }
  };
  socket.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg?.type === 'state:sync') acceptState(msg.payload);
    else if (msg?.type === 'notify' && msg.payload) showToast(msg.payload.title, msg.payload.body);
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

function showToast(title, body) {
  const c = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = 'toast';
  const heading = document.createElement('strong');
  heading.textContent = `🔔 ${title}`;
  const message = document.createElement('div');
  message.textContent = body;
  message.style.cssText = 'color:var(--muted);margin-top:3px;';
  el.append(heading, message);
  c.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

// ==================== 3. 权限与状态辅助 ====================
function getUsers() {
  return (db && Array.isArray(db.users)) ? db.users : [];
}
function getCurrentUser() {
  return getUsers().find(u => u.name === currentRole && u.status !== 'pending') || null;
}
function hasPerm(permKey) {
  const u = getCurrentUser();
  if (!u || !u.perms) return false;
  return Boolean(u.perms.all || u.perms[permKey]);
}
function isAdmin() {
  return hasPerm('all') || hasPerm('manage') || hasPerm('imgReview') || hasPerm('vidReview');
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
function getReviewer(tk) { return tk === 'image' ? '图片组长' : '视频组长'; }
function getAssignee(shot, tk) { return tk === 'image' ? shot.imgAssignee : (tk === 'vfx' ? (shot.vfxAssignee || shot.vidAssignee) : shot.vidAssignee); }
function isStageDone(shot, sk) { return shot.stages[sk].image.status === 'approved' && shot.stages[sk].video.status === 'approved'; }
function getActiveStageKey(shot) {
  if (!isStageDone(shot, 'draft')) return 'draft';
  if (!isStageDone(shot, 'screening')) return 'screening';
  if (!isStageDone(shot, 'director')) return 'director';
  return 'done';
}
function getActiveVfxKey(shot) {
  if (shot.vfx.draft.status !== 'approved') return 'draft';
  if (shot.vfx.director.status !== 'approved') return 'director';
  return 'done';
}
function getCell(shot, sk, tk) { return tk === 'vfx' ? shot.vfx[sk] : shot.stages[sk][tk]; }

function getStatusMeta(status, stageKey) {
  if (status === 'rework') {
    if (stageKey === 'screening') return { label: '审片修改', cls: 'b-orange' };
    if (stageKey === 'director') return { label: '导审修改中', cls: 'b-fuchsia' };
    return { label: '返修中', cls: 'b-red' };
  }
  const map = {
    locked: { label: '待前置通过', cls: 'b-muted' },
    todo: { label: '待制作', cls: 'b-blue' },
    pending: { label: '待审核', cls: 'b-amber' },
    wait_confirm: { label: '待确认', cls: 'b-cyan' },
    director_review: { label: '导审', cls: 'b-purple' },
    upscale_1080: { label: '升1080', cls: 'b-cyan' },
    pending_1080: { label: '1080待审', cls: 'b-amber' },
    approved: { label: '已完成', cls: 'b-green' }
  };
  return map[status] || map.locked;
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
    draft: { status: 'todo', version: 0, files: [], history: [], latestComment: '', latestImages: [] },
    director: { status: 'locked', version: 0, files: [], history: [], latestComment: '', latestImages: [] }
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
  const lbl = document.getElementById('currentUserLabel');
  if (getCurrentUser()) {
    lbl.textContent = `👤 ${currentRole}`;
    document.getElementById('loginModal').classList.add('hidden');
    return;
  }
  currentRole = '';
  lbl.textContent = '👤 未登录';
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
  const defEp = db?.config?.episode || 'EP401';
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
    const cnt = (db.shots || []).filter(s => (s.episode || defEp) === ep).length;
    return `<div class="ep-item ${ep === cur ? 'active' : ''}" onclick="switchEpisode(${inlineArg(ep)})">
      <span class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(ep)}</span>
      <span style="display:flex;align-items:center;gap:4px;">
        <span class="badge b-muted" style="padding:1px 5px;font-size:10px;">${cnt}</span>
        ${admin && eps.length > 1 ? `<span onclick="event.stopPropagation();deleteEpisode(${inlineArg(ep)})" title="删除该集" style="color:#f87171;font-size:11px;padding:0 2px;">✕</span>` : ''}
      </span>
    </div>`;
  }).join('');
}
window.switchEpisode = (ep) => {
  closeDrawer();
  activeEpisode = ep;
  localStorage.setItem('reelsync_episode', ep);
  selCol = null; selShots.clear();
  dragAnchorIdx = -1; isDraggingSel = false;
  renderAll();
};
window.deleteEpisode = (ep) => {
  if (!isAdmin()) return;
  if (!db.config.episodes || db.config.episodes.length <= 1) return showToast('无法删除', '至少保留 1 集');
  if (!confirm(`确定删除集数【${ep}】及其下所有镜头吗？`)) return;
  const defEp = db.config.episode || 'EP401';
  db.config.episodes = db.config.episodes.filter(x => x !== ep);
  db.shots = db.shots.filter(s => (s.episode || defEp) !== ep);
  if (db.config.episode === ep) db.config.episode = db.config.episodes[0];
  if (activeEpisode === ep) { activeEpisode = db.config.episodes[0]; localStorage.setItem('reelsync_episode', activeEpisode); }
  pushState({ title: '已删除集数', body: `已删除 ${ep}` });
};

function renderFilterCounts() {
  const epShots = getEpShots();
  const total = epShots.length;
  const lyFix = epShots.filter(s => s.ly.animFixState !== 'none').length;
  const vfxYes = epShots.filter(s => s.hasVfx).length;
  const setOpts = (id, list) => {
    const sel = document.getElementById(id); if (!sel) return; const cur = sel.value;
    sel.innerHTML = list.map(([v, t]) => `<option value="${escapeHtml(v)}" ${v === cur ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('');
  };
  setOpts('colFilterLy', [['', `全部 (${total})`], ['fix', `需返修/待确认 (${lyFix})`]]);
  setOpts('colFilterVfx', [['', `全部 (${total})`], ['yes', `仅特效 (${vfxYes})`], ['no', `非特效 (${total - vfxYes})`]]);
  setOpts('colFilterImgMaker', [['', `全部 (${total})`], ...getImgMakers().map(u => [u, `${u} (${epShots.filter(s => s.imgAssignee === u).length})`])]);
  setOpts('colFilterVidMaker', [['', `全部 (${total})`], ...getVidMakers().map(u => [u, `${u} (${epShots.filter(s => s.vidAssignee === u || (s.hasVfx && s.vfxAssignee === u)).length})`])]);

  let iH = 0, iN = 0, iU = 0, iR = 0, vH = 0, vN = 0, vU = 0;
  epShots.forEach(s => {
    const ak = getActiveStageKey(s);
    if (ak !== 'done') {
      const ic = s.stages[ak].image, vc = s.stages[ak].video;
      if (ic.latestComment) iH++; else iN++;
      if (ic.status !== 'approved') iU++;
      if (ic.status === 'rework' || ic.status === 'wait_confirm' || ic.escalatedFromVideo) iR++;
      if (vc.latestComment) vH++; else vN++;
      if (vc.status !== 'approved') vU++;
    }
  });
  setOpts('colFilterImgComment', [['', `全部 (${total})`], ['has', `有意见 (${iH})`], ['none', `无意见 (${iN})`], ['unapproved', `未通过 (${iU})`], ['rework', `返修/退回 (${iR})`]]);
  setOpts('colFilterVidComment', [['', `全部 (${total})`], ['has', `有意见 (${vH})`], ['none', `无意见 (${vN})`], ['unapproved', `未通过 (${vU})`]]);
}

function renderMasterTable() {
  renderFilterCounts();
  const tbody = document.getElementById('masterTableBody');
  const admin = isAdmin();
  const optHtml = (arr, sel) => `<option value="" ${!sel ? 'selected' : ''}>未分配</option>` + arr.map(u => `<option value="${escapeHtml(u)}" ${u === sel ? 'selected' : ''}>${escapeHtml(u)}</option>`).join('');

  const list = getEpShots().filter(shot => {
    if (colExcluded.vfx.has(shot.hasVfx ? 'yes' : 'no')) return false;
    if (colExcluded.ly.has(shot.ly.animFixState !== 'none' ? 'fix' : 'ok')) return false;
    if (colExcluded.imgMaker.has(shot.imgAssignee || '')) return false;
    const vmVal = (shot.hasVfx && getActiveVfxKey(shot) !== 'done') ? (shot.vfxAssignee || shot.vidAssignee || '') : (shot.vidAssignee || '');
    if (colExcluded.vidMaker.has(vmVal)) return false;
    const ak = getActiveStageKey(shot);
    if (filters.ly === 'fix' && shot.ly.animFixState === 'none') return false;
    if (filters.vfx === 'yes' && !shot.hasVfx) return false;
    if (filters.vfx === 'no' && shot.hasVfx) return false;
    if (filters.imgMaker && shot.imgAssignee !== filters.imgMaker) return false;
    if (filters.vidMaker && shot.vidAssignee !== filters.vidMaker && !(shot.hasVfx && shot.vfxAssignee === filters.vidMaker)) return false;
    if (ak !== 'done') {
      const ic = shot.stages[ak].image, vc = shot.stages[ak].video;
      if (filters.imgComment === 'has' && !ic.latestComment) return false;
      if (filters.imgComment === 'none' && ic.latestComment) return false;
      if (filters.imgComment === 'unapproved' && ic.status === 'approved') return false;
      if (filters.imgComment === 'rework' && ic.status !== 'rework' && ic.status !== 'wait_confirm' && !ic.escalatedFromVideo) return false;
      if (filters.vidComment === 'has' && !vc.latestComment) return false;
      if (filters.vidComment === 'none' && vc.latestComment) return false;
      if (filters.vidComment === 'unapproved' && vc.status === 'approved') return false;
    }
    return true;
  });

  const stageCls = { draft: 'b-blue', screening: 'b-amber', director: 'b-purple', done: 'b-green' };

  tbody.innerHTML = list.map(shot => {
    const ak = getActiveStageKey(shot);
    const stLabel = ak === 'done' ? '✅ 完成' : STAGES.find(x => x.key === ak).label;
    const lyCls = shot.ly.animFixState === 'needs_fix' ? 'alert-red' : (shot.ly.animFixState === 'wait_img_reviewer' ? 'alert-amber' : '');
    const lyTag = shot.ly.animFixState === 'needs_fix' ? '<span style="color:#f87171;font-weight:600;">🔴 拍屏返修</span>' : (shot.ly.animFixState === 'wait_img_reviewer' ? '<span style="color:#fbbf24;font-weight:600;">🟠 待图审确认</span>' : '<span style="color:var(--muted);">正常</span>');

    const vfxAk = shot.hasVfx ? getActiveVfxKey(shot) : 'done';
    const vfxInProg = shot.hasVfx && vfxAk !== 'done';
    const vfxDone = shot.hasVfx && !vfxInProg;
    const vfxSame = vfxDone && (!shot.vfxAssignee || shot.vfxAssignee === shot.vidAssignee);
    const vfxDiff = vfxDone && shot.vfxAssignee && shot.vfxAssignee !== shot.vidAssignee;

    const vidMakerCell = vfxInProg
      ? `<div style="min-height:22px;" ondblclick="openMakerPicker(event,${inlineArg(shot.id)},'vfxAssignee')" oncontextmenu="openMakerPicker(event,${inlineArg(shot.id)},'vfxAssignee')"><div style="color:#fbbf24;font-size:10px;">✨特效</div>${escapeHtml(getAssignee(shot, 'vfx') || '')}</div>`
      : `<div style="min-height:22px;" ondblclick="openMakerPicker(event,${inlineArg(shot.id)},'vidAssignee')" oncontextmenu="openMakerPicker(event,${inlineArg(shot.id)},'vidAssignee')">${escapeHtml(shot.vidAssignee || '')}${vfxSame ? '<div style="margin-top:2px;"><span class="badge b-amber" style="font-size:10px;padding:1px 5px;">✨兼特效</span></div>' : ''}${vfxDiff ? `<div style="margin-top:2px;color:#fbbf24;font-size:10px;">✨${escapeHtml(shot.vfxAssignee)}</div>` : ''}</div>`;

    const renderSub = (tk) => {
      if (ak === 'done') return `<div style="text-align:center;color:#34d399;padding:8px;">✅ 导审通过</div>`;
      const cell = shot.stages[ak][tk], meta = getStatusMeta(cell.status, ak);
      const stClick = (admin && tk === 'video') ? `onclick="event.stopPropagation();openStatusPicker(event,${inlineArg(shot.id)},${inlineArg(ak)},'video')" title="点击切换状态" style="cursor:pointer;"` : '';
      return `<div class="sub-card ${tk === 'image' && cell.escalatedFromVideo ? 'alert-red' : ''}" style="max-width:240px;" onclick="openTaskDrawer(${inlineArg(shot.id)},${inlineArg(ak)},${inlineArg(tk)})">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;"><span class="badge ${meta.cls}" ${stClick}>${meta.label}${admin && tk === 'video' ? ' ▾' : ''}</span></div>
        ${cell.latestComment ? `<div class="comment-box" style="white-space:normal;word-break:break-word;">${escapeHtml(cell.latestComment)}${renderThumbStrip(cell.latestImages)}</div>` : ''}
      </div>`;
    };

    const collapsedVfx = vfxDone
      ? `<details style="margin-bottom:6px;border:1px solid rgba(245,158,11,0.35);border-radius:6px;background:rgba(245,158,11,0.06);font-size:11px;"><summary style="padding:4px 8px;cursor:pointer;color:#fbbf24;font-weight:600;">✨ 特效意见（已通过 · 点击展开/折叠）</summary><div onclick="openTaskDrawer(${inlineArg(shot.id)},'director','vfx')" style="padding:6px 8px;border-top:1px solid rgba(245,158,11,0.2);cursor:pointer;">${escapeHtml(shot.vfx.director.latestComment || shot.vfx.draft.latestComment || '特效已通过')}${renderThumbStrip(shot.vfx.director.latestImages)}</div></details>` : '';

    const vidReviewCell = vfxInProg
      ? (() => {
          const vc = shot.vfx[vfxAk], vm = getStatusMeta(vc.status, vfxAk);
          const vstClick = admin ? `onclick="event.stopPropagation();openStatusPicker(event,${inlineArg(shot.id)},${inlineArg(vfxAk)},'vfx')" title="点击切换状态" style="cursor:pointer;"` : '';
          return `<div class="sub-card alert-amber" style="max-width:240px;" onclick="openTaskDrawer(${inlineArg(shot.id)},${inlineArg(vfxAk)},'vfx')"><div style="display:flex;justify-content:space-between;gap:6px;"><span style="color:#fbbf24;font-weight:600;">特效·${vfxAk === 'draft' ? '初稿' : '导审'}</span><span class="badge ${vm.cls}" ${vstClick}>${vm.label}${admin ? ' ▾' : ''}</span></div>${vc.latestComment ? `<div class="comment-box" style="white-space:normal;word-break:break-word;">${escapeHtml(vc.latestComment)}${renderThumbStrip(vc.latestImages)}</div>` : ''}</div>`;
        })()
      : `${collapsedVfx}${renderSub('video')}`;

    const defBadges = (shot.deferredIssues || []).filter(d => !d.resolved).map(d => `<span class="badge b-amber" style="margin-top:4px;">📌 留待${d.targetStage === 'screening' ? '审片' : '导审'}</span>`).join('');

    const noteHtml = shot.note
      ? `<div style="margin-top:4px;font-size:11px;color:#cbd5e1;font-weight:400;word-break:break-word;cursor:${admin ? 'pointer' : 'default'};" ${admin ? `onclick="event.stopPropagation();editShotNote(${inlineArg(shot.id)})"` : ''}>${escapeHtml(shot.note)}</div>`
      : '';
    const vfxBadgeBtn = admin
      ? `<button onclick="event.stopPropagation();toggleVfx(${inlineArg(shot.id)})" title="点击切换是否含特效" style="padding:1px 5px;font-size:10px;${shot.hasVfx ? 'background:rgba(245,158,11,0.2);border-color:rgba(245,158,11,0.5);color:#fbbf24;' : 'opacity:0.45;'}">✨${shot.hasVfx ? '特效' : ''}</button>`
      : (shot.hasVfx ? `<span class="badge b-amber" style="padding:1px 5px;font-size:10px;">✨ 特效</span>` : '');
    const noteAddBtn = admin ? `<button onclick="event.stopPropagation();editShotNote(${inlineArg(shot.id)})" title="编辑备注" style="padding:1px 4px;font-size:10px;opacity:0.5;border:none;background:transparent;">📝</button>` : '';

    return `<tr>
      <td data-col="id" data-shot="${escapeHtml(shot.id)}" onmousedown="onCellMouseDown(event,'id',${inlineArg(shot.id)})" onmouseenter="onCellMouseEnter('id',${inlineArg(shot.id)})" oncontextmenu="onShotContextMenu(event,${inlineArg(shot.id)})" class="mono cursor-cell ${isCellSelected('id', shot.id) ? 'cell-selected' : ''}" style="font-weight:700;">
        <div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;"><span>${escapeHtml(shot.id)}</span>${vfxBadgeBtn}${noteAddBtn}</div>
        <div style="margin-top:4px;"><span class="badge ${stageCls[ak]}">${stLabel}</span>${defBadges}</div>
        ${noteHtml}
      </td>
      <td><div class="sub-card ${lyCls}" onclick="openLyDrawer(${inlineArg(shot.id)})"><div style="display:flex;justify-content:space-between;"><span>📁 ${escapeHtml(shot.ly.folder)}</span><span style="color:#60a5fa;">▶</span></div><div style="margin-top:4px;">${lyTag}</div></div></td>
      <td data-col="imgAssignee" data-shot="${escapeHtml(shot.id)}" onmousedown="onCellMouseDown(event,'imgAssignee',${inlineArg(shot.id)})" ondblclick="openMakerPicker(event,${inlineArg(shot.id)},'imgAssignee')" oncontextmenu="openMakerPicker(event,${inlineArg(shot.id)},'imgAssignee')" onmouseenter="onCellMouseEnter('imgAssignee',${inlineArg(shot.id)})" class="col-maker cursor-cell ${isCellSelected('imgAssignee', shot.id) ? 'cell-selected' : ''}">
        <div style="min-height:22px;" ondblclick="openMakerPicker(event,${inlineArg(shot.id)},'imgAssignee')" oncontextmenu="openMakerPicker(event,${inlineArg(shot.id)},'imgAssignee')">${escapeHtml(shot.imgAssignee || '')}</div>
      </td>
      <td>${renderSub('image')}</td>
      <td data-col="vidAssignee" data-shot="${escapeHtml(shot.id)}" onmousedown="onCellMouseDown(event,'vidAssignee',${inlineArg(shot.id)})" ondblclick="openMakerPicker(event,${inlineArg(shot.id)},'vidAssignee')" oncontextmenu="openMakerPicker(event,${inlineArg(shot.id)},'vidAssignee')" onmouseenter="onCellMouseEnter('vidAssignee',${inlineArg(shot.id)})" class="col-maker cursor-cell ${isCellSelected('vidAssignee', shot.id) ? 'cell-selected' : ''}">${vidMakerCell}</td>
      <td>${vidReviewCell}</td>
    </tr>`;
  }).join('') + (admin ? `<tr><td data-col="id" data-shot="__NEW__" onmousedown="onCellMouseDown(event,'id','__NEW__')" class="mono cursor-cell ${isCellSelected('id', '__NEW__') ? 'cell-selected' : ''}" style="color:#60a5fa;">+ Ctrl+V 粘贴新镜头</td><td colspan="5" style="color:var(--muted);">单击此处按 Ctrl+V 可粘贴 Excel 整列镜头号</td></tr>` : '');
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
let lyDrawId = 0;
function drawLyCanvas(shot) {
  if (!shot) return;
  lyCtx.clearRect(0, 0, 460, 240); lyCtx.fillStyle = '#111827'; lyCtx.fillRect(0, 0, 640, 360);
  const f = lyFrame = Math.min(lyFrame, shot.ly.totalFrames || 48);
  const frames = shot.ly.frames || [];
  const drawId = ++lyDrawId;
  if (frames[f - 1]) {
    const img = new Image(); img.onload = () => { if (drawId === lyDrawId) lyCtx.drawImage(img, 0, 0, 640, 360); }; img.src = `/api/media?p=${encodeURIComponent(frames[f - 1])}`;
  } else {
    const t = (f - 1) / Math.max(1, (shot.ly.totalFrames || 48) - 1);
    lyCtx.fillStyle = '#3b82f6'; lyCtx.beginPath(); lyCtx.arc(80 + t * 300, 120, 24, 0, Math.PI * 2); lyCtx.fill();
    lyCtx.fillStyle = '#f8fafc'; lyCtx.font = 'bold 13px monospace'; lyCtx.fillText(`LY · ${shot.id} · F${String(f).padStart(3, '0')}`, 18, 28);
  }
  document.getElementById('lyFrameCounter').textContent = `F${String(f).padStart(3, '0')} / F${shot.ly.totalFrames || 48}`;
  document.getElementById('lyScrubber').max = shot.ly.totalFrames || 48;
  document.getElementById('lyScrubber').value = f;
}

function stopLy() { lyDrawId++; lyPlaying = false; if (lyTimer) clearInterval(lyTimer); lyTimer = null; document.getElementById('btnLyPlay').textContent = '▶ 播放'; }
document.getElementById('btnLyPlay').onclick = () => {
  const s = getSelectedShot();
  if (lyPlaying) { stopLy(); drawLyCanvas(s); return; }
  if (!s) return;
  lyPlaying = true; document.getElementById('btnLyPlay').textContent = '⏸ 暂停';
  lyTimer = setInterval(() => {
    const shot = getSelectedShot();
    if (!shot) { stopLy(); return; }
    lyFrame = lyFrame >= (shot.ly.totalFrames || 48) ? 1 : lyFrame + 1;
    drawLyCanvas(shot);
  }, 60);
};
document.getElementById('btnLyPrev').onclick = () => { stopLy(); lyFrame = Math.max(1, lyFrame - 1); drawLyCanvas(getSelectedShot()); };
document.getElementById('btnLyNext').onclick = () => { stopLy(); const s = getSelectedShot(); lyFrame = Math.min(s.ly.totalFrames || 48, lyFrame + 1); drawLyCanvas(s); };
document.getElementById('lyScrubber').oninput = (e) => { stopLy(); lyFrame = +e.target.value; drawLyCanvas(getSelectedShot()); };
document.getElementById('btnMarkLyFrame').onclick = () => {
  const s = getSelectedShot();
  if (!s.ly.markedFrames.includes(lyFrame)) { s.ly.markedFrames.push(lyFrame); s.ly.markedFrames.sort((a, b) => a - b); pushState(); }
};
lyCanvas.ondragstart = (e) => {
  const s = getSelectedShot();
  const fp = (s.ly.frames || [])[lyFrame - 1];
  if (window.reelDesktop && fp) { e.preventDefault(); window.reelDesktop.startFileDrag(fp); }
  if (!s.ly.markedFrames.includes(lyFrame)) { s.ly.markedFrames.push(lyFrame); pushState(); }
};

// 审核画布红笔批注
const rCanvas = document.getElementById('reviewCanvas'), rCtx = rCanvas.getContext('2d');
let isDrawing = false, curStroke = null;
function getCurFile() {
  if (drawerMode !== 'task' || !selectedTask) return null;
  const shot = getSelectedShot();
  if (!shot) return null;
  const cell = getCell(shot, selectedTask.stageKey, selectedTask.trackKey);
  const files = cell.versions?.[viewingVersionIdx]?.files || cell.files;
  return files?.[activeFileIndex] || null;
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
  if (e.button !== 0 || viewingVersionIdx !== null) return;
  const f = getCurFile(); if (!f) return;
  const r = rCanvas.getBoundingClientRect();
  isDrawing = true; curStroke = [{ x: (e.clientX - r.left) * (520 / r.width), y: (e.clientY - r.top) * (270 / r.height) }];
  f.strokes = f.strokes || []; f.strokes.push(curStroke);
};
rCanvas.onmousemove = (e) => {
  if (!isDrawing) return;
  const r = rCanvas.getBoundingClientRect();
  curStroke.push({ x: (e.clientX - r.left) * (520 / r.width), y: (e.clientY - r.top) * (270 / r.height) });
  drawReviewCanvas();
};
window.addEventListener('mouseup', () => { isDrawing = false; });
document.getElementById('btnUndoDraw').onclick = () => { const f = getCurFile(); if (f && f.strokes?.length) { f.strokes.pop(); drawReviewCanvas(); } };
document.getElementById('btnClearDraw').onclick = () => { const f = getCurFile(); if (f) { f.strokes = []; drawReviewCanvas(); } };
document.getElementById('btnDragOriginal').ondragstart = (e) => {
  const f = getCurFile();
  const fp = f?.diskPath || f?.path;
  if (window.reelDesktop && fp) { e.preventDefault(); window.reelDesktop.startFileDrag(fp); }
  else showToast('拖出原图', fp || '当前文件尚未归档到共享盘，无法拖出原图');
};
window.openLyDrawer = (id) => { closeDrawer(); lyFrame = 1; drawerMode = 'ly'; compareMode = false; verCompareMode = false; selectedTask = { episode: getActiveEpisode(), shotId: id }; document.getElementById('drawerOverlay').classList.remove('hidden'); document.getElementById('sideDrawer').classList.remove('hidden'); renderDrawer(); };
window.openTaskDrawer = (id, sk, tk) => { closeDrawer(); lyFrame = 1; drawerMode = 'task'; compareMode = false; verCompareMode = false; selectedTask = { episode: getActiveEpisode(), shotId: id, stageKey: sk, trackKey: tk }; activeFileIndex = 0; viewingVersionIdx = null; stagedFiles = []; commentImages = []; document.getElementById('drawerOverlay').classList.remove('hidden'); document.getElementById('sideDrawer').classList.remove('hidden'); renderDrawer(); };
window.closeDrawer = () => {
  stopLy();
  reviewDrawId++;
  isDrawing = false;
  window._draftCommentText = '';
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
  document.getElementById('drawerOverlay').classList.add('hidden');
  document.getElementById('sideDrawer').classList.add('hidden');
};
document.getElementById('btnToggleCompare').onclick = () => { compareMode = !compareMode; renderDrawer(); };

function renderDrawer() {
  if (!selectedTask || !db) return;
  const shot = getSelectedShot();
  if (!shot) { closeDrawer(); return; }
  const drawer = document.getElementById('sideDrawer'), lyPane = document.getElementById('lyPane'), reviewPane = document.getElementById('reviewPane');
  const isLightTable = Boolean(compareMode || verCompareMode);
  drawer.classList.toggle('light-table', isLightTable);
  drawer.classList.toggle('wide', !isLightTable && compareMode);
  document.getElementById('visualGrid').style.gridTemplateColumns = compareMode ? '1fr 1fr' : '1fr';
  document.getElementById('dwShotId').textContent = shot.id;

  // 保留问题清单
  const defBox = document.getElementById('dwDeferredBox');
  if (shot.deferredIssues?.length) {
    defBox.classList.remove('hidden');
    document.getElementById('dwDeferredList').innerHTML = shot.deferredIssues.map(d => `<div style="display:flex;justify-content:space-between;gap:8px;${d.resolved ? 'opacity:0.5;text-decoration:line-through;' : ''}"><span><b>[留待${d.targetStage === 'screening' ? '审片' : '导审'}]</b> ${escapeHtml(d.from)}：${escapeHtml(d.text)}</span><button onclick="toggleDeferred(${inlineArg(shot.id)},${Number(d.id)})">${d.resolved ? '已解决' : '标记解决'}</button></div>`).join('');
  } else defBox.classList.add('hidden');

  // LY 拍屏返修流转决策
  const lyBox = document.getElementById('lyFixFlowBox');
  if (shot.ly.animFixState === 'needs_fix') {
    lyBox.className = 'card'; lyBox.style.borderColor = '#ef4444';
    lyBox.innerHTML = `<div style="color:#f87171;font-weight:600;margin-bottom:6px;">🔴 拍屏需返修：${escapeHtml(shot.ly.animFixNote)}</div><button class="btn-danger" onclick="markLyFixed(${inlineArg(shot.id)})">✅ 动画已改完 → 推送给图片审核人确认</button>`;
  } else if (shot.ly.animFixState === 'wait_img_reviewer') {
    lyBox.className = 'card'; lyBox.style.borderColor = '#f59e0b';
    lyBox.innerHTML = `<div style="color:#fbbf24;font-weight:600;margin-bottom:6px;">🟠 拍屏已改完，待【${escapeHtml(db.reviewers.imgReviewer)}】决定：</div><div class="grid-2"><button class="btn-danger" onclick="decideLy(${inlineArg(shot.id)},true)">需要改图片（打回 ${escapeHtml(shot.imgAssignee)}）</button><button class="btn-success" onclick="decideLy(${inlineArg(shot.id)},false)">无需改图（直推视频/特效+视审）</button></div>`;
  } else lyBox.className = 'hidden';

  document.getElementById('lyMarkedList').innerHTML = (shot.ly.markedFrames || []).map(f => `<span class="badge b-amber" style="cursor:pointer;gap:4px;"><span onclick="lyFrame=${Number(f)};drawLyCanvas(getSelectedShot())">📌 F${String(f).padStart(3, '0')}</span><span onclick="event.stopPropagation();removeLyMark(${inlineArg(shot.id)},${Number(f)})" title="移除标记" style="color:#f87171;font-weight:700;">✕</span></span>`).join('');

  if (drawerMode === 'ly') {
    document.getElementById('btnToggleCompare').classList.add('hidden');
    lyPane.classList.remove('hidden'); reviewPane.classList.add('hidden');
    document.getElementById('reviewVideo').pause();
    document.getElementById('dwActionPanel').classList.add('hidden'); document.getElementById('dwHistoryWrap').classList.add('hidden');
    document.getElementById('dwStageLabel').textContent = 'LY 拍屏序列帧';
    document.getElementById('dwPathBar').textContent = `${db.config.lyRoot}\\${shot.ly.folder}`;
    drawLyCanvas(shot); return;
  }

  const { stageKey, trackKey } = selectedTask;
  const cell = getCell(shot, stageKey, trackKey), meta = getStatusMeta(cell.status, stageKey);
  const assignee = getAssignee(shot, trackKey), reviewer = getReviewer(trackKey);
  const canUp = isAdmin() || assignee === currentRole, canRev = canReviewTrack(trackKey);

  reviewPane.classList.remove('hidden'); document.getElementById('dwActionPanel').classList.remove('hidden'); document.getElementById('dwHistoryWrap').classList.remove('hidden');
  document.getElementById('btnToggleCompare').classList.toggle('hidden', trackKey !== 'image');
  lyPane.classList.toggle('hidden', !compareMode); if (compareMode) drawLyCanvas(shot);

  document.getElementById('dwStageLabel').textContent = `${trackKey === 'image' ? '图片' : (trackKey === 'vfx' ? '✨ 特效' : '视频')} · ${stageKey === 'draft' ? '初稿' : (stageKey === 'screening' ? '审片' : '导审')}`;
  document.getElementById('dwStatusBadge').innerHTML = `<span class="badge ${meta.cls}">${meta.label}</span>`;
  document.getElementById('dwAssigneeInfo').textContent = `制作：${assignee} ｜ 审核：${reviewer}`;
  document.getElementById('dwPathBar').textContent = trackKey === 'image'
    ? `${db.config.imageRoot}\\${shot.imgAssignee}\\${stageKey === 'draft' ? '初稿' : (stageKey === 'screening' ? '审片' : '导审')}\\${shot.id}_1.png（同版覆盖）`
    : `${db.config.videoRoot}\\${selectedTask.episode}\\${stageKey === 'draft' ? 'MP4' : 'FIX'}\\${shot.id}.mp4（同名覆盖）`;

  const versions = Array.isArray(cell.versions) ? cell.versions : [];
  const isViewingHistory = viewingVersionIdx !== null && versions[viewingVersionIdx];
  const activeVerObj = isViewingHistory ? versions[viewingVersionIdx] : null;
  const displayFiles = isViewingHistory ? (activeVerObj.files || []) : (cell.files || []);
  activeFileIndex = Math.max(0, Math.min(activeFileIndex, displayFiles.length - 1));

  const verBadge = document.getElementById('dwVersionBadge');
  if (verBadge) {
    if (isViewingHistory) {
      verBadge.textContent = `历史版 ${activeVerObj.label || ('V' + activeVerObj.version)}`;
      verBadge.className = 'badge b-amber';
    } else {
      verBadge.textContent = `V${cell.version || 1} 当前版`;
      verBadge.className = 'badge b-blue';
    }
  }
  const hasPrevVer = versions.length >= 2 || (versions.length === 1 && !isViewingHistory && versions[0].version !== cell.version);
  document.getElementById('btnPrevVersion')?.classList.toggle('hidden', !hasPrevVer || (isViewingHistory && viewingVersionIdx === 0));
  document.getElementById('btnBackCurVersion')?.classList.toggle('hidden', !isViewingHistory);
  document.getElementById('btnCompareVersion')?.classList.toggle('hidden', !hasPrevVer);

  const prevNotesBox = document.getElementById('dwPrevNotesBox');
  const prevNotesList = document.getElementById('dwPrevNotesList');
  const unresolvedPrev = (cell.history || []).filter(h => h.action && (h.action.includes('返修') || h.action.includes('退回') || h.action.includes('意见')) && !h.resolvedInVersion && h.version && h.version < cell.version);
  if (prevNotesBox && prevNotesList) {
    prevNotesBox.classList.toggle('hidden', unresolvedPrev.length === 0);
    prevNotesList.innerHTML = unresolvedPrev.map((h, idx) => `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;background:var(--bg);padding:6px 8px;border-radius:6px;border:1px solid var(--border);font-size:11px;">
        <span><b>[V${escapeHtml(h.version)}${h.timecode ? ` @ ${escapeHtml(h.timecode)}` : ''}]</b> ${escapeHtml(h.user)}：${escapeHtml(h.comment)}</span>
        <div style="display:flex;gap:4px;">
          <button onclick="jumpToVersionNote(${Number(h.version)}, ${inlineArg(h.timecode || '')})" style="padding:2px 6px;">🔍 看原画面</button>
          <button onclick="jumpToCurrentNote(${inlineArg(h.timecode || '')})" style="padding:2px 6px;">▶ 在新版核对</button>
          <button onclick="resolvePrevNote(${inlineArg(shot.id)},${inlineArg(stageKey)},${inlineArg(trackKey)},${idx})" class="btn-success" style="padding:2px 6px;">✅ 已解决</button>
        </div>
      </div>
    `).join('');
  }

  const verCmpPane = document.getElementById('verComparePane');
  if (verCmpPane) {
    if (verCompareMode && hasPrevVer) {
      drawer.classList.add('wide');
      verCmpPane.classList.remove('hidden');
      const prevVer = isViewingHistory ? versions[Math.max(0, viewingVersionIdx - 1)] : (versions.length >= 2 ? versions[versions.length - 2] : versions[0]);
      const oldFiles = prevVer?.files || [];
      const newFiles = cell.files || [];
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
            <span style="font-weight:700;color:#60a5fa;">🔀 视频对比：${escapeHtml(prevVer?.label || '上一版')} vs V${escapeHtml(cell.version)} 当前版</span>
            <div style="display:flex;gap:4px;">
              <button onclick="syncCmpVideos('play')" class="btn-primary" style="padding:3px 8px;">▶ 同步播放</button>
              <button onclick="syncCmpVideos('pause')" style="padding:3px 8px;">⏸ 同步暂停</button>
              <button onclick="alignCmpVideos()" class="btn-warn" style="padding:3px 8px;">🎯 以此处对齐</button>
              <button onclick="verCompareMode=false;renderDrawer()" style="padding:3px 8px;">✕ 退出对比</button>
            </div>
          </div>
          <div class="grid-2">
            <div><div style="font-size:11px;color:#fbbf24;margin-bottom:4px;">旧版：${escapeHtml(prevVer?.label || '上一版')}</div><video id="cmpVidOld" src="${escapeHtml(oldUrl)}" controls playsinline style="width:100%;max-height:240px;background:#000;border-radius:6px;"></video></div>
            <div><div style="font-size:11px;color:#34d399;margin-bottom:4px;">新版：V${escapeHtml(cell.version)} 当前版</div><video id="cmpVidNew" src="${escapeHtml(newUrl)}" controls playsinline style="width:100%;max-height:240px;background:#000;border-radius:6px;"></video></div>
          </div>`;
      } else {
        const m = window.cmpImgMode || 'side';
        const stageHtml = m === 'overlay'
          ? `<div style="position:relative;width:100%;max-width:1100px;margin:0 auto;background:#05070a;border-radius:6px;overflow:hidden;"><img src="${escapeHtml(oldUrl)}" style="width:100%;display:block;object-fit:contain;" /><img id="cmpOverlayTop" src="${escapeHtml(newUrl)}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain;opacity:${window.cmpOverlayAlpha ?? 0.5};" /></div><div style="display:flex;align-items:center;gap:8px;justify-content:center;width:100%;"><span style="font-size:11px;color:#fbbf24;">旧版</span><input type="range" min="0" max="100" value="${Math.round((window.cmpOverlayAlpha ?? 0.5)*100)}" oninput="window.cmpOverlayAlpha=this.value/100;document.getElementById('cmpOverlayTop').style.opacity=window.cmpOverlayAlpha" style="width:240px;" /><span style="font-size:11px;color:#34d399;">新版</span></div>`
          : (m === 'wipe'
            ? `<div style="position:relative;width:100%;max-width:1100px;margin:0 auto;background:#05070a;border-radius:6px;overflow:hidden;"><img src="${escapeHtml(newUrl)}" style="width:100%;display:block;object-fit:contain;" /><div id="cmpWipeLayer" style="position:absolute;inset:0;overflow:hidden;clip-path:inset(0 ${100-(window.cmpWipePct ?? 50)}% 0 0);"><img src="${escapeHtml(oldUrl)}" style="width:100%;height:100%;object-fit:contain;" /></div><div id="cmpWipeLine" style="position:absolute;top:0;bottom:0;left:${window.cmpWipePct ?? 50}%;width:2px;background:#3b82f6;pointer-events:none;"></div></div><div style="display:flex;align-items:center;gap:8px;justify-content:center;width:100%;"><span style="font-size:11px;color:#fbbf24;">A 旧版</span><input type="range" min="0" max="100" value="${window.cmpWipePct ?? 50}" oninput="window.cmpWipePct=+this.value;document.getElementById('cmpWipeLayer').style.clipPath='inset(0 '+(100-this.value)+'% 0 0)';document.getElementById('cmpWipeLine').style.left=this.value+'%'" style="width:280px;" /><span style="font-size:11px;color:#34d399;">B 新版</span></div>`
            : `<div class="grid-2" style="width:100%;"><div><div style="font-size:11px;color:#fbbf24;margin-bottom:4px;text-align:center;">旧版：${escapeHtml(prevVer?.label || '上一版')} (${escapeHtml(oldF?.name || '')})</div><img src="${escapeHtml(oldUrl)}" style="width:100%;object-fit:contain;background:#05070a;border-radius:6px;cursor:zoom-in;" onclick="openClickImg(event,${inlineArg(oldUrl)})" /></div><div><div style="font-size:11px;color:#34d399;margin-bottom:4px;text-align:center;">新版：V${escapeHtml(cell.version)} (${escapeHtml(newF?.name || '')})</div><img id="cmpRightImg" src="${escapeHtml(newUrl)}" style="width:100%;object-fit:contain;background:#05070a;border-radius:6px;cursor:zoom-in;" onclick="openClickImg(event,${inlineArg(newUrl)})" /></div></div>`);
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
  const revCanvas = document.getElementById('reviewCanvas');
  const revVideo = document.getElementById('reviewVideo');
  const hintEl = document.getElementById('reviewCanvasHint');
  if (isVidTrack) {
    revCanvas?.classList.add('hidden');
    revVideo?.classList.remove('hidden');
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
    revCanvas?.classList.remove('hidden');
    revVideo?.classList.add('hidden');
    if (revVideo) { revVideo.pause(); }
    if (hintEl) hintEl.textContent = '按住鼠标左键可直接画红圈批注';
  }
  document.getElementById('btnZoomReview')?.classList.toggle('hidden', isVidTrack || !curFile);
  document.getElementById('btnUndoDraw')?.classList.toggle('hidden', isVidTrack);
  document.getElementById('btnClearDraw')?.classList.toggle('hidden', isVidTrack);
  document.getElementById('btnDeleteCurFile')?.classList.toggle('hidden', !(canUp || canRev) || !curFile || viewingVersionIdx !== null);

  if (document.getElementById('btnZoomReview')) document.getElementById('btnZoomReview').onclick = () => {
    if (!curFile) return;
    const src = curFileUrl || revCanvas.toDataURL();
    document.getElementById('clickImgEl').src = src;
    document.getElementById('clickImgModal').classList.remove('hidden');
  };
  document.getElementById('btnDeleteCurFile').onclick = async () => {
    if (!(canUp || canRev) || !cell.files.length || viewingVersionIdx !== null) return;
    const removed = cell.files.splice(activeFileIndex, 1)[0];
    activeFileIndex = Math.max(0, Math.min(activeFileIndex, cell.files.length - 1));
    if (cell.files.length === 0) cell.status = 'todo';
    await pushState({ title: '已删除文件', body: `${shot.id} 已移除 ${removed?.name || '文件'}` });
  };

  const panel = document.getElementById('dwActionPanel');
  if (cell.status === 'todo' || cell.status === 'rework') {
    panel.innerHTML = !canUp ? `<div style="text-align:center;color:var(--muted);">🔒 仅 ${escapeHtml(assignee || '制作人')} 或审核人可上传</div>` : `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;"><span style="font-size:11px;color:var(--muted);">直接拖文件到上方预览区，或 <a href="#" id="dropZone" style="color:#60a5fa;">点击选文件</a></span><input id="fileInput" type="file" ${trackKey === 'image' ? 'multiple accept="image/*"' : 'accept="video/*"'} class="hidden" /><span style="color:#34d399;font-size:11px;">${stagedFiles.length ? `已选 ${stagedFiles.length} 个文件` : ""}</span></div></div>
      ${stagedFiles.length ? `<button id="btnClearStaged" style="color:#f87171;">🗑 清空已选文件</button>` : ''}
      <textarea id="dwSubmitNote" rows="2" placeholder="提交说明（可选）..."></textarea>
      <button id="btnDoSubmit" class="btn-primary">上传到共享盘并推送给 ${escapeHtml(reviewer)}</button>
    `;
    if (canUp) {
      const dz = document.getElementById('dropZone'), fi = document.getElementById('fileInput');
      dz.onclick = () => fi.click();
      fi.onchange = (e) => { stagedFiles = Array.from(e.target.files); renderDrawer(); };
      dz.ondragover = (e) => e.preventDefault();
      dz.ondrop = (e) => { e.preventDefault(); stagedFiles = Array.from(e.dataTransfer.files); renderDrawer(); };
      document.getElementById('btnClearStaged')?.addEventListener('click', () => { stagedFiles = []; renderDrawer(); });
      const submitButton = document.getElementById('btnDoSubmit');
      const originalStatus = cell.status;
      submitButton.disabled = submitting;
      submitButton.onclick = async () => {
        if (submitting) return;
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
          if (files.length) {
            const fd = new FormData();
            fd.append('shotId', shot.id); fd.append('stageKey', stageKey); fd.append('trackKey', trackKey);
            fd.append('episode', task.episode); fd.append('nextVersion', String(nextVer));
            files.forEach(f => fd.append('files', f));
            const result = await fetchJSON('/api/upload', { method: 'POST', body: fd });
            if (!result.ok) throw new Error(result.error || '共享盘写入失败');
            uploadedFiles = result.files;
            histFiles = result.historyFiles || result.files;
            baselineRec = result.baselineRecord || null;
          }

          const currentShot = findShot(shot.id, task.episode);
          const currentCell = currentShot && getCell(currentShot, stageKey, trackKey);
          if (!currentCell || currentRole !== actor || (currentCell.version || 0) !== nextVer - 1 || currentCell.status !== originalStatus) {
            throw new Error('任务状态已变更，请刷新后重新提交');
          }
          currentCell.version = nextVer;
          currentCell.status = 'pending';
          if (trackKey === 'image') currentCell.escalatedFromVideo = false;
          currentCell.files = uploadedFiles;
          if (!Array.isArray(currentCell.versions)) currentCell.versions = [];
          if (baselineRec) currentCell.versions.push(baselineRec);
          currentCell.versions.push({ version: nextVer, label: `V${nextVer}`, time: nowTimeBJ(), user: assignee || actor, files: histFiles });
          const message = note || `已归档 ${uploadedFiles.map(x => x.name).join(', ')}`;
          currentCell.latestComment = `${assignee || actor}：${message}`;
          currentCell.latestImages = [];
          currentCell.history.push({ time: nowTimeBJ(), user: assignee || actor, action: `提交 V${nextVer}`, version: nextVer, comment: message, images: [] });
          if (selectedTask === task) { stagedFiles = []; viewingVersionIdx = null; }
          const saved = await pushState({ title: `新审核待办 → ${reviewer}`, body: `${assignee || actor} 提交了 ${shot.id} (V${nextVer})` });
          if (!saved) return;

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
                const backup = await window.reelDesktop.saveLocalBackup({ localDir, makerName: actor || assignee, stageLabel, shotId: shot.id, files: [{ name: file.name, dataUrl }], offset: index });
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
  } else if (['pending', 'director_review', 'pending_1080'].includes(cell.status)) {
    panel.innerHTML = !canRev ? `<div style="text-align:center;color:#fbbf24;">⏳ 等待 ${escapeHtml(reviewer)} 审核</div>` : `
      ${trackKey === 'vfx' && stageKey === 'director' ? `<div style="display:flex;justify-content:space-between;align-items:center;"><span style="color:#fbbf24;">✨ 特效通过后推送给：</span><select id="vfxNextMaker">${getVidMakers().map(u => `<option value="${escapeHtml(u)}" ${u === shot.vidAssignee ? 'selected' : ''}>${escapeHtml(u)}</option>`).join('')}</select></div>` : ''}
      <textarea id="dwCommentInput" rows="2" placeholder="填写审核意见（支持 Ctrl+V 粘贴截图）..."></textarea>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
        <button id="btnAddCmtImg">📎 添加参考图</button><input id="cmtImgInput" type="file" multiple accept="image/*" class="hidden" />
        <select id="deferSelect"><option value="">难点不保留</option><option value="screening">📌 保留至【审片】</option><option value="director">📌 保留至【导审】</option></select>
        <label style="color:#f87171;"><input id="chkPushLy" type="checkbox" /> 推送拍屏</label>
      </div>
      ${renderThumbStrip(commentImages)}
      <div class="grid-2"><button id="btnReject" class="btn-danger">打回返修（→ ${escapeHtml(assignee)}）</button><button id="btnApprove" class="btn-success">审核通过</button></div>
      ${trackKey === 'video' ? `<button id="btnPushImgRework" class="btn-danger" style="opacity:0.85;">🚨 推送图片返修给【${escapeHtml(db.reviewers.imgReviewer)}】（待确认）</button>` : ''}
    `;
    if (canRev) {
      const task = selectedTask;
      const input = document.getElementById('dwCommentInput');
      input.value = window._draftCommentText || '';
      input.oninput = () => { window._draftCommentText = input.value; };
      const uploadCmtFile = async (file) => {
        if (!file) return;
        const fd = new FormData(); fd.append('file', file);
        try {
          const result = await fetchJSON('/api/comment-image', { method: 'POST', body: fd });
          if (result.ok && selectedTask === task) { commentImages.push(result.url); renderDrawer(); }
        } catch (err) { showToast('参考图上传失败', err.message); }
      };
      document.getElementById('btnAddCmtImg').onclick = () => document.getElementById('cmtImgInput').click();
      document.getElementById('cmtImgInput').onchange = (event) => Array.from(event.target.files).forEach(uploadCmtFile);
      input.onpaste = (event) => Array.from(event.clipboardData?.items || []).filter(item => item.type.startsWith('image/')).forEach(item => uploadCmtFile(item.getAsFile()));
      const doRev = async (approve) => {
        const msg = document.getElementById('dwCommentInput').value.trim();
        const defer = document.getElementById('deferSelect').value;
        const pushLy = document.getElementById('chkPushLy').checked;
        const imgs = [...commentImages]; commentImages = [];
        window._draftCommentText = '';
        if (pushLy) { shot.ly.animFixState = 'needs_fix'; shot.ly.animFixNote = msg || '动画需修改'; }
        if (defer && msg) { shot.deferredIssues = shot.deferredIssues || []; shot.deferredIssues.push({ id: Date.now(), targetStage: defer, from: reviewer, text: msg, resolved: false }); }
        if (!approve) {
          cell.status = 'rework'; cell.latestComment = `${reviewer}：${msg || '请修改'}`; cell.latestImages = imgs;
          cell.history.push({ time: nowTimeBJ(), user: reviewer, action: '打回返修', comment: msg || '请修改', images: imgs });
        } else {
          cell.status = 'approved'; cell.latestComment = `${reviewer}：${msg || '通过'}`; cell.latestImages = imgs;
          cell.history.push({ time: nowTimeBJ(), user: reviewer, action: '审核通过', comment: msg || '通过', images: imgs });
          if (trackKey === 'vfx' && stageKey === 'draft') shot.vfx.director.status = 'todo';
          else if (trackKey === 'vfx' && stageKey === 'director') { shot.vidAssignee = document.getElementById('vfxNextMaker')?.value || shot.vidAssignee; shot.stages.draft.video.status = 'todo'; closeDrawer(); }
          else if (trackKey === 'image' && shot.stages[stageKey].video.status === 'locked') shot.stages[stageKey].video.status = 'todo';
          else if (trackKey === 'video') {
            const idx = STAGES.findIndex(x => x.key === stageKey);
            if (idx + 1 < STAGES.length) {
              const nk = STAGES[idx + 1].key;
              ['image', 'video'].forEach(k => { shot.stages[nk][k].files = shot.stages[stageKey][k].files.map(f => ({ ...f, strokes: [] })); shot.stages[nk][k].status = 'pending'; shot.stages[nk][k].latestComment = ''; shot.stages[nk][k].latestImages = []; });
            }
            closeDrawer();
          }
        }
        await pushState({ title: approve ? '审核通过' : '打回返修', body: `${shot.id} ${approve ? '已通过' : '已打回给 ' + assignee}` });
      };
      document.getElementById('btnReject').onclick = () => doRev(false);
      document.getElementById('btnApprove').onclick = () => doRev(true);
      if (document.getElementById('btnPushImgRework')) {
        document.getElementById('btnPushImgRework').onclick = async () => {
          const msg = document.getElementById('dwCommentInput').value.trim() || '视频审核退回图片返修';
          shot.stages[stageKey].image.status = 'wait_confirm'; shot.stages[stageKey].image.escalatedFromVideo = true;
          shot.stages[stageKey].image.latestComment = `🚨[视审退回·待确认] ${msg}`;
          if (document.getElementById('chkPushLy').checked) { shot.ly.animFixState = 'needs_fix'; shot.ly.animFixNote = msg; }
          await pushState({ title: `待确认 → ${db.reviewers.imgReviewer}`, body: `${shot.id} 视频审核推送了图片返修` });
        };
      }
    }
  } else if (cell.status === 'wait_confirm') {
    panel.innerHTML = !canRev ? `<div style="text-align:center;color:#22d3ee;">⏳ 待 ${escapeHtml(reviewer)} 确认是否需要返修</div>` : `
      <textarea id="dwConfirmNote" rows="2" placeholder="补充意见（选填）..."></textarea>
      <div class="grid-2"><button id="btnConfirmRework" class="btn-danger">确认返修（→ ${escapeHtml(assignee)}）</button><button id="btnDismissRework" class="btn-success">无需返修</button></div>
    `;
    if (canRev) {
      document.getElementById('btnConfirmRework').onclick = async () => { cell.status = 'rework'; const ex = document.getElementById('dwConfirmNote').value.trim(); if (ex) cell.latestComment = `${reviewer}：${ex}`; await pushState({ title: '确认返修', body: `${shot.id} 已推送给 ${assignee}` }); };
      document.getElementById('btnDismissRework').onclick = async () => { cell.status = 'approved'; cell.escalatedFromVideo = false; await pushState(); };
    }
  } else if (cell.status === 'approved' && canRev) {
    panel.innerHTML = `
      <div style="color:#34d399;font-weight:600;">✅ 已通过（审核人可随时撤回继续返修）：</div>
      <textarea id="dwReopenNote" rows="2" placeholder="填写新意见..."></textarea>
      <button id="btnReopen" class="btn-danger">↩ 撤回通过并继续返修（→ ${escapeHtml(assignee)}）</button>
    `;
    document.getElementById('btnReopen').onclick = async () => {
      const msg = document.getElementById('dwReopenNote').value.trim() || '继续返修';
      cell.status = 'rework'; cell.latestComment = `${reviewer}：${msg}`;
      cell.history.push({ time: nowTimeBJ(), user: reviewer, action: '撤回通过·继续返修', comment: msg, images: [] });
      await pushState({ title: '撤回返修', body: `${shot.id} 已重新推送给 ${assignee}` });
    };
  } else {
    panel.innerHTML = `<div style="text-align:center;color:var(--muted);">${cell.status === 'approved' ? '✅ 已通过' : '🔒 待前置通过'}</div>`;
  }

  const revHist = (cell.history || []).slice().reverse();
  document.getElementById('dwHistoryList').innerHTML = revHist.length === 0 ? `<div style="text-align:center;color:var(--muted);">暂无记录</div>` : revHist.map((h, i) => i === 0
    ? `<div style="padding:10px;border-radius:8px;border:2px solid var(--primary);background:rgba(59,130,246,0.1);"><div style="font-weight:700;color:#60a5fa;display:flex;justify-content:space-between;"><span>📌 最新意见 · ${escapeHtml(h.user)}（${escapeHtml(h.action)}）</span><span>${escapeHtml(h.time)}</span></div><div style="font-size:14px;font-weight:600;margin-top:4px;">${escapeHtml(h.comment)}</div>${renderThumbStrip(h.images)}</div>`
    : `<div style="padding:7px;border-radius:6px;border:1px solid var(--border);opacity:0.75;"><div style="display:flex;justify-content:space-between;font-size:11px;"><span>${escapeHtml(h.user)} · ${escapeHtml(h.action)}</span><span>${escapeHtml(h.time)}</span></div><div style="font-size:11px;color:var(--muted);margin-top:2px;">${escapeHtml(h.comment)}</div>${renderThumbStrip(h.images)}</div>`
  ).join('');
  drawReviewCanvas();
}

window.toggleDeferred = (shotId, id) => { const s = findShot(shotId); const d = s.deferredIssues.find(x => x.id === id); if (d) d.resolved = !d.resolved; pushState(); };
window.markLyFixed = (id) => { findShot(id).ly.animFixState = 'wait_img_reviewer'; pushState({ title: '拍屏已改完', body: `${id} 待图片审核人确认` }); };
window.decideLy = (id, needImg) => {
  const s = findShot(id), ak = getActiveStageKey(s); s.ly.animFixState = 'none';
  if (needImg) s.stages[ak].image.status = 'rework';
  pushState({ title: needImg ? '拍屏后需改图' : '无需改图', body: needImg ? `已打回 ${s.imgAssignee}` : `已直推视频/特效与视频审核人` });
};

// ==================== 7. Excel 式单元格多选 & Ctrl+C / Ctrl+V & 右键多选删除 ====================
function isCellSelected(col, shotId) { return selCol === col && selShots.has(shotId); }
function syncSelClasses() { document.querySelectorAll('#masterTableBody td[data-col]').forEach(td => td.classList.toggle('cell-selected', isCellSelected(td.dataset.col, td.dataset.shot))); }
window.onCellMouseDown = (e, col, shotId) => {
  if (e.button !== 0) return;
  if (!isAdmin() || ['SELECT', 'BUTTON', 'TEXTAREA', 'INPUT'].includes(e.target.tagName)) return;
  const idx = getEpShots().findIndex(s => s.id === shotId);
  if (e.shiftKey && selCol === col && dragAnchorIdx >= 0 && idx >= 0) {
    const [a, b] = [Math.min(dragAnchorIdx, idx), Math.max(dragAnchorIdx, idx)];
    selShots = new Set(getEpShots().slice(a, b + 1).map(s => s.id));
  } else if ((e.ctrlKey || e.metaKey) && shotId !== '__NEW__') {
    if (selCol !== col) { selCol = col; selShots = new Set(); }
    if (selShots.has(shotId)) selShots.delete(shotId); else selShots.add(shotId);
    dragAnchorIdx = idx;
  } else {
    selCol = col; selShots = new Set([shotId]); dragAnchorIdx = idx; isDraggingSel = shotId !== '__NEW__';
  }
  syncSelClasses();
  document.getElementById('selectionStatus').textContent = `已选中 ${selShots.size} 格`;
};
window.onCellMouseEnter = (col, shotId) => {
  if (!isDraggingSel || selCol !== col || dragAnchorIdx < 0 || shotId === '__NEW__') return;
  const idx = getEpShots().findIndex(s => s.id === shotId);
  const [a, b] = [Math.min(dragAnchorIdx, idx), Math.max(dragAnchorIdx, idx)];
  selShots = new Set(getEpShots().slice(a, b + 1).map(s => s.id));
  syncSelClasses();
};
window.addEventListener('mouseup', () => { isDraggingSel = false; });

function applyPaste(values) {
  if (!isAdmin() || !selCol || !selShots.size || !values.length) return;
  const setVal = (shot, raw) => {
    if (selCol === 'vfx') shot.hasVfx = ['是', '1', 'true', 'y', '特效', '有'].includes(raw.toLowerCase());
    else if (selCol === 'id') { shot.id = raw; shot.ly.folder = raw; }
    else shot[selCol] = raw;
  };
  if (selCol === 'id' && selShots.has('__NEW__')) {
    values.forEach(raw => {
      const id = raw.split(/\t|,/)[0].trim();
      if (id && !getEpShots().some(s => s.id === id)) db.shots.push({ id, episode: getActiveEpisode(), note: '', hasVfx: false, imgAssignee: '', vfxAssignee: '', vidAssignee: '', ly: { folder: id, frames: [], totalFrames: 48, markedFrames: [], animFixState: 'none', animFixNote: '' }, deferredIssues: [], vfx: createEmptyVfx(), stages: createEmptyStages() });
    });
    pushState(); return;
  }
  if (values.length > 1 && selShots.size === 1) {
    const epShots = getEpShots();
    const startIdx = epShots.findIndex(s => s.id === Array.from(selShots)[0]);
    if (startIdx < 0) return;
    values.forEach((raw, off) => {
      if (startIdx + off < epShots.length) setVal(epShots[startIdx + off], raw);
      else if (selCol === 'id' && !epShots.some(s => s.id === raw)) db.shots.push({ id: raw, episode: getActiveEpisode(), note: '', hasVfx: false, imgAssignee: '', vfxAssignee: '', vidAssignee: '', ly: { folder: raw, frames: [], totalFrames: 48, markedFrames: [], animFixState: 'none', animFixNote: '' }, deferredIssues: [], vfx: createEmptyVfx(), stages: createEmptyStages() });
    });
    pushState(); return;
  }
  getEpShots().filter(s => selShots.has(s.id)).forEach((s, i) => setVal(s, values.length === 1 ? values[0] : values[i % values.length]));
  pushState();
}

document.addEventListener('keydown', (e) => {
  if (!isAdmin() || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && selCol && selShots.size) {
    internalClip = getEpShots().filter(s => selShots.has(s.id)).map(s => selCol === 'vfx' ? (s.hasVfx ? '是' : '否') : s[selCol]);
    navigator.clipboard?.writeText(internalClip.join('\n')).catch(() => {});
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v' && selCol && selShots.size && internalClip.length) {
    setTimeout(() => { if (!window._sysPaste) applyPaste(internalClip); window._sysPaste = false; }, 20);
  }
});
document.addEventListener('paste', (e) => {
  if (!isAdmin() || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) || !selCol || !selShots.size) return;
  const text = e.clipboardData?.getData('text/plain');
  if (text) { e.preventDefault(); window._sysPaste = true; applyPaste(text.split(/\r?\n/).map(x => x.trim()).filter(Boolean)); }
});

window.onShotContextMenu = (e, shotId) => {
  if (!isAdmin()) return;
  e.preventDefault();
  ctxTargetShots = (selCol === 'id' && selShots.has(shotId)) ? Array.from(selShots).filter(x => x !== '__NEW__') : [shotId];
  const m = document.getElementById('shotContextMenu');
  document.getElementById('ctxDeleteLabel').textContent = `删除选中的 ${ctxTargetShots.length} 个镜头`;
  m.style.left = `${Math.min(e.clientX, window.innerWidth - 180)}px`;
  m.style.top = `${Math.min(e.clientY, window.innerHeight - 60)}px`;
  m.classList.remove('hidden');
};
document.getElementById('btnCtxDeleteShots').onclick = () => {
  const del = new Set(ctxTargetShots);
  const selected = new Set(getEpShots());
  db.shots = db.shots.filter(s => !selected.has(s) || !del.has(s.id)); selShots.clear();
  document.getElementById('shotContextMenu').classList.add('hidden');
  pushState();
};
document.addEventListener('click', () => document.getElementById('shotContextMenu').classList.add('hidden'));

// ==================== 8. 独立待办浮窗 & 目录与权限管理 ====================
function renderTodoFloat() {
  const items = [];
  db.shots.forEach(s => {
    const first = items.length;
    const ak = getActiveStageKey(s);
    if (s.ly.animFixState === 'wait_img_reviewer' && hasPerm('imgReview')) items.push({ shotId: s.id, type: 'ly', label: '🟠 拍屏待图审确认', sub: s.ly.animFixNote });
    if (s.hasVfx) {
      const vk = getActiveVfxKey(s);
      if (vk !== 'done') {
        const vc = s.vfx[vk];
        if ((vc.status === 'todo' || vc.status === 'rework') && getAssignee(s, 'vfx') === currentRole) items.push({ shotId: s.id, sk: vk, tk: 'vfx', label: `✨ 特效·${vk === 'draft' ? '初稿' : '导审'}`, sub: vc.latestComment || '待上传' });
        if (['pending', 'director_review', 'pending_1080'].includes(vc.status) && canReviewTrack('vfx')) items.push({ shotId: s.id, sk: vk, tk: 'vfx', label: `✨ 特效待审核`, sub: vc.latestComment || '点击审核' });
      }
    }
    if (ak !== 'done') {
      ['image', 'video'].forEach(tk => {
        const c = s.stages[ak][tk];
        if ((c.status === 'todo' || c.status === 'rework') && getAssignee(s, tk) === currentRole) items.push({ shotId: s.id, sk: ak, tk, label: `${tk === 'image' ? '🖼 图片' : '🎬 视频'}（${getStatusMeta(c.status, ak).label}）`, sub: c.latestComment || '待上传' });
        if (['pending', 'wait_confirm', 'director_review', 'pending_1080'].includes(c.status) && canReviewTrack(tk)) items.push({ shotId: s.id, sk: ak, tk, label: `${tk === 'image' ? '🖼 图片' : '🎬 视频'}（${getStatusMeta(c.status, ak).label}）`, sub: c.latestComment || '点击审核' });
      });
    }
    for (let i = first; i < items.length; i++) items[i].episode = s.episode || db.config.episode || 'EP401';
  });
  document.getElementById('todoFloatBadge').textContent = items.length;
  document.getElementById('todoFloatRole').textContent = `(${currentRole})`;
  document.getElementById('todoFloatBody').innerHTML = items.length === 0 ? `<div style="text-align:center;color:var(--muted);padding:16px;">🎉 暂无待办</div>` : items.map(it => `<div class="sub-card" onclick="handleTodoClick(${inlineArg(it.shotId)},${inlineArg(it.type || 'task')},${inlineArg(it.sk || '')},${inlineArg(it.tk || '')},${inlineArg(it.episode)})"><div style="display:flex;justify-content:space-between;font-weight:600;"><span class="mono">${escapeHtml(it.shotId)}</span><span>${escapeHtml(it.label)}</span></div><div style="font-size:11px;color:var(--muted);margin-top:2px;">${escapeHtml(it.sub)}</div></div>`).join('');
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
  if (shot) {
    const ep = shot.episode || db?.config?.episode || 'EP401';
    activeEpisode = ep;
    localStorage.setItem('reelsync_episode', ep);
  }
  activePage = 'main';
  renderAll();
  if (type === 'ly') openLyDrawer(shotId);
  else openTaskDrawer(shotId, sk, tk);
};
if (!IS_TODO_ONLY && window.reelDesktop?.onFocusShot) {
  window.reelDesktop.onFocusShot(({ shotId, type, sk, tk, episode }) => handleTodoClick(shotId, type, sk, tk, episode));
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

function renderManage() {
  const admin = isAdmin();
  const localInp = document.getElementById('cfgLocalImageDir');
  if (localInp) localInp.value = localStorage.getItem('reelsync_local_img_dir') || '';
  document.getElementById('sharedDirCard')?.classList.toggle('hidden', !admin);
  document.getElementById('memberPermCard')?.classList.toggle('hidden', !admin);
  if (!admin) return;

  document.getElementById('cfgVideoRoot').value = db.config.videoRoot;
  document.getElementById('cfgImageRoot').value = db.config.imageRoot;
  document.getElementById('cfgLyRoot').value = db.config.lyRoot;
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

  const permKeys = ['all', 'imgMake', 'imgReview', 'vidMake', 'vidReview', 'manage'];
  document.getElementById('memberListWrap').innerHTML = getUsers().filter(u => u.status !== 'pending').map(u => {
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
          ? `<input value="${escapeHtml(u.password)}" onchange="editUserField(${inlineArg(u.id)},'password',this.value)" class="mono" style="width:76px;" /> <button onclick="toggleRevealSecret(${inlineArg('w_' + u.id)})" title="隐藏" style="padding:2px 5px;">🙈</button>`
          : `<span class="mono" style="color:var(--muted);cursor:pointer;" onclick="toggleRevealSecret(${inlineArg('w_' + u.id)})" title="点击查看/修改">•••••• 👁</span>`}
      </td>
      ${permKeys.map(pk => `<td style="text-align:center;"><input type="checkbox" ${u.perms?.[pk] ? 'checked' : ''} onchange="toggleUserPerm(${inlineArg(u.id)},${inlineArg(pk)},this.checked)" /></td>`).join('')}
      <td style="text-align:center;white-space:nowrap;">
        <button onclick="removeMember(${inlineArg(u.id)})" style="color:#f87171;">移除</button>
      </td>
    </tr>
  `;
  }).join('');
}

window.editUserField = (uid, field, val) => {
  const u = getUsers().find(x => x.id === uid);
  if (!u || !val.trim()) return;
  const oldName = u.name;
  u[field] = val.trim();
  if (field === 'name') {
    if (currentRole === oldName) { currentRole = u.name; localStorage.setItem('reelsync_role', currentRole); }
    if (db.reviewers.imgReviewer === oldName) db.reviewers.imgReviewer = u.name;
    if (db.reviewers.vidReviewer === oldName) db.reviewers.vidReviewer = u.name;
  }
  pushState();
};
window.approveUser = (uid) => {
  const u = getUsers().find(x => x.id === uid);
  if (!u) return;
  u.status = 'approved';
  pushState({ title: '已批准新成员', body: `${u.name}（${u.phone}）已批准加入，现在可以登录！` });
};
window.toggleUserPerm = (uid, pk, checked) => {
  const u = getUsers().find(x => x.id === uid);
  if (!u) return;
  if (pk === 'all') {
    u.perms = { all: checked, imgMake: checked, imgReview: checked, vidMake: checked, vidReview: checked, manage: checked };
  } else {
    u.perms[pk] = checked;
    u.perms.all = Boolean(u.perms.imgMake && u.perms.imgReview && u.perms.vidMake && u.perms.vidReview && u.perms.manage);
  }
  pushState();
};
window.removeMember = (uid) => {
  const admins = getUsers().filter(u => u.status !== 'pending' && (u.perms?.all || u.perms?.manage));
  if (admins.length === 1 && admins[0].id === uid) return showToast('无法移除', '至少保留 1 名管理员');
  db.users = getUsers().filter(u => u.id !== uid);
  pushState();
};
document.getElementById('btnAddMember').onclick = () => {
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
  if (!window.reelDesktop?.pickFolder) return showToast('仅桌面端支持', '请在 Windows 桌面端点击选择文件夹');
  const p = await window.reelDesktop.pickFolder();
  if (p) {
    const el = document.getElementById(inputId);
    if (el) el.value = p;
  }
};
document.getElementById('btnSaveConfig').onclick = () => {
  db.config.videoRoot = document.getElementById('cfgVideoRoot').value.trim();
  db.config.imageRoot = document.getElementById('cfgImageRoot').value.trim();
  db.config.lyRoot = document.getElementById('cfgLyRoot').value.trim();
  db.config.historyRoot = (document.getElementById('cfgHistoryRoot')?.value || '').trim();
  db.config.episode = getActiveEpisode();
  pushState({ title: '目录配置已保存', body: `当前集数：${getActiveEpisode()}` });
};
async function scanDirectory(url, title, payload, summary) {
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
  lyRoot: document.getElementById('cfgLyRoot').value.trim(), episode: getActiveEpisode()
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
      const res = await window.reelDesktop.authStartHost(phone, password);
      if (res?.ok && remember) localStorage.setItem('reelsync_auth', JSON.stringify({ phone, password, autoLogin: true }));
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
  let r;
  try {
    r = await fetchJSON('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, password }), signal: AbortSignal.timeout(10000)
    });
    if (!r.ok) throw new Error(r.error || '登录失败');
    if (!db) acceptState(await fetchJSON('/api/state', { signal: AbortSignal.timeout(10000) }));
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.color = '#f87171';
    errEl.classList.remove('hidden');
    return;
  }
  errEl.classList.add('hidden');
  currentRole = r.user.name;
  localStorage.setItem('reelsync_role', currentRole);
  if (remember) localStorage.setItem('reelsync_auth', JSON.stringify({ phone, password, autoLogin: true }));
  else localStorage.removeItem('reelsync_auth');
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
  closeDrawer();
  activePage = 'main';
  revealedSecrets.clear();
  currentRole = '';
  localStorage.removeItem('reelsync_role');
  localStorage.removeItem('reelsync_auth');
  renderAll();
};
document.getElementById('brandHome')?.addEventListener('click', () => { activePage = 'main'; closeDrawer(); renderAll(); });
document.getElementById('btnViewManage').onclick = () => { activePage = 'manage'; renderAll(); };
document.getElementById('btnSaveLocalDir')?.addEventListener('click', () => {
  const dir = (document.getElementById('cfgLocalImageDir')?.value || '').trim();
  localStorage.setItem('reelsync_local_img_dir', dir);
  showToast('本地目录已保存', dir ? `上传图片时将自动备份到：${dir}` : '已关闭本地图片备份');
});
function manualAddShot() {
  if (!isAdmin()) return;
  const inp = document.getElementById('manualShotId');
  let rawId = (inp?.value || '').trim();
  const pfx = (document.getElementById('shotPrefix')?.value || 'LQ').trim();
  if (pfx) localStorage.setItem('reelsync_shot_prefix', pfx);
  const mId = rawId.match(/^(\d+)([a-zA-Z]*)$/); const id = mId ? `${pfx ? pfx + '_' : ''}${getActiveEpisode()}_SC${mId[1].padStart(3, '0')}${mId[2]}` : rawId;
  if (!id) return showToast('请输入镜头号', '例如 SC01_001');
  if (getEpShots().some(s => s.id === id)) return showToast('镜头已存在', `${getActiveEpisode()} 中已有 ${id}`);
  db.shots.push({
    id, episode: getActiveEpisode(), note: '', hasVfx: false,
    imgAssignee: '',
    vfxAssignee: '',
    vidAssignee: '',
    ly: { folder: id, frames: [], totalFrames: 48, markedFrames: [], animFixState: 'none', animFixNote: '' },
    deferredIssues: [], vfx: createEmptyVfx(), stages: createEmptyStages()
  });
  inp.value = '';
  pushState({ title: '已新增镜头', body: `${getActiveEpisode()} 新增镜头 ${id}` });
}
document.getElementById('btnManualAddShot')?.addEventListener('click', manualAddShot);
document.getElementById('manualShotId')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') manualAddShot(); });
['Image', 'Vfx', 'Video'].forEach(cap => {
  const k = cap.toLowerCase();
  document.getElementById(`dueDate${cap}`).onchange = (e) => { db.deadlines[k] = e.target.value; pushState(); };
});
['Ly', 'Vfx', 'ImgMaker', 'ImgComment', 'VidMaker', 'VidComment'].forEach(k => {
  const fk = k.charAt(0).toLowerCase() + k.slice(1);
  const _cf = document.getElementById(`colFilter${k}`); if (_cf) _cf.onchange = (e) => { filters[fk] = e.target.value; renderMasterTable(); };
});

async function restoreLogin() {
  try {
    const auto = await window.reelDesktop?.consumeHostLogin?.();
    const query = new URLSearchParams(location.search);
    const legacy = { phone: query.get('autophone'), password: query.get('autopwd') };
    if (legacy.phone && legacy.password) history.replaceState({}, '', '/');
    if (currentRole && getCurrentUser() && !auto && !legacy.phone) return;
    const saved = JSON.parse(localStorage.getItem('reelsync_auth') || 'null');
    const credentials = auto || (legacy.phone && legacy.password ? legacy : saved);
    if (!credentials?.phone || !credentials?.password) return;
    document.getElementById('loginPhone').value = credentials.phone;
    document.getElementById('loginPassword').value = credentials.password;
    if (saved?.autoLogin && saved.phone === credentials.phone) document.getElementById('chkRememberPwd').checked = true;
    if (auto || legacy.phone || saved?.autoLogin) await doLogin(true);
  } catch (err) { console.warn(err.message); }
}

function renderAll() {
  if (!db) return;
  updateClock();

  if (!IS_TODO_ONLY && !_autoLoginTried) {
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
  if (!admin) { selCol = null; selShots.clear(); }
  document.getElementById('permBadge').textContent = admin ? '👑 最高权限' : '🔒 受限权限（仅本人上传/返修）';
  document.getElementById('btnViewManage').classList.remove('hidden');
  document.getElementById('manualAddShotWrap')?.classList.toggle('hidden', !admin);
  const pendingCnt = getUsers().filter(u => u.status === 'pending').length;
  const regBadge = document.getElementById('pendingRegBadge');
  if (regBadge) { regBadge.textContent = pendingCnt; regBadge.classList.toggle('hidden', pendingCnt === 0); }
  document.getElementById('page-main').classList.toggle('hidden', activePage !== 'main');
  document.getElementById('page-manage').classList.toggle('hidden', activePage !== 'manage');
  document.getElementById('headerPathSummary').textContent = `视频：${db.config.videoRoot}\\${getActiveEpisode()}\\[MP4|FIX]\\镜头号.mp4 ｜ 图片：${db.config.imageRoot}\\制作人\\阶段\\镜头号_1.png`;
  try {
    renderEpisodeSidebar();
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
  if (window.reelDesktop) window.reelDesktop.openConfigFile();
  else showToast('配置文件说明', 'Windows 桌面端点击此按钮可直接用记事本打开 reelsync.config.json');
};
let _updating = false;
async function handleCheckUpdate() {
  if (_updating) return showToast('正在更新', '正在检测或下载更新，请稍候...');
  if (IS_OFFLINE) return showToast('检测更新失败', '请先连接主机后再检测更新');
  _updating = true;
  const buttons = [document.getElementById('btnCheckUpdate'), document.getElementById('btnLoginCheckUpdate')].filter(Boolean);
  const reset = buttons.map(button => button.textContent);
  let unsubscribe;
  try {
    const appVersion = await window.reelDesktop?.getAppVersion?.();
    const query = appVersion ? `?currentVersion=${encodeURIComponent(appVersion)}` : '';
    const result = await fetchJSON('/api/check-update' + query, { signal: AbortSignal.timeout(15000) });
    if (result.error || result.needOpenBrowser) throw new Error(result.message || '网络连接失败，请稍后重试');
    if (result.hasUpdate && result.downloadUrl && window.reelDesktop?.downloadAndInstallUpdate) {
      showToast(`发现新版本 v${result.latestVersion}`, `正在下载 ${result.assetName || '最新版安装包'}`);
      unsubscribe = window.reelDesktop.onUpdateProgress?.(({ percent, downloadedMB, totalMB }) => {
        buttons.forEach(button => { button.textContent = `⬇ 更新中 ${percent}% (${downloadedMB}/${totalMB}MB)`; });
      });
      const installed = await window.reelDesktop.downloadAndInstallUpdate(result.downloadUrl, result.assetName);
      if (!installed.ok) throw new Error(installed.error || '更新失败');
    } else if (result.hasUpdate) {
      showToast(`发现新版本 v${result.latestVersion}`, result.downloadUrl ? '请在 Windows 桌面端安装更新' : '未找到匹配的安装包，请稍后重试');
    } else {
      showToast(`检测更新 (当前 v${appVersion || result.currentVersion})`, result.message || '当前已是最新版本！');
    }
  } catch (err) {
    showToast('更新失败', err.message);
  } finally {
    if (typeof unsubscribe === 'function') unsubscribe();
    _updating = false;
    buttons.forEach((button, index) => { button.textContent = reset[index]; });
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

if (IS_OFFLINE) {
  if (window.reelDesktop?.rediscoverHost) scheduleReconnect();
  const st = document.getElementById('loginHostStatus');
  if (st) {
    st.textContent = '○ 未搜到主机（点击重试）';
    st.className = 'badge b-amber';
    st.onclick = () => window.reelDesktop?.retryDiscover();
  }
  try {
    const saved = JSON.parse(localStorage.getItem('reelsync_auth') || 'null');
    if (saved?.phone) document.getElementById('loginPhone').value = saved.phone;
    if (saved?.password) document.getElementById('loginPassword').value = saved.password;
  } catch {}
} else {
  if (IS_TODO_ONLY) document.getElementById('loginModal').classList.add('hidden');
  fetch('/api/info').then(r => r.json()).then(info => {
    const el = document.getElementById('wsStatus');
    if (el && info.lanUrl) {
      lanUrl = info.lanUrl;
      el.textContent = `● 主控地址 ${lanUrl}`;
      const status = document.getElementById('loginHostStatus');
      if (status) status.textContent = `● 已连主机 :${info.port}`;
      el.title = '点击复制局域网主控地址';
      el.style.cursor = 'pointer';
      el.onclick = () => { navigator.clipboard?.writeText(info.lanUrl); showToast('已复制主控地址', info.lanUrl); };
    }
  }).catch(() => {});

  fetchJSON('/api/state').then(data => { if (!db) acceptState(data); }).catch(() => {});
  connectWS();
}

// ==================== v1.2.0 审片导航、版本对比与意见追踪 ====================
function stepShot(delta) {
  if (!selectedTask || !db) return;
  const list = getEpShots(selectedTask.episode);
  const idx = list.findIndex(s => s.id === selectedTask.shotId);
  if (idx < 0) return;
  const next = list[idx + delta];
  if (!next) return;
  stopLy();
  selectedTask = { ...selectedTask, shotId: next.id };
  lyFrame = 1; stagedFiles = []; commentImages = [];
  window._draftCommentText = '';
  activeFileIndex = 0; viewingVersionIdx = null; verCompareMode = false;
  renderDrawer();
}
function stepImage(delta) {
  if (!selectedTask || !db || drawerMode === 'ly') return;
  const shot = getSelectedShot();
  if (!shot) return;
  const cell = getCell(shot, selectedTask.stageKey, selectedTask.trackKey);
  const versions = Array.isArray(cell?.versions) ? cell.versions : [];
  const files = (viewingVersionIdx !== null && versions[viewingVersionIdx]) ? (versions[viewingVersionIdx].files || []) : (cell?.files || []);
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
document.getElementById('btnPrevVersion')?.addEventListener('click', () => {
  if (!selectedTask || !db) return;
  const shot = getSelectedShot();
  const cell = shot ? getCell(shot, selectedTask.stageKey, selectedTask.trackKey) : null;
  const versions = Array.isArray(cell?.versions) ? cell.versions : [];
  if (!versions.length) return;
  if (viewingVersionIdx === null) viewingVersionIdx = Math.max(0, versions.length - 2);
  else if (viewingVersionIdx > 0) viewingVersionIdx -= 1;
  activeFileIndex = 0;
  renderDrawer();
});
document.getElementById('btnBackCurVersion')?.addEventListener('click', () => { viewingVersionIdx = null; activeFileIndex = 0; renderDrawer(); });
document.getElementById('btnCompareVersion')?.addEventListener('click', () => { verCompareMode = !verCompareMode; renderDrawer(); });

document.addEventListener('keydown', (e) => {
  if (!selectedTask || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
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
    vOld.play(); vNew.play();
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
  const versions = Array.isArray(cell?.versions) ? cell.versions : [];
  const idx = versions.findIndex(v => v.version === ver);
  if (idx >= 0) viewingVersionIdx = idx;
  renderDrawer();
  if (tc) {
    const v = document.getElementById('reviewVideo');
    if (v) setTimeout(() => { v.currentTime = parseFloat(tc) || 0; }, 200);
  }
};
window.jumpToCurrentNote = (tc) => {
  viewingVersionIdx = null;
  renderDrawer();
  if (tc) {
    const v = document.getElementById('reviewVideo');
    if (v) setTimeout(() => { v.currentTime = parseFloat(tc) || 0; }, 200);
  }
};
window.resolvePrevNote = async (shotId, sk, tk, idx) => {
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
  if (e.key === 'Escape') {
    const modal = document.getElementById('clickImgModal');
    if (modal && !modal.classList.contains('hidden')) { modal.classList.add('hidden'); return; }
    if (selectedTask) { closeDrawer(); return; }
    if (activePage !== 'main') { activePage = 'main'; renderAll(); }
  }
});

// ==================== v1.3.2 预览区直拖上传 + 右键批量特效 ====================
const _revPane = document.getElementById('reviewPane');
if (_revPane) {
  _revPane.addEventListener('dragover', (e) => { e.preventDefault(); _revPane.style.outline = '2px dashed #3b82f6'; });
  _revPane.addEventListener('dragleave', () => { _revPane.style.outline = ''; });
  _revPane.addEventListener('drop', (e) => {
    e.preventDefault(); _revPane.style.outline = '';
    if (!selectedTask || drawerMode === 'ly') return;
    if (e.dataTransfer?.files?.length) {
      stagedFiles = Array.from(e.dataTransfer.files);
      renderDrawer();
      showToast('已拖入文件', '已选中 ' + stagedFiles.length + ' 个文件，点击下方按钮即可提交上传');
    }
  });
}
document.getElementById('btnCtxSetVfxOn')?.addEventListener('click', () => {
  const set = new Set(ctxTargetShots);
  getEpShots().forEach(s => { if (set.has(s.id)) s.hasVfx = true; });
  document.getElementById('shotContextMenu')?.classList.add('hidden');
  pushState({ title: '批量标记特效', body: '已将 ' + set.size + ' 个镜头标记为特效' });
});
document.getElementById('btnCtxSetVfxOff')?.addEventListener('click', () => {
  const set = new Set(ctxTargetShots);
  getEpShots().forEach(s => { if (set.has(s.id)) s.hasVfx = false; });
  document.getElementById('shotContextMenu')?.classList.add('hidden');
  pushState({ title: '批量取消特效', body: '已取消 ' + set.size + ' 个镜头的特效标记' });
});

document.getElementById('btnLyFullscreen')?.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!selectedTask || !db) return;
  const shot = getSelectedShot();
  const framePath = shot?.ly?.frames?.[lyFrame - 1];
  const src = framePath ? '/api/media?p=' + encodeURIComponent(framePath) : lyCanvas.toDataURL();
  document.getElementById('clickImgEl').src = src;
  document.getElementById('clickImgModal').classList.remove('hidden');
});

// ==================== v1.4.0 点击表头多选勾选筛选 + 双击/右键选人 + 前缀记忆 ====================
const _pfxInp = document.getElementById('shotPrefix');
if (_pfxInp) {
  const savedPfx = localStorage.getItem('reelsync_shot_prefix');
  if (savedPfx) _pfxInp.value = savedPfx;
}
const colExcluded = { vfx: new Set(), ly: new Set(), imgMaker: new Set(), imgComment: new Set(), vidMaker: new Set(), vidComment: new Set() };
function getColOptions(col) {
  if (col === 'vfx') return [['yes', '✨ 含特效'], ['no', '普通镜头']];
  if (col === 'ly') return [['fix', '需返修/待确认'], ['ok', '正常']];
  if (col === 'imgMaker') return [['', '未分配'], ...getImgMakers().map(u => [u, u])];
  if (col === 'vidMaker') return [['', '未分配'], ...getVidMakers().map(u => [u, u])];
  if (col === 'imgComment' || col === 'vidComment') return [['has', '有意见'], ['none', '无意见'], ['approved', '已通过'], ['unapproved', '未通过']];
  return [];
}
window.openColFilter = (e, col) => {
  e.stopPropagation();
  const pop = document.getElementById('colFilterPopover');
  if (!pop) return;
  const opts = getColOptions(col);
  const ex = colExcluded[col];
  pop.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--border);padding-bottom:4px;font-size:11px;">
    <button onclick="colExcluded[${inlineArg(col)}].clear();updateFilterBadges();renderMasterTable();openColFilter(event,${inlineArg(col)})" style="padding:2px 6px;">全选</button>
    <button onclick="document.getElementById('colFilterPopover').classList.add('hidden')" style="padding:2px 6px;">完成</button>
  </div>` + opts.map(([val, label]) => `<label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;"><input type="checkbox" ${!ex.has(val) ? 'checked' : ''} onchange="toggleColFilterOpt(${inlineArg(col)},${inlineArg(val)},this.checked)" /><span>${escapeHtml(label)}</span></label>`).join('');
  pop.style.left = Math.min(e.clientX, window.innerWidth - 190) + 'px';
  pop.style.top = Math.min(e.clientY + 8, window.innerHeight - 260) + 'px';
  pop.classList.remove('hidden');
};
window.toggleColFilterOpt = (col, val, checked) => {
  if (checked) colExcluded[col].delete(val);
  else colExcluded[col].add(val);
  updateFilterBadges();
  renderMasterTable();
};
function updateFilterBadges() {
  Object.keys(colExcluded).forEach(col => {
    const b = document.getElementById('fBadge_' + col);
    if (b) b.classList.toggle('hidden', colExcluded[col].size === 0);
  });
}
window.openMakerPicker = (e, shotId, field) => {
  if (!isAdmin()) return;
  e.preventDefault(); e.stopPropagation();
  const menu = document.getElementById('makerPickerMenu');
  if (!menu) return;
  const list = field === 'imgAssignee' ? getImgMakers() : getVidMakers();
  menu.innerHTML = `<button onclick="pickMaker(${inlineArg(shotId)},${inlineArg(field)},'')" style="width:100%;text-align:left;border:none;background:transparent;color:var(--muted);">（清空）</button>` +
    list.map(u => `<button onclick="pickMaker(${inlineArg(shotId)},${inlineArg(field)},${inlineArg(u)})" style="width:100%;text-align:left;border:none;background:transparent;">👤 ${escapeHtml(u)}</button>`).join('');
  menu.style.left = Math.min(e.clientX, window.innerWidth - 150) + 'px';
  menu.style.top = Math.min(e.clientY, window.innerHeight - 220) + 'px';
  menu.classList.remove('hidden');
};
window.pickMaker = (shotId, field, val) => {
  updateField(shotId, field, val);
  document.getElementById('makerPickerMenu')?.classList.add('hidden');
};
document.addEventListener('click', () => {
  document.getElementById('colFilterPopover')?.classList.add('hidden');
  document.getElementById('makerPickerMenu')?.classList.add('hidden');
});

// ==================== v1.5.0 移除拍屏标记 + 画面左右拖拽 Scrub 播放 ====================
window.removeLyMark = (shotId, frame) => {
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
      lyDrag = true; lyStartX = e.clientX; lyStartF = lyFrame;
    });
    window.addEventListener('mousemove', (e) => {
      if (!lyDrag || !selectedTask || !db) return;
      const shot = getSelectedShot();
      if (!shot) return;
      const total = shot.ly.totalFrames || shot.ly.frames?.length || 48;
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

// ==================== v1.5.2 视频/特效状态角标快捷切换 ====================
const QUICK_STATUSES = [
  ['todo', '待制作'],
  ['pending', '待审'],
  ['rework', '返修'],
  ['director_review', '导审'],
  ['upscale_1080', '升1080'],
  ['pending_1080', '1080待审'],
  ['approved', '已完成']
];
window.openStatusPicker = (e, shotId, sk, tk) => {
  if (!isAdmin()) return;
  e.preventDefault(); e.stopPropagation();
  const menu = document.getElementById('makerPickerMenu');
  if (!menu) return;
  menu.innerHTML = QUICK_STATUSES.map(([val, label]) =>
    `<button onclick="setQuickStatus(${inlineArg(shotId)},${inlineArg(sk)},${inlineArg(tk)},${inlineArg(val)})" style="width:100%;text-align:left;border:none;background:transparent;">${escapeHtml(label)}</button>`
  ).join('');
  menu.style.left = Math.min(e.clientX, window.innerWidth - 140) + 'px';
  menu.style.top = Math.min(e.clientY + 6, window.innerHeight - 240) + 'px';
  menu.classList.remove('hidden');
};
window.setQuickStatus = (shotId, sk, tk, nextStatus) => {
  const shot = findShot(shotId);
  const cell = shot ? getCell(shot, sk, tk) : null;
  if (cell) {
    cell.status = nextStatus;
    const notifyMap = { pending: '待审', director_review: '导审', pending_1080: '1080待审' };
    const notify = notifyMap[nextStatus]
      ? { title: `新审核待办 → ${getReviewer(tk)}`, body: `${shotId} 状态已切换为【${notifyMap[nextStatus]}】，请审核` }
      : null;
    pushState(notify);
  }
  document.getElementById('makerPickerMenu')?.classList.add('hidden');
};
