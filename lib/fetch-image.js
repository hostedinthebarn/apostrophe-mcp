// Fetching a picture from a web address, for sites that switch it on. The
// rules, all checked here: https only, a host on the site's own list, no
// private, loopback or link-local address (the address is looked up once, checked,
// and then connected to, so it cannot change in between), no redirects, a size
// cap while streaming, a time limit.
const dns = require('node:dns').promises;
const https = require('node:https');
const net = require('node:net');
const { Refusal } = require('./refusal');

// IPv4 rules also match an IPv4 address written in IPv6 form (::ffff:10.0.0.1).
const blocked = new net.BlockList();
for (const [ address, prefix ] of [
  [ '0.0.0.0', 8 ], [ '10.0.0.0', 8 ], [ '100.64.0.0', 10 ], [ '127.0.0.0', 8 ], [ '169.254.0.0', 16 ],
  [ '172.16.0.0', 12 ], [ '192.0.0.0', 24 ], [ '192.0.2.0', 24 ], [ '192.168.0.0', 16 ], [ '198.18.0.0', 15 ],
  [ '198.51.100.0', 24 ], [ '203.0.113.0', 24 ], [ '224.0.0.0', 4 ], [ '240.0.0.0', 4 ]
]) {
  blocked.addSubnet(address, prefix, 'ipv4');
}
for (const [ address, prefix ] of [
  [ '::', 128 ], [ '::1', 128 ], [ '64:ff9b::', 96 ], [ '100::', 64 ],
  [ '2001:db8::', 32 ], [ 'fc00::', 7 ], [ 'fe80::', 10 ], [ 'ff00::', 8 ]
]) {
  blocked.addSubnet(address, prefix, 'ipv6');
}

function isPublicAddress(address) {
  const family = net.isIPv6(address) ? 'ipv6' : 'ipv4';
  return net.isIP(address) !== 0 && !blocked.check(address, family);
}

function readBody(response, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    response.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        response.destroy();
        reject(new Refusal('That picture is bigger than this site allows.'));
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => resolve(Buffer.concat(chunks)));
    response.on('error', () => reject(new Refusal('The picture could not be fetched.')));
  });
}

// `deps` is for tests: the real lookup and https.get by default.
async function fetchImage(address, {
  allowedHosts, maxBytes, timeoutMs
}, deps = { lookup: dns.lookup, get: https.get }) {
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new Refusal('That is not a web address.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) {
    throw new Refusal('Only plain https addresses are fetched.');
  }
  const host = url.hostname.toLowerCase();
  if (!allowedHosts.map(allowed => allowed.toLowerCase()).includes(host)) {
    throw new Refusal('This site does not fetch pictures from that host.');
  }
  let addresses;
  try {
    addresses = await deps.lookup(host, { all: true });
  } catch {
    throw new Refusal('That host could not be found.');
  }
  if (!addresses.length || !addresses.every(found => isPublicAddress(found.address))) {
    throw new Refusal('That host is not a public address.');
  }
  const pinned = addresses[0];
  const response = await new Promise((resolve, reject) => {
    const request = deps.get(url, {
      timeout: timeoutMs,
      headers: { Accept: 'image/*' },
      lookup: (_host, _options, callback) => callback(null, pinned.address, pinned.family)
    }, resolve);
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', () => reject(new Refusal('The picture could not be fetched.')));
  });
  if (response.statusCode !== 200) {
    response.resume();
    throw new Refusal('The picture could not be fetched.');
  }
  if (!String(response.headers['content-type'] || '').toLowerCase().startsWith('image/')) {
    response.destroy();
    throw new Refusal('That address is not a picture.');
  }
  const declared = Number(response.headers['content-length']);
  if (declared > maxBytes) {
    response.destroy();
    throw new Refusal('That picture is bigger than this site allows.');
  }
  return readBody(response, maxBytes);
}

module.exports = { fetchImage, isPublicAddress };
