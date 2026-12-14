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
