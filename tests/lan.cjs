const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');
const dgram = require('node:dgram');
const { lanInterfaces, broadcastAddress, allowedHost } = require('../server/lan');

const entry = address => ({ address, family: 'IPv4', internal: false, netmask: '255.255.255.0' });
const nets = {
  BoostNet: [entry('198.18.0.1')],
  'vEthernet (Default Switch)': [entry('192.168.144.1')],
  以太网: [entry('192.168.20.143')]
};

test('select physical Ethernet and restrict discovery to its subnet', () => {
  const interfaces = lanInterfaces(nets);
  assert.equal(interfaces.lan.address, '192.168.20.143');
  assert.equal(broadcastAddress(interfaces.lan), '192.168.20.255');
  assert.equal(broadcastAddress({ ...interfaces.lan, netmask: '255.255.254.0' }), '192.168.21.255');
  assert.equal(allowedHost('192.168.20.10', true, interfaces), true);
  assert.equal(allowedHost('192.168.21.10', true, interfaces), false);
  for (const ip of ['192.168.144.1', '192.168.144.5', '198.18.0.1', '198.19.255.254', '169.254.1.2', '127.1.0.1']) {
    assert.equal(allowedHost(ip, false, interfaces), false);
    assert.equal(allowedHost(ip, true, interfaces), false);
    if (!ip.startsWith('192.168.')) assert.equal(lanInterfaces({ Ethernet: [entry(ip)] }).lan, null);
  }
});

test('never fall back to a named virtual adapter', () => {
  for (const name of ['BoostNet', 'vEthernet', 'Wintun', 'sing-box', 'Clash', 'tun0', 'TAP-Windows', 'VPN']) {
    assert.equal(lanInterfaces({ [name]: [entry('192.168.1.2')] }).lan, null);
  }
  assert.equal(lanInterfaces({ other: [entry('192.168.0.2')], 'Wi-Fi': [entry('10.0.0.2')] }).lan.address, '10.0.0.2');
});

test('bind and advertise the same IP, disable discovery on bind failure', async t => {
  process.env.PORT = '0';
  process.env.REELSYNC_DATA_DIR = fs.mkdtempSync(os.tmpdir() + '/reelsync-lan-');
  t.after(() => fs.rmSync(process.env.REELSYNC_DATA_DIR, { recursive: true, force: true }));
  t.mock.method(os, 'networkInterfaces', () => nets);
  const create = t.mock.method(http, 'createServer');
  let fail = false;
  const sent = [];
  const bindings = [];
  let closed = 0;
  t.mock.method(dgram, 'createSocket', () => Object.assign(new EventEmitter(), {
    bind(port, address, ready) {
      bindings.push([port, address]);
      if (fail) this.emit('error', new Error('mock bind failure'));
      else ready();
    },
    setBroadcast(value) { assert.equal(value, true); },
    send(msg, port, target) { sent.push([JSON.parse(msg).url, port, target]); },
    close() { closed++; }
  }));
  const { startServer } = require('../server');
  const server = create.mock.calls[0].result;
  t.after(() => { if (server.listening) server.close(); });
  const port = await startServer();
  assert.deepEqual(sent, ['192.168.20.255', '255.255.255.255'].map(target =>
    [`http://192.168.20.143:${port}`, 41234, target]));
  await new Promise(resolve => server.close(resolve));
  fail = true;
  await startServer();
  assert.equal(server.listening, true);
  assert.equal(closed, 2);
  assert.equal(sent.length, 2);
  assert.deepEqual(bindings, [[0, '192.168.20.143'], [0, '192.168.20.143']]);
});
