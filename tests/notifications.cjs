const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { createAlerts, isPersonal } = require('../desktop/notifications');

const user = { id: 'alice', name: 'Alice' };
const task = { recipientId: user.id, shotUid: 'shot1', kind: 'assignment', maker: user.name };

test('only authenticated recipients get assigned work and directed reviews', () => {
  for (const kind of ['assignment', 'production', 'review', 'ly', 'image-revision']) {
    const personal = { ...task, kind };
    assert.equal(isPersonal(personal, user), true);
    assert.equal(isPersonal(personal, null), false);
    assert.equal(isPersonal({ ...personal, recipientId: 'bob' }, user), false);
    assert.equal(isPersonal({ ...personal, recipientId: undefined }, user), false);
  }
  assert.equal(isPersonal({ ...task, maker: '' }, user), false);
  assert.equal(isPersonal({ ...task, kind: 'production', maker: 'Bob' }, user), false);
  assert.equal(isPersonal({ ...task, kind: 'review', maker: 'Bob' }, user), true);
  assert.equal(isPersonal({ title: '全局广播' }, user), false);
});

function nativeFixture() {
  const notices = [], images = [], opened = [];
  class Notice extends EventEmitter {
    constructor(options) { super(); this.options = options; }
    static isSupported() { return true; }
    show() { notices.push(this); }
    close() { this.emit('close'); }
  }
  let tick = null, flush = null, preview;
  const clock = {
    setTimeout(fn, ms) { assert.equal(ms, 1000); assert.equal(flush, null); flush = fn; return 1; },
    clearTimeout(id) { assert.equal(id, 1); flush = null; },
    setInterval(fn) { assert.equal(tick, null); tick = fn; return 0; },
    clearInterval(id) { assert.equal(id, 0); tick = null; }
  };
  const alerts = createAlerts({ setImage: image => images.push(image) }, 'icon', 'blank',
    Notice, target => opened.push(target), clock, { show(list) { preview = list; } });
  alerts.setUser(user);
  return { alerts, notices, images, opened, get tick() { return tick; }, get preview() { return preview; },
    flush() { const fn = flush; flush = null; fn?.(); } };
}

test('five personal pushes show one summary while the tray keeps all five and blinks', () => {
  const f = nativeFixture();
  const { alerts, notices } = f;
  const ids = ['SC01', 'SC02', 'SC03', 'SC04', 'SC05'];
  for (const shotId of ids) alerts.notify({ ...task, shotUid: shotId, shotId, title: '待审核' });
  alerts.hover('tray', true);
  assert.deepEqual(f.preview.map(entry => entry.task.shotId), ids.slice().reverse());
  assert.equal(notices.length, 0);
  f.flush();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].options.title, '收到 5 条新消息');
  assert.equal(notices[0].options.body, 'SC01 · 待审核\nSC02 · 待审核');
  f.tick(); f.tick();
  assert.deepEqual(f.images, ['blank', 'icon']);
  assert.equal(alerts.entries().length, 5);
  notices[0].emit('click');
  assert.deepEqual(f.opened, [{ recipientId: user.id, openTodo: true }]);
  assert.equal(f.tick, null);
});

test('cooldown replaces a single notice and logout cancels queued work', () => {
  const f = nativeFixture();
  const { alerts, notices } = f;
  alerts.notify({ ...task, title: '待审核', body: 'SC01' });
  f.flush();
  assert.deepEqual(notices[0].options, { title: '待审核', body: 'SC01', icon: 'icon' });
  let closed = false;
  notices[0].on('close', () => { closed = true; });
  alerts.notify({ ...task, shotUid: 'shot2' });
  assert.equal(closed, true);
  f.flush();
  assert.equal(notices[1].options.title, '收到 2 条新消息');
  alerts.notify({ ...task, shotUid: 'shot3' });
  alerts.setUser(null);
  alerts.setUser(user);
  f.flush();
  assert.equal(notices.length, 2);
});

