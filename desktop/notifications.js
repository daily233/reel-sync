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
    const notice = new Notification({ title: task.title, body: task.body, icon });
    active.add(notice);
    const release = () => active.delete(notice);
    notice.once('close', release);
    notice.once('failed', release);
    notice.once('click', () => {
      if (!active.delete(notice) || !isPersonal(task, user)) return;
      unread.delete(key);
      stop();
      refresh();
      open(task);
    });
    notice.show();
  }

  return { stop, setUser, notify, entries, hover, select, ignore };
}

module.exports = { createAlerts, isPersonal };
