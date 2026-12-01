// Every OAuth setting, with its default. A site overrides any of them with the
// module's `oauth` option; nothing here names a site, a person or a host.
const DAY = 24 * 60 * 60;

const DEFAULTS = {
  // The public address of the MCP endpoint, exactly as Claude is given it
  // (https://example.org/mcp). Default: the site's baseUrl plus /mcp.
  publicUrl: null,
  // Where a person who is not signed in is sent first. It must lead to the
  // site's own sign-in (an Apostrophe session); afterwards they land on any
  // page and are taken to the consent screen.
  loginUrl: '/login',
  // Shown on the consent screen. Default: the site's shortName.
  siteName: null,
  // Keys the hash of every stored token and code. Default: the site's
  // session secret. One of the two must be set.
  hashKey: null,
  scopes: [ 'mcp' ],
  accessTokenSeconds: 60 * 60,
  refreshTokenSeconds: 30 * DAY,
  codeSeconds: 120,
  pendingSeconds: 10 * 60,
  // A registered client that has never been used is forgotten after this long.
  clientRetentionDays: 30,
  // Callback addresses Claude uses besides loopback ones.
  redirectUris: [ 'https://claude.ai/api/mcp/auth_callback' ],
  allowLoopbackRedirects: true,
  maxRedirectUris: 5,
  rateLimits: {
    register: { max: 20, windowSeconds: 60 * 60 },
    authorize: { max: 60, windowSeconds: 60 },
    token: { max: 60, windowSeconds: 60 },
    unauthenticated: { max: 60, windowSeconds: 60 }
  }
};

function resolveConfig(options = {}) {
  return {
    ...DEFAULTS,
    ...options,
    rateLimits: Object.fromEntries(Object.entries(DEFAULTS.rateLimits).map(([ name, limit ]) => [
      name, { ...limit, ...options.rateLimits?.[name] }
    ]))
  };
}

const DEFAULT_SESSION_SECRET = 'you should have a secret';

// The key for hashing tokens: the setting, else the site's session secret.
// Refusing to start beats hashing with a key anyone can guess.
function resolveHashKey(config, sessionSecret) {
  const key = config.hashKey || sessionSecret;
  if (!key || key === DEFAULT_SESSION_SECRET) {
    throw new Error('apostrophe-mcp: set the oauth.hashKey option, or give the site a session secret.');
  }
  return key;
}

const NO_URL = 'apostrophe-mcp: set the oauth.publicUrl option or the site baseUrl.';

// Checked at start-up, so a production site without an address fails at once.
function checkMcpUrl(config, baseUrl, env = process.env.NODE_ENV) {
  if (env === 'production' && !config.publicUrl && !baseUrl) {
    throw new Error(NO_URL);
  }
}

// The exact public address of the MCP endpoint. In production it must come
// from configuration; elsewhere it may follow the request, for local work.
function resolveMcpUrl(config, baseUrl, req, env = process.env.NODE_ENV) {
  if (config.publicUrl) {
    return config.publicUrl;
  }
  if (baseUrl) {
    return new URL('/mcp', baseUrl).toString();
  }
  if (env === 'production') {
    throw new Error(NO_URL);
  }
  return `${req.protocol}://${req.get('host')}/mcp`;
}

module.exports = { DEFAULTS, resolveConfig, resolveHashKey, resolveMcpUrl, checkMcpUrl };
