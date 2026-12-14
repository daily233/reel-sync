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

test('one blink timer, reset on focus, notification click and account change', () => {
  const notices = [], images = [], opened = [];
  class Notice extends EventEmitter {
    static isSupported() { return true; }
    show() { notices.push(this); }
    close() { this.emit('close'); }
  }
  let tick = null;
  const clock = {
    setInterval(fn) { assert.equal(tick, null); tick = fn; return 0; },
    clearInterval(id) { assert.equal(id, 0); tick = null; }
  };
  const alerts = createAlerts({ setImage: image => images.push(image) }, 'icon', 'blank',
    Notice, target => opened.push(target), clock);
  alerts.setUser(user);
  alerts.notify({ ...task, recipientId: 'bob' });
  assert.equal(tick, null);
  assert.equal(notices.length, 0);
  alerts.notify(task);
  alerts.notify(task);
  tick(); tick(); tick();
  alerts.stop();
  alerts.stop();
  assert.deepEqual(images, ['blank', 'icon', 'blank', 'icon']);
  assert.equal(tick, null);
  alerts.notify(task);
  notices[2].emit('click');
  assert.deepEqual(opened, [task]);
  assert.equal(tick, null);
  alerts.notify(task);
  alerts.setUser(null);
  assert.equal(tick, null);
  alerts.setUser(user);
  notices[3].emit('click');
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
