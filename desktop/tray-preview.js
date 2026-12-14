const { BrowserWindow, screen } = require('electron');
const path = require('node:path');

module.exports = function createPreview(tray) {
  const win = new BrowserWindow({
    show: false, frame: false, alwaysOnTop: true, focusable: false,
    skipTaskbar: true, resizable: false, movable: false,
    webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(__dirname, 'tray-preload.js') }
  });
  let ready = false;
  let pending = null;

  function show(list) {
    pending = list;
    if (!ready) return;
    const bounds = tray.getBounds();
    const anchor = bounds.width ? bounds : { ...screen.getCursorScreenPoint(), width: 0, height: 0 };
    const area = screen.getDisplayNearestPoint(anchor).workArea;
    const width = Math.min(344, area.width);
    const height = Math.min(94 + 68 * Math.min(5, list.length), area.height);
    const x = Math.round(anchor.x + (anchor.width - width) / 2);
    const above = anchor.y - height - 6;
    const y = above >= area.y ? above : anchor.y + anchor.height + 6;
    win.setBounds({
      width, height,
      x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(y, area.y + area.height - height))
    });
    win.webContents.send('summaries', list.map(({ id, time, task }) => ({
      id, time, title: [task.shotId, task.stage, task.title].filter(Boolean).join(' · '),
      body: String(task.body || '').slice(0, 160)
    })));
    if (!win.isVisible()) win.showInactive();
  }

  win.webContents.on('did-finish-load', () => {
    ready = true;
    if (pending) show(pending);
  });
  win.loadFile(path.join(__dirname, 'tray.html'));
  return {
    show,
    hide() {
      pending = null;
      if (!win.isDestroyed()) win.hide();
    },
    bind(alerts) {
      tray.on('mouse-enter', () => alerts.hover('tray', true));
      tray.on('mouse-leave', () => alerts.hover('tray', false));
      win.webContents.ipc.on('hover', (_, inside) => alerts.hover('popup', inside));
      win.webContents.ipc.on('select', (_, id) => alerts.select(id));
      win.webContents.ipc.on('ignore', () => alerts.ignore());
    },
    destroy() { if (!win.isDestroyed()) win.destroy(); }
  };
};
