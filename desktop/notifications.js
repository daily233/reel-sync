function isPersonal(task, user) {
  if (!user?.id || task?.recipientId !== user.id || !task.shotUid) return false;
  if (task.kind === 'assignment' || task.kind === 'production') {
    return Boolean(task.maker && task.maker === user.name);
  }
  // Review recipients are selected by the server, independently of the maker.
  return ['review', 'image-revision', 'ly'].includes(task.kind);
}

function createAlerts(tray, icon, blank, Notification, open, clock = globalThis, preview = {}) {
  let user = null;
  let timer = null;
  const active = new Set();
  const pending = new Set();
  let batchTimer = null;
  let recent = null;

  const unread = new Map();
  let sequence = 0;
  let overTray = false;
  let overPopup = false;
  let hideTimer = null;

  function cancelHide() {
    if (hideTimer !== null) clock.clearTimeout(hideTimer);
    hideTimer = null;
  }

  function hide() {
    cancelHide();
    overTray = overPopup = false;
    preview.hide?.();
  }

  function entries() {
    return [...unread.values()].reverse();
  }

  function hover(area, inside) {
    if (area === 'tray') overTray = inside;
    else overPopup = inside;
    cancelHide();
    if (overTray || overPopup) {
      if (unread.size && inside) preview.show?.(entries());
    } else {
      hideTimer = clock.setTimeout(hide, 300);
    }
  }

  function refresh() {
    const list = entries();
    const last = list[0]?.task;
    tray.setToolTip?.(last
      ? (`ReelSync · ${list.length} 条未读
` + [last.shotId, last.title, last.body].filter(Boolean).join(' · ')).slice(0, 120)
      : 'ReelSync 镜联');
    if (!last) hide();
    else if (overTray || overPopup || hideTimer !== null) preview.show?.(list);
  }

  function select(id) {
    const entry = id === undefined ? null : entries().find(item => item.id === id);
    if (!unread.size || (id !== undefined && !entry)) return;
    if (entry) unread.delete(entry.key);
    else unread.clear();
    stop();
    refresh();
    open({ ...entry?.task, recipientId: user.id, openTodo: true });
  }

  function ignore() {
    if (batchTimer !== null) clock.clearTimeout(batchTimer);
    batchTimer = null;
    pending.clear();
    recent = null;
    unread.clear();
    stop();
    refresh();
  }

  function stop() {
    hide();
    if (timer === null) return;
    clock.clearInterval(timer);
    timer = null;
    tray.setImage(icon);
  }

  function setUser(next) {
    if (next?.id !== user?.id) {
      ignore();
      for (const notice of active) notice.close();
      active.clear();
    }
    user = next;
  }

  function notify(task) {
    if (!isPersonal(task, user)) return;
    const key = JSON.stringify([task.shotUid, task.kind, task.stage, task.track, task.title, task.body]);
    if (!unread.has(key)) {
      unread.set(key, { key, id: ++sequence, task, time: Date.now() });
      refresh();
    }
    if (timer === null) {
      let visible = true;
      timer = clock.setInterval(() => {
        visible = !visible;
        tray.setImage(visible ? icon : blank);
      }, 500);
    }
    if (!Notification.isSupported()) return;
    // Keep tray updates immediate and bound the wait even during sustained pushes.
    if (recent && Date.now() - recent.time < 1000) {
      for (const entry of recent.batch) pending.add(entry);
      if (active.delete(recent.notice)) recent.notice.close();
    }
    recent = null;
    pending.add(unread.get(key));
    if (batchTimer === null) batchTimer = clock.setTimeout(flush, 1000);
  }

  function flush() {
    batchTimer = null;
    const batch = [...pending].filter(entry => unread.get(entry.key) === entry);
    pending.clear();
    if (!batch.length) return;
    const { task } = batch[0];
    const summary = batch.length > 1;
    const title = summary ? `收到 ${batch.length} 条新消息` : task.title;
    const body = summary ? batch.slice(0, 2).map(({ task }) =>
      [task.shotId, task.title || task.body || task.shotUid].filter(Boolean).join(' · ').slice(0, 50)
    ).join('\n') : task.body;
    const notice = new Notification({ title, body, icon });
    recent = { notice, batch, time: Date.now() };
    active.add(notice);
    const release = () => active.delete(notice);
    notice.once('close', release);
    notice.once('failed', release);
    notice.once('click', () => {
      if (!active.delete(notice) || !isPersonal(task, user)) return;
      for (const entry of batch) {
        if (unread.get(entry.key) === entry) unread.delete(entry.key);
      }
      stop();
      refresh();
      open(summary ? { recipientId: user.id, openTodo: true } : task);
    });
    notice.show();
  }

  return { stop, setUser, notify, entries, hover, select, ignore };
}

module.exports = { createAlerts, isPersonal };
