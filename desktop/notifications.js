function isPersonal(task, user) {
  if (!user?.id || task?.recipientId !== user.id || !task.shotUid) return false;
  if (task.kind === 'assignment' || task.kind === 'production') {
    return Boolean(task.maker && task.maker === user.name);
  }
  // Review recipients are selected by the server, independently of the maker.
  return ['review', 'image-revision', 'ly'].includes(task.kind);
}

function createAlerts(tray, icon, blank, Notification, open, clock = globalThis) {
  let user = null;
  let timer = null;
  const active = new Set();

  function stop() {
    if (timer === null) return;
    clock.clearInterval(timer);
    timer = null;
    tray.setImage(icon);
  }

  function setUser(next) {
    if (next?.id !== user?.id) {
      stop();
      for (const notice of active) notice.close();
      active.clear();
    }
    user = next;
  }

  function notify(task) {
    if (!isPersonal(task, user)) return;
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
      stop();
      open(task);
    });
    notice.show();
  }

  return { stop, setUser, notify };
}

module.exports = { createAlerts, isPersonal };
