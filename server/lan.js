const os = require('node:os');
const { isIPv4 } = require('node:net');

const virtualRe = /boostnet|wintun|sing[-_ ]?box|vethernet|vmware|vmnet|virtual|vbox|wsl|hyper-v|docker|tap|tun|clash|mihomo|vpn|zerotier|tailscale|loopback|meta|sangfor|easyconnect|wireguard|radmin|npcap|本地连接\*|虚拟|^wg\d/i;
const physicalRe = /^(以太网|无线局域网|无线网络连接|ethernet|wlan|wi-fi|wifi|en\w*\d|eth\d|wlp\d)/i;

function usable(ip) {
  return isIPv4(ip) && !/^(0|127|169\.254|198\.1[89]|22[4-9]|2[3-5]\d)\./.test(ip);
}

function bits(ip) {
  return ip.split('.').reduce((n, octet) => (n << 8) | Number(octet), 0);
}

function sameSubnet(ip, { address, netmask }) {
  return isIPv4(netmask) && bits(netmask) !== 0 &&
    ((bits(ip) ^ bits(address)) & bits(netmask)) === 0;
}

function broadcastAddress({ address, netmask }) {
  if (!isIPv4(netmask)) return null;
  const hosts = ~bits(netmask);
  if (hosts < 3 || (hosts & (hosts + 1)) !== 0) return null;
  const value = bits(address) | hosts;
  return [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join('.');
}

function lanInterfaces(nets = os.networkInterfaces()) {
  let lan = null;
  let best = -1;
  const virtual = [];
  for (const [name, entries] of Object.entries(nets)) {
    for (const entry of entries || []) {
      const { family, internal, address } = entry;
      if (!['IPv4', 4].includes(family) || internal || !usable(address)) continue;
      if (virtualRe.test(name)) {
        virtual.push(entry);
        continue;
      }
      let score = physicalRe.test(name) ? 150 : 0;
      if (address.startsWith('192.168.')) score += 60;
      else if (address.startsWith('10.')) score += 30;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) score += 20;
      if (score > best) {
        lan = entry;
        best = score;
      }
    }
  }
  return { lan, virtual };
}

// Explicit hostnames and routed addresses remain supported. Discovery is local only.
function allowedHost(host, discovered = false, interfaces = lanInterfaces()) {
  if (!isIPv4(host)) return !discovered;
  const { lan, virtual } = interfaces;
  if (!usable(host) || virtual.some(v => v.address === host)) return false;
  if (lan && sameSubnet(host, lan)) return host !== broadcastAddress(lan);
  return !discovered && !virtual.some(v => sameSubnet(host, v));
}

module.exports = { lanInterfaces, broadcastAddress, allowedHost };