test('one blink timer, reset on focus, notification click and account change', () => {
  const f = nativeFixture();
  const { alerts, notices, images, opened } = f;
  alerts.notify({ ...task, recipientId: 'bob' });
  assert.equal(f.tick, null);
  assert.equal(notices.length, 0);
  alerts.notify(task);
  alerts.notify(task);
  f.tick(); f.tick(); f.tick();
  alerts.stop();
  alerts.stop();
  assert.deepEqual(images, ['blank', 'icon', 'blank', 'icon']);
  assert.equal(f.tick, null);
  alerts.notify(task);
  f.flush();
  notices[0].emit('click');
  assert.deepEqual(opened, [task]);
  assert.equal(f.tick, null);
  alerts.notify(task);
  f.flush();
  alerts.setUser(null);
  assert.equal(f.tick, null);
  alerts.setUser(user);
  notices[1].emit('click');
  assert.equal(opened.length, 1);
});

function fixture() {
  const opened = [];
  const state = { opened, visible: false };
  const clock = {
    setInterval() { state.blink = true; return 0; },
    clearInterval() { state.blink = false; },
    setTimeout(fn, ms) { assert.equal(ms, 300); state.timeout = fn; return 0; },
    clearTimeout() { state.timeout = null; }
  };
  const alerts = createAlerts({
    setImage() {}, setToolTip(value) { state.tip = value; }
  }, 'icon', 'blank', { isSupported: () => false }, target => opened.push(target), clock, {
    show(list) { state.visible = true; state.list = list; },
    hide() { state.visible = false; }
  });
  alerts.setUser(user);
  return { alerts, state };
}

test('personal summaries deduplicate, update tooltip and expire across accounts', () => {
  const { alerts, state } = fixture();
  alerts.notify({ ...task, recipientId: 'bob' });
  assert.equal(alerts.entries().length, 0);
  alerts.notify(task);
  alerts.notify({ ...task });
  alerts.notify({ ...task, title: '待审核' });
  assert.match(state.tip, /2 条未读.*待审核/s);
  const old = alerts.entries()[0].id;
  alerts.setUser(null);
  assert.equal(alerts.entries().length, 0);
  assert.equal(state.tip, 'ReelSync 镜联');
  alerts.setUser(user);
  alerts.notify(task);
  alerts.select(old);
  alerts.ignore();
  assert.equal(alerts.entries().length, 0);
  assert.equal(state.opened.length, 0);
  assert.equal(state.blink, false);
});

test('hover bridges the gap and hides only after leaving both surfaces', () => {
  const { alerts, state } = fixture();
  alerts.hover('tray', true);
  assert.equal(state.visible, false);
  alerts.notify(task);
  assert.equal(state.visible, true);
  alerts.hover('tray', false);
  assert.equal(typeof state.timeout, 'function');
  alerts.hover('popup', true);
  assert.equal(state.timeout, null);
  alerts.hover('tray', true);
  alerts.hover('popup', false);
  assert.equal(state.timeout, null);
  alerts.hover('tray', false);
  assert.equal(state.visible, true);
  state.timeout();
  assert.equal(state.visible, false);
  assert.equal(state.blink, true);
});

test('select opens targeted todo once, view all consumes remaining unread', () => {
  const { alerts, state } = fixture();
  alerts.notify(task);
  alerts.notify({ ...task, shotUid: 'shot2' });
  alerts.hover('tray', true);
  const id = state.list[0].id;
  alerts.select(id);
  alerts.select(id);
  assert.equal(state.visible, false);
  assert.equal(state.blink, false);
  assert.deepEqual(alerts.entries().map(item => item.task), [task]);
  alerts.select();
  assert.deepEqual(state.opened, [
    { ...task, shotUid: 'shot2', openTodo: true },
    { recipientId: user.id, openTodo: true }
  ]);
  assert.equal(alerts.entries().length, 0);
});
