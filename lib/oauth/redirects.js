// Which callback addresses a client may register, and whether a requested one
// matches a registered one.
const LOOPBACK_HOSTS = new Set([ 'localhost', '127.0.0.1', '[::1]' ]);

function parse(value) {
  try {
    const url = new URL(value);
    return url.hash ? null : url;
  } catch {
    return null;
  }
}

function isLoopback(url) {
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
}

// A registered address is allowed when it is on the configured list exactly,
// or (RFC 8252) a loopback address on any port.
function isAllowed(value, { redirectUris, allowLoopbackRedirects }) {
  if (typeof value !== 'string') {
    return false;
  }
  const url = parse(value);
  if (!url) {
    return false;
  }
  if (redirectUris.includes(value)) {
    return true;
  }
  return allowLoopbackRedirects && isLoopback(url);
}

// A requested address matches a registered one exactly, except that loopback
// addresses ignore the port.
function matches(requested, registered) {
  if (requested === registered) {
    return true;
  }
  const a = parse(requested);
  const b = parse(registered);
  if (!a || !b || !isLoopback(a) || !isLoopback(b)) {
    return false;
  }
  return a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
}

module.exports = { isAllowed, matches };
