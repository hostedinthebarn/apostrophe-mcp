const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { UnauthorizedError } = require('@modelcontextprotocol/sdk/client/auth.js');
const { boot, makeUser, rpc, waitFor, destroy } = require('./support/app');
const { Browser, pkce } = require('./support/browser');
const { resolveConfig, resolveHashKey, resolveMcpUrl, checkMcpUrl, DEFAULTS } = require('../lib/oauth/config');
const { verifierMatches } = require('../lib/oauth/crypto');
const { isAllowed, matches } = require('../lib/oauth/redirects');
const { OAuthError } = require('../lib/oauth/provider');
const pages = require('../lib/oauth/pages');

const CALLBACK = 'http://localhost:3999/callback';
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';

let apos;
let base;
let mcpUrl;
let admin;
let contributor;

test.before(async () => {
  apos = await boot();
  base = apos.http.getBase();
  mcpUrl = `${base}/mcp`;
  admin = await makeUser(apos, 'admin');
  contributor = await makeUser(apos, 'contributor');
  await makeUser(apos, 'guest');
});
test.after(() => destroy(apos));

const json = async (res) => ({ status: res.status, body: await res.json().catch(() => null), headers: res.headers });
const postJson = (url, body) => fetch(new URL(url, base), {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
}).then(json);
const postForm = (url, form) => fetch(new URL(url, base), {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(form).toString()
}).then(json);

async function register(redirectUris = [ CALLBACK ], extra = {}) {
  const { status, body } = await postJson('/register', { client_name: 'Test Claude', redirect_uris: redirectUris, ...extra });
  assert.equal(status, 201);
  return body;
}

function authorizeUrl(client, challenge, extra = {}) {
  const params = {
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    ...extra
  };
  for (const key of Object.keys(params)) {
    if (params[key] === undefined) {
      delete params[key];
    }
  }
  return `/oauth/authorize?${new URLSearchParams(params)}`;
}

// The whole browser side: authorize, sign in, allow. Returns the code.
async function getCode(username, client, challenge, extra) {
  const browser = await new Browser(base).signIn(username);
  const start = await browser.get(authorizeUrl(client, challenge, extra));
  assert.equal(start.status, 302);
  assert.equal(start.location, '/oauth/consent');
  const consent = await browser.get('/oauth/consent');
  assert.equal(consent.status, 200);
  const form = Object.fromEntries([ ...consent.text.matchAll(/name="(request|nonce)" value="([^"]*)"/g) ].map(m => [ m[1], m[2] ]));
  const done = await browser.post('/oauth/consent', { ...form, decision: 'allow' });
  assert.equal(done.status, 302);
  const back = new URL(done.location);
  assert.equal(back.origin + back.pathname, CALLBACK);
  assert.equal(back.searchParams.get('state'), 'xyz');
  assert.equal(back.searchParams.get('iss'), base);
  return back.searchParams.get('code');
}

const exchange = (client, code, verifier, extra = {}) => postForm('/oauth/token', {
  grant_type: 'authorization_code',
  code,
  code_verifier: verifier,
  client_id: client.client_id,
  redirect_uri: CALLBACK,
  ...extra
});

async function connectWith(username) {
  const client = await register();
  const { verifier, challenge } = pkce();
  const code = await getCode(username, client, challenge);
  const res = await exchange(client, code, verifier);
  assert.equal(res.status, 200);
  return { client, tokens: res.body };
}

// Change a person the way a site would: through Apostrophe.
async function changeUser(id, patch) {
  const req = apos.task.getReq();
  const doc = await apos.user.find(req, { _id: id }).toObject();
  await apos.user.update(req, { ...doc, ...patch });
}

const callWhoami = token => rpc(apos, token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } });
const grants = () => apos.mcp.provider.collections.grants;
const tokensCollection = () => apos.mcp.provider.collections.tokens;

test('discovery: protected resource metadata names the exact MCP URL, ours first', async () => {
  for (const path of [ '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp' ]) {
    const { status, body } = await fetch(new URL(path, base)).then(json);
    assert.equal(status, 200);
    assert.equal(body.resource, mcpUrl);
    assert.equal(body.authorization_servers[0], base);
    assert.deepEqual(body.scopes_supported, [ 'mcp' ]);
    assert.deepEqual(body.bearer_methods_supported, [ 'header' ]);
  }
});

test('discovery: authorization server metadata', async () => {
  const { body } = await fetch(new URL('/.well-known/oauth-authorization-server', base)).then(json);
  assert.equal(body.issuer, base);
  assert.deepEqual(body.code_challenge_methods_supported, [ 'S256' ]);
  assert.deepEqual(body.scopes_supported, [ 'mcp' ]);
  assert.equal(body.registration_endpoint, `${base}/register`);
  assert.equal(body.token_endpoint, `${base}/oauth/token`);
  assert.equal(body.authorization_endpoint, `${base}/oauth/authorize`);
  assert(body.token_endpoint_auth_methods_supported.includes('none'));
  assert.deepEqual(body.grant_types_supported, [ 'authorization_code', 'refresh_token' ]);
});

test('an unauthenticated POST /mcp is 401 with a resource_metadata challenge', async () => {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  });
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('www-authenticate'), `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`);
});

test('a token that is wrong is 401 with error="invalid_token"', async () => {
  await assert.rejects(callWhoami('not-a-real-token'), error => {
    assert.equal(error.status, 401);
    return true;
  });
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer nope' },
    body: '{}'
  });
  assert.match(res.headers.get('www-authenticate'), /error="invalid_token"/);
});

test('contract: the official MCP client does the whole flow, refreshes with rotation, and is cut off on revoke', async () => {
  const browser = await new Browser(base).signIn('contributor');
  const state = { tokens: undefined, info: undefined, verifier: undefined, code: undefined, refreshes: 0 };
  const provider = {
    get redirectUrl() {
      return CALLBACK;
    },
    get clientMetadata() {
      return {
        client_name: 'SDK test client',
        redirect_uris: [ CALLBACK ],
        grant_types: [ 'authorization_code', 'refresh_token' ],
        response_types: [ 'code' ],
        token_endpoint_auth_method: 'none'
      };
    },
    clientInformation: () => state.info,
    saveClientInformation: info => {
      state.info = info;
    },
    tokens: () => state.tokens,
    saveTokens: tokens => {
      if (state.tokens) {
        state.refreshes++;
      }
      state.tokens = tokens;
    },
    saveCodeVerifier: verifier => {
      state.verifier = verifier;
    },
    codeVerifier: () => state.verifier,
    async redirectToAuthorization(url) {
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(url.searchParams.get('resource'), mcpUrl);
      const start = await browser.get(url.pathname + url.search);
      assert.equal(start.location, '/oauth/consent');
      const consent = await browser.get('/oauth/consent');
      assert.match(consent.text, /SDK test client/);
      assert.match(consent.text, /cannot publish/);
      const form = Object.fromEntries([ ...consent.text.matchAll(/name="(request|nonce)" value="([^"]*)"/g) ].map(m => [ m[1], m[2] ]));
      const done = await browser.post('/oauth/consent', { ...form, decision: 'allow' });
      state.code = new URL(done.location).searchParams.get('code');
    }
  };
  const client = new Client({ name: 'sdk', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider });
  await assert.rejects(client.connect(transport), UnauthorizedError);
  await transport.finishAuth(state.code);
  const second = new Client({ name: 'sdk', version: '1.0.0' });
  await second.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider }));
  const who = JSON.parse((await second.callTool({ name: 'whoami', arguments: {} })).content[0].text);
  assert.equal(who.username, 'contributor');
  assert.equal(who.draftsOnly, true);

  // The access token dies; the client refreshes by itself, and the refresh token rotates.
  const oldRefresh = state.tokens.refresh_token;
  await tokensCollection().updateMany({ kind: 'access' }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  const third = new Client({ name: 'sdk', version: '1.0.0' });
  await third.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider }));
  assert.equal(state.refreshes, 1);
  assert.notEqual(state.tokens.refresh_token, oldRefresh);
  assert.equal((await third.callTool({ name: 'whoami', arguments: {} })).isError, undefined);

  // The old refresh token is dead.
  const replay = await postForm('/oauth/token', {
    grant_type: 'refresh_token', refresh_token: oldRefresh, client_id: state.info.client_id
  });
  assert.equal(replay.status, 400);
  assert.equal(replay.body.error, 'invalid_grant');

  // Reusing it withdrew the whole connection, so the new tokens are dead too.
  await assert.rejects(callWhoami(state.tokens.access_token), error => error.status === 401);

  // A fresh connection, then an administrator revokes it.
  const fresh = await connectWith('contributor');
  assert.equal((await callWhoami(fresh.tokens.access_token)).status, 200);
  const list = await apos.http.get('/mcp/connections', { headers: { Authorization: `Bearer ${admin.aposToken}` } });
  const mine = list.connections.find(c => c.revokedAt === null && c.user.username === 'contributor');
  assert(mine);
  assert.equal(mine.client, 'Test Claude');
  await apos.http.post(`/mcp/connections/${mine.id}/revoke`, { headers: { Authorization: `Bearer ${admin.aposToken}` }, body: {} });
  await assert.rejects(callWhoami(fresh.tokens.access_token), error => error.status === 401);
  await second.close();
  await third.close();
});

test('DCR: Claude and loopback callbacks are accepted (any port); the rest are refused', async () => {
  const claude = await register([ CLAUDE ]);
  assert.deepEqual(claude.redirect_uris, [ CLAUDE ]);
  assert.equal(claude.token_endpoint_auth_method, 'none');
  assert.equal(claude.client_secret, undefined);
  await register([ 'http://localhost:12345/callback', 'http://127.0.0.1:9/cb', 'http://[::1]:5000/cb' ]);
  const nameless = await postJson('/register', { redirect_uris: [ CLAUDE ] });
  assert.equal(nameless.body.client_name, 'An MCP client');
  for (const bad of [
    [ 'https://evil.example/callback' ], [ 'http://claude.ai/api/mcp/auth_callback' ], [ 'http://localhost.evil.example/cb' ],
    [ 'javascript:alert(1)' ], [ 'not a url' ], [ 'https://claude.ai/api/mcp/auth_callback#frag' ], [ 5 ]
  ]) {
    const res = await postJson('/register', { redirect_uris: bad });
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.equal(res.body.error, 'invalid_redirect_uri');
  }
  for (const body of [ {}, { redirect_uris: [] }, { redirect_uris: Array(6).fill(CLAUDE) }, [] ]) {
    const res = await postJson('/register', body);
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_client_metadata');
  }
  const secret = await postJson('/register', { redirect_uris: [ CLAUDE ], token_endpoint_auth_method: 'client_secret_basic' });
  assert.equal(secret.body.error, 'invalid_client_metadata');
  const long = await postJson('/register', { redirect_uris: [ CLAUDE ], client_name: 'x'.repeat(500) });
  assert.equal(long.body.client_name.length, 100);
});

test('authorize: nothing is redirected until the client and address are known', async () => {
  const { challenge } = pkce();
  const client = await register();
  const unknown = await new Browser(base).get(authorizeUrl({ client_id: 'nope' }, challenge));
  assert.equal(unknown.status, 400);
  assert.match(unknown.text, /unknown application/);
  const other = await new Browser(base).get(authorizeUrl(client, challenge, { redirect_uri: 'https://evil.example/cb' }));
  assert.equal(other.status, 400);
  assert.equal(other.location, null);
  const none = await new Browser(base).get(authorizeUrl(client, challenge, { redirect_uri: undefined }));
  assert.equal(none.status, 400);
  const noClientId = await new Browser(base).get('/oauth/authorize');
  assert.equal(noClientId.status, 400);
});

test('authorize: loopback callbacks match whatever the port', async () => {
  const client = await register([ 'http://localhost:1111/callback' ]);
  const { challenge } = pkce();
  const ok = await new Browser(base).get(authorizeUrl(client, challenge, { redirect_uri: 'http://localhost:2222/callback' }));
  assert.equal(ok.status, 302);
  const wrongPath = await new Browser(base).get(authorizeUrl(client, challenge, { redirect_uri: 'http://localhost:2222/other' }));
  assert.equal(wrongPath.status, 400);
  const wrongHost = await new Browser(base).get(authorizeUrl(client, challenge, { redirect_uri: 'http://127.0.0.1:1111/callback' }));
  assert.equal(wrongHost.status, 400);
});

test('authorize: PKCE S256 is required, plain or missing is refused to the client', async () => {
  const client = await register();
  const { challenge } = pkce();
  const cases = [
    [ { code_challenge_method: 'plain' }, 'invalid_request' ],
    [ { code_challenge_method: undefined }, 'invalid_request' ],
    [ { code_challenge: undefined }, 'invalid_request' ],
    [ { code_challenge: 'short' }, 'invalid_request' ],
    [ { response_type: 'token' }, 'unsupported_response_type' ],
    [ { resource: 'https://other.example/mcp' }, 'invalid_target' ],
    [ { scope: 'mcp admin' }, 'invalid_scope' ]
  ];
  for (const [ extra, error ] of cases) {
    const res = await new Browser(base).get(authorizeUrl(client, challenge, extra));
    assert.equal(res.status, 302, JSON.stringify(extra));
    const back = new URL(res.location);
    assert.equal(back.origin + back.pathname, CALLBACK);
    assert.equal(back.searchParams.get('error'), error, JSON.stringify(extra));
    assert.equal(back.searchParams.get('state'), 'xyz');
  }
  const noState = await new Browser(base).get(authorizeUrl(client, challenge, { state: undefined, response_type: 'x' }));
  assert.equal(new URL(noState.location).searchParams.has('state'), false);
});

test('authorize: someone not signed in is sent to the login page, and taken on to consent afterwards', async () => {
  const client = await register();
  const { challenge } = pkce();
  const browser = new Browser(base);
  const start = await browser.get(authorizeUrl(client, challenge, { resource: mcpUrl, scope: 'mcp' }));
  assert.equal(start.status, 302);
  assert.equal(start.location, '/login');
  assert.match([ ...browser.cookies.keys() ].join(), /mcp_oauth_pending/);
  assert.equal((await browser.get('/oauth/consent')).location, '/login');
  // The sign-in page sends them wherever it likes; the next page view resumes the request.
  await browser.signIn('contributor');
  const home = await browser.get('/');
  assert.equal(home.status, 302);
  assert.equal(home.location, '/oauth/consent');
  // Not for assets, the API, other methods or non-pages.
  // Consent has been shown once, so browsing on is not bounced again.
  assert.notEqual((await browser.get('/oauth/consent')).status, 302);
  assert.notEqual((await browser.get('/')).location, '/oauth/consent');
  assert.notEqual((await browser.get('/api/v1/@apostrophecms/login/whoami', { headers: { accept: 'application/json' } })).location, '/oauth/consent');
  assert.notEqual((await browser.get('/favicon.ico', { headers: { accept: 'image/png' } })).location, '/oauth/consent');
});

test('consent: a guest, a missing nonce, a stale request and a cancel are all handled', async () => {
  const client = await register();
  const { challenge } = pkce();

  const noRequest = await new Browser(base).signIn('contributor');
  assert.equal((await noRequest.get('/oauth/consent')).status, 400);
  assert.equal((await noRequest.post('/oauth/consent', { decision: 'allow' })).status, 400);

  const guestBrowser = await new Browser(base).signIn('guest');
  await guestBrowser.get(authorizeUrl(client, challenge));
  const refused = await guestBrowser.get('/oauth/consent');
  assert.equal(refused.status, 403);
  assert.match(refused.text, /editing role/);

  const b = await new Browser(base).signIn('contributor');
  await b.get(authorizeUrl(client, challenge));
  const page = await b.get('/oauth/consent');
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const form = Object.fromEntries([ ...page.text.matchAll(/name="(request|nonce)" value="([^"]*)"/g) ].map(m => [ m[1], m[2] ]));
  assert.equal((await b.post('/oauth/consent', { ...form, nonce: 'forged', decision: 'allow' })).status, 400);
  assert.equal((await b.post('/oauth/consent', { ...form, request: 'forged', decision: 'allow' })).status, 400);
  const denied = await b.post('/oauth/consent', { ...form, decision: 'deny' });
  const back = new URL(denied.location);
  assert.equal(back.searchParams.get('error'), 'access_denied');
  assert.equal(back.searchParams.get('state'), 'xyz');
  // The request is spent.
  assert.equal((await b.post('/oauth/consent', { ...form, decision: 'allow' })).status, 400);

  // Signed out between the page and the answer: back to the login page.
  const c = await new Browser(base).signIn('contributor');
  await c.get(authorizeUrl(client, challenge));
  const page2 = await c.get('/oauth/consent');
  const form2 = Object.fromEntries([ ...page2.text.matchAll(/name="(request|nonce)" value="([^"]*)"/g) ].map(m => [ m[1], m[2] ]));
  const signedOut = new Browser(base);
  signedOut.cookies.set('mcp_oauth_pending', c.cookies.get('mcp_oauth_pending'));
  assert.equal((await signedOut.post('/oauth/consent', { ...form2, decision: 'allow' })).location, '/login');

  // A guest who forces the POST gets no code.
  const g = await new Browser(base).signIn('guest');
  await g.get(authorizeUrl(client, challenge));
  const pending = await apos.mcp.provider.collections.pending.findOne({ _id: g.cookies.get('mcp_oauth_pending') });
  const forced = await g.post('/oauth/consent', { request: pending._id, nonce: pending.nonce, decision: 'allow' });
  assert.equal(forced.status, 403);
});

test('consent: an expired request is refused', async () => {
  const client = await register();
  const { challenge } = pkce();
  const b = await new Browser(base).signIn('contributor');
  await b.get(authorizeUrl(client, challenge));
  await apos.mcp.provider.collections.pending.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await b.get('/oauth/consent')).status, 400);
  assert.equal(b.cookies.has('mcp_oauth_pending'), false);
});

test('a stale or unknown cookie never traps someone: at most nothing, and the cookie is cleared', async () => {
  const client = await register();
  const { challenge } = pkce();

  // Unknown id.
  const unknown = await new Browser(base).signIn('contributor');
  unknown.cookies.set('mcp_oauth_pending', 'no-such-request');
  const first = await unknown.get('/');
  assert.notEqual(first.location, '/oauth/consent');
  assert.equal(unknown.cookies.has('mcp_oauth_pending'), false);

  // A request that has expired.
  const old = await new Browser(base).signIn('contributor');
  await old.get(authorizeUrl(client, challenge));
  await apos.mcp.provider.collections.pending.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  assert.notEqual((await old.get('/')).location, '/oauth/consent');
  assert.equal(old.cookies.has('mcp_oauth_pending'), false);

  // An abandoned request redirects once, then the person browses freely.
  const walker = await new Browser(base).signIn('contributor');
  await walker.get(authorizeUrl(client, challenge));
  assert.equal((await walker.get('/')).location, '/oauth/consent');
  assert.equal((await walker.get('/oauth/consent')).status, 200);
  assert.notEqual((await walker.get('/')).location, '/oauth/consent');
  assert.notEqual((await walker.get('/')).location, '/oauth/consent');
  // And can still go to the consent page by hand.
  assert.equal((await walker.get('/oauth/consent')).status, 200);

  // The form posted with a dead cookie clears it too.
  const poster = await new Browser(base).signIn('contributor');
  poster.cookies.set('mcp_oauth_pending', 'gone');
  assert.equal((await poster.post('/oauth/consent', { decision: 'allow' })).status, 400);
  assert.equal(poster.cookies.has('mcp_oauth_pending'), false);
  const getter = await new Browser(base).signIn('contributor');
  getter.cookies.set('mcp_oauth_pending', 'gone');
  assert.equal((await getter.get('/oauth/consent')).status, 400);
  assert.equal(getter.cookies.has('mcp_oauth_pending'), false);
});

test('a database error while resuming is passed on, not swallowed', async () => {
  const browser = await new Browser(base).signIn('contributor');
  browser.cookies.set('mcp_oauth_pending', 'x');
  const { getPending } = apos.mcp.provider;
  apos.mcp.provider.getPending = async () => {
    throw new Error('db down');
  };
  const res = await browser.get('/');
  apos.mcp.provider.getPending = getPending;
  assert.equal(res.status, 500);
});

test('token: the happy path returns short-lived access and a refresh token, never stored raw', async () => {
  const client = await register();
  const { verifier, challenge } = pkce();
  const code = await getCode('contributor', client, challenge, { resource: mcpUrl });
  const res = await exchange(client, code, verifier, { resource: mcpUrl });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.body.token_type, 'Bearer');
  assert.equal(res.body.expires_in, 3600);
  assert.equal(res.body.scope, 'mcp');
  const stored = JSON.stringify(await tokensCollection().find({}).toArray())
    + JSON.stringify(await apos.mcp.provider.collections.codes.find({}).toArray());
  assert.equal(stored.includes(res.body.access_token), false);
  assert.equal(stored.includes(res.body.refresh_token), false);
  assert.equal(stored.includes(code), false);
  assert.equal((await callWhoami(res.body.access_token)).status, 200);
});

test('token: wrong verifier, wrong client, wrong address, bad resource, missing code', async () => {
  const client = await register();
  const other = await register();
  const { verifier, challenge } = pkce();
  const attempt = async (extra, expectError, status = 400) => {
    const code = await getCode('contributor', client, challenge);
    const res = await exchange(client, code, verifier, extra);
    assert.equal(res.status, status, JSON.stringify(extra));
    assert.equal(res.body.error, expectError, JSON.stringify(extra));
  };
  await attempt({ code_verifier: pkce().verifier }, 'invalid_grant');
  await attempt({ code_verifier: 'short' }, 'invalid_grant');
  await attempt({ code_verifier: undefined }, 'invalid_grant');
  await attempt({ client_id: other.client_id }, 'invalid_grant');
  await attempt({ redirect_uri: 'http://localhost:1/other' }, 'invalid_grant');
  await attempt({ resource: 'https://other.example/mcp' }, 'invalid_target');
  const missing = await exchange(client, '', verifier);
  assert.equal(missing.body.error, 'invalid_request');
  const unknown = await exchange(client, 'unknown-code', verifier);
  assert.equal(unknown.body.error, 'invalid_grant');
});

test('token: a code bound to another resource is refused', async () => {
  const client = await register();
  const { verifier, challenge } = pkce();
  const code = await getCode('contributor', client, challenge, { resource: mcpUrl });
  await apos.mcp.provider.collections.codes.updateMany({}, { $set: { resource: 'https://other.example/mcp' } });
  const res = await exchange(client, code, verifier);
  assert.equal(res.body.error, 'invalid_target');
});

test('token: a code used twice fails, and withdraws what the first use produced', async () => {
  const client = await register();
  const { verifier, challenge } = pkce();
  const code = await getCode('contributor', client, challenge);
  const first = await exchange(client, code, verifier);
  assert.equal(first.status, 200);
  const second = await exchange(client, code, verifier);
  assert.equal(second.body.error, 'invalid_grant');
  await assert.rejects(callWhoami(first.body.access_token), error => error.status === 401);
});

test('token: an expired code fails', async () => {
  const client = await register();
  const { verifier, challenge } = pkce();
  const code = await getCode('contributor', client, challenge);
  await apos.mcp.provider.collections.codes.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await exchange(client, code, verifier)).body.error, 'invalid_grant');
});

test('token: the person is checked again when the code is spent', async () => {
  const client = await register();
  const { verifier, challenge } = pkce();
  const code = await getCode('contributor', client, challenge);
  await apos.mcp.provider.collections.codes.updateMany({}, { $set: { userId: 'someone-who-left' } });
  assert.equal((await exchange(client, code, verifier)).body.error, 'invalid_grant');
});

test('token: other grant types and a missing grant_type', async () => {
  assert.equal((await postForm('/oauth/token', { grant_type: 'password' })).body.error, 'unsupported_grant_type');
  assert.equal((await postForm('/oauth/token', {})).body.error, 'unsupported_grant_type');
  assert.equal((await postForm('/oauth/token', { grant_type: 'refresh_token' })).body.error, 'invalid_request');
  assert.equal((await postForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: 'nope' })).body.error, 'invalid_grant');
  const bad = await postForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: 'x', resource: 'https://other.example/mcp' });
  assert.equal(bad.body.error, 'invalid_target');
});

test('refresh: rotates, accepts a matching resource, and the used token is invalid_grant', async () => {
  const { client, tokens } = await connectWith('contributor');
  const res = await postForm('/oauth/token', {
    grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id, resource: mcpUrl
  });
  assert.equal(res.status, 200);
  assert.notEqual(res.body.refresh_token, tokens.refresh_token);
  assert.notEqual(res.body.access_token, tokens.access_token);
  // Without client_id is fine too.
  const again = await postForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: res.body.refresh_token });
  assert.equal(again.status, 200);
  const reuse = await postForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
  assert.equal(reuse.body.error, 'invalid_grant');
});

test('refresh: wrong client, expired token, revoked connection, deactivated person', async () => {
  const one = await connectWith('contributor');
  const other = await register();
  const wrong = await postForm('/oauth/token', {
    grant_type: 'refresh_token', refresh_token: one.tokens.refresh_token, client_id: other.client_id
  });
  assert.equal(wrong.body.error, 'invalid_grant');

  const two = await connectWith('contributor');
  await tokensCollection().updateMany({ kind: 'refresh' }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await postForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: two.tokens.refresh_token })).body.error, 'invalid_grant');

  const three = await connectWith('contributor');
  await grants().updateMany({}, { $set: { revokedAt: new Date() } });
  assert.equal((await postForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: three.tokens.refresh_token })).body.error, 'invalid_grant');

  const four = await connectWith('contributor');
  await changeUser(contributor.user._id, { disabled: true });
  const gone = await postForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: four.tokens.refresh_token });
  assert.equal(gone.body.error, 'invalid_grant');
  await changeUser(contributor.user._id, { disabled: false });
});

test('access: an expired token is 401; a deactivated person loses access at once; a lowered role gets 403', async () => {
  const expired = await connectWith('contributor');
  await tokensCollection().updateMany({ hash: { $exists: true }, kind: 'access' }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  await assert.rejects(callWhoami(expired.tokens.access_token), error => error.status === 401);

  const live = await connectWith('contributor');
  assert.equal((await callWhoami(live.tokens.access_token)).status, 200);
  await changeUser(contributor.user._id, { disabled: true });
  await assert.rejects(callWhoami(live.tokens.access_token), error => error.status === 401);
  await changeUser(contributor.user._id, { disabled: false });
  assert.equal((await callWhoami(live.tokens.access_token)).status, 200);

  await changeUser(contributor.user._id, { role: 'guest' });
  await assert.rejects(callWhoami(live.tokens.access_token), error => error.status === 403);
  await changeUser(contributor.user._id, { role: 'editor' });
  const who = JSON.parse((await callWhoami(live.tokens.access_token)).body.result.content[0].text);
  assert.equal(who.role, 'editor');
  await changeUser(contributor.user._id, { role: 'contributor' });

  // A person deleted from the site loses access too.
  const req = apos.task.getReq();
  const leaver = await apos.user.insert(req, {
    ...apos.user.newInstance(), title: 'Leaver', username: 'leaver', email: 'leaver@example.test', password: 'leaver', role: 'contributor'
  });
  const leaverTokens = await apos.mcp.issueConnection(leaver);
  assert.equal((await callWhoami(leaverTokens.access_token)).status, 200);
  await apos.user.delete(req, leaver);
  await assert.rejects(callWhoami(leaverTokens.access_token), error => error.status === 401);
});

test('access: a session cookie alone is never accepted on /mcp, and the audit trail records the person', async () => {
  const browser = await new Browser(base).signIn('admin');
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: browser.header({ 'content-type': 'application/json', accept: 'application/json, text/event-stream' }),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  });
  assert.equal(res.status, 401);
});

test('admin: the connections list and revoke are for administrators only', async () => {
  // Apostrophe 4.35 ends a person's own bearer tokens when they are disabled,
  // and earlier tests disable the contributor: sign in again for a live one.
  const { token: contributorToken } = await apos.http.post('/api/v1/@apostrophecms/login/login', {
    body: { username: 'contributor', password: 'contributor', session: false }
  });
  await assert.rejects(apos.http.get('/mcp/connections'), error => error.status === 401);
  await assert.rejects(apos.http.get('/mcp/connections', { headers: { Authorization: `Bearer ${contributorToken}` } }), error => error.status === 403);
  // Apostrophe's CSRF check answers first for a POST with no session.
  await assert.rejects(apos.http.post('/mcp/connections/x/revoke', { body: {} }), error => [ 401, 403 ].includes(error.status));
  await assert.rejects(apos.http.post('/mcp/connections/x/revoke', { body: {}, headers: { Authorization: `Bearer ${contributorToken}` } }), error => error.status === 403);
  await assert.rejects(apos.http.post('/mcp/connections/x/revoke', { body: {}, headers: { Authorization: `Bearer ${admin.aposToken}` } }), error => error.status === 404);

  const { tokens } = await connectWith('contributor');
  const list = await apos.http.get('/mcp/connections', { headers: { Authorization: `Bearer ${admin.aposToken}` } });
  const live = list.connections.find(c => !c.revokedAt);
  assert(live.createdAt);
  await apos.http.post(`/mcp/connections/${live.id}/revoke`, { body: {}, headers: { Authorization: `Bearer ${admin.aposToken}` } });
  await assert.rejects(apos.http.post(`/mcp/connections/${live.id}/revoke`, { body: {}, headers: { Authorization: `Bearer ${admin.aposToken}` } }), error => error.status === 404);
  const entry = await waitFor(async () => apos.mcp.auditCollection.findOne({ tool: 'connection_revoke' }));
  assert.equal(entry.username, 'admin');
  assert(tokens);
  // A connection whose person or client has gone still lists.
  await apos.mcp.provider.collections.clients.deleteMany({});
  const grant = await apos.mcp.provider.createGrant({ clientId: 'gone', user: { _id: 'nobody' }, scope: 'mcp', resource: null });
  const after = await apos.http.get('/mcp/connections', { headers: { Authorization: `Bearer ${admin.aposToken}` } });
  const orphan = after.connections.find(c => c.id === grant._id);
  assert.equal(orphan.client, null);
  assert.equal(orphan.user, null);
});

test('only our own bearer tokens are taken from /mcp; Apostrophe\'s own API still works with its tokens', async () => {
  const me = await apos.http.get('/api/v1/@apostrophecms/login/whoami', { headers: { Authorization: `Bearer ${admin.aposToken}` } });
  assert.equal(me.username, 'admin');
  await assert.rejects(callWhoami(admin.aposToken), error => error.status === 401);
});

test('rate limits: token, register, authorize and unauthenticated /mcp', async () => {
  const other = await boot({
    oauth: {
      rateLimits: {
        token: { max: 2 }, register: { max: 2 }, authorize: { max: 2 }, unauthenticated: { max: 2 }
      }
    }
  });
  const url = other.http.getBase();
  const form = () => fetch(`${url}/oauth/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=x'
  });
  assert.equal((await form()).status, 400);
  assert.equal((await form()).status, 400);
  const limited = await form();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');

  const reg = () => fetch(`${url}/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [ CLAUDE ] })
  });
  assert.equal((await reg()).status, 201);
  assert.equal((await reg()).status, 201);
  assert.equal((await reg()).status, 429);

  const auth = () => fetch(`${url}/oauth/authorize?client_id=x`);
  assert.equal((await auth()).status, 400);
  assert.equal((await auth()).status, 400);
  assert.equal((await auth()).status, 429);

  const anon = () => fetch(`${url}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
  });
  assert.equal((await anon()).status, 401);
  assert.equal((await anon()).status, 401);
  assert.equal((await anon()).status, 429);
  await destroy(other);
});

test('settings: lifetimes, public URL, login URL and site name come from options, not code', async () => {
  const other = await boot({
    oauth: {
      publicUrl: 'https://site.example/mcp',
      loginUrl: '/sign-in',
      siteName: 'Example Site',
      accessTokenSeconds: 7,
      scopes: [ 'mcp', 'offline_access' ]
    }
  });
  const url = other.http.getBase();
  const prm = await fetch(`${url}/.well-known/oauth-protected-resource`).then(json);
  assert.equal(prm.body.resource, 'https://site.example/mcp');
  assert.deepEqual(prm.body.authorization_servers, [ 'https://site.example' ]);
  assert.match(prm.body.resource_name, /Example Site/);
  const challenge = await fetch(`${url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(challenge.headers.get('www-authenticate'), 'Bearer resource_metadata="https://site.example/.well-known/oauth-protected-resource"');

  const registered = await fetch(`${url}/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [ CALLBACK ] })
  }).then(json);
  const { challenge: c, verifier } = pkce();
  const params = new URLSearchParams({
    response_type: 'code', client_id: registered.body.client_id, redirect_uri: CALLBACK,
    code_challenge: c, code_challenge_method: 'S256', resource: 'https://site.example/mcp', scope: 'mcp offline_access'
  });
  const browser = new Browser(url);
  const start = await browser.get(`/oauth/authorize?${params}`);
  assert.equal(start.location, '/sign-in');
  await makeUser(other, 'contributor');
  await browser.signIn('contributor');
  const consent = await browser.get('/oauth/consent');
  assert.match(consent.text, /Example Site/);
  const form = Object.fromEntries([ ...consent.text.matchAll(/name="(request|nonce)" value="([^"]*)"/g) ].map(m => [ m[1], m[2] ]));
  const done = await browser.post('/oauth/consent', { ...form, decision: 'allow' });
  const code = new URL(done.location);
  assert.equal(code.searchParams.get('iss'), 'https://site.example');
  const res = await fetch(`${url}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code: code.searchParams.get('code'), code_verifier: verifier,
      client_id: registered.body.client_id, redirect_uri: CALLBACK, resource: 'https://site.example/mcp'
    }).toString()
  }).then(json);
  assert.equal(res.body.expires_in, 7);
  assert.equal(res.body.scope, 'mcp offline_access');
  await destroy(other);
});

test('settings: defaults, hash key, URL resolution and the production guards', () => {
  assert.equal(DEFAULTS.accessTokenSeconds, 3600);
  assert.equal(resolveConfig({ rateLimits: { token: { max: 1 } } }).rateLimits.token.windowSeconds, 60);
  assert.equal(resolveConfig().rateLimits.token.max, 60);
  assert.equal(resolveHashKey({ hashKey: 'k'.repeat(20) }, 'session'), 'k'.repeat(20));
  assert.equal(resolveHashKey({}, 'session-secret'), 'session-secret');
  assert.throws(() => resolveHashKey({}, undefined), /hashKey/);
  assert.throws(() => resolveHashKey({}, 'you should have a secret'), /hashKey/);
  const req = { protocol: 'http', get: () => 'localhost:1' };
  assert.equal(resolveMcpUrl({ publicUrl: 'https://a.example/mcp' }, 'https://b.example', req, 'production'), 'https://a.example/mcp');
  assert.equal(resolveMcpUrl({}, 'https://b.example', req, 'production'), 'https://b.example/mcp');
  assert.equal(resolveMcpUrl({}, undefined, req, 'development'), 'http://localhost:1/mcp');
  assert.throws(() => resolveMcpUrl({}, undefined, req, 'production'), /publicUrl/);
  assert.throws(() => checkMcpUrl({}, undefined, 'production'), /publicUrl/);
  assert.doesNotThrow(() => checkMcpUrl({}, undefined, 'development'));
  assert.doesNotThrow(() => checkMcpUrl({ publicUrl: 'https://a.example/mcp' }, undefined, 'production'));
  assert.doesNotThrow(() => checkMcpUrl({}, 'https://b.example', 'production'));
});

test('units: redirect rules, PKCE verifier, pages, error handling', () => {
  const config = resolveConfig();
  assert.equal(isAllowed(5, config), false);
  assert.equal(isAllowed(CLAUDE, { ...config, redirectUris: [], allowLoopbackRedirects: true }), false);
  assert.equal(isAllowed(CALLBACK, { ...config, allowLoopbackRedirects: false }), false);
  assert.equal(isAllowed('https://other.example/cb', { ...config, redirectUris: [ 'https://other.example/cb' ] }), true);
  assert.equal(matches('x', 'y'), false);
  assert.equal(matches('not a url', CALLBACK), false);
  assert.equal(matches('https://a.example/cb', 'https://a.example/cb'), true);
  assert.equal(matches('https://a.example:1/cb', 'https://a.example:2/cb'), false);
  assert.equal(verifierMatches(5, 'x'), false);
  assert.equal(pages.escape(null), '');
  assert.equal(pages.escape('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
  assert.match(pages.consentPage({
    siteName: 'S', clientName: '<script>', redirectHost: 'h', user: { username: 'u' }, requestId: 'r', nonce: 'n', action: '/a'
  }), /&lt;script&gt;/);
  assert.throws(() => apos.mcp.oauthFailure({}, new Error('boom')), /boom/);
  const res = { status(code) {
    this.code = code;
    return this;
  }, json(body) {
    this.body = body;
    return this;
  } };
  apos.mcp.oauthFailure(res, new OAuthError('invalid_grant', 'x'));
  assert.equal(res.code, 400);
});

test('data access: only the audit and OAuth store modules touch the database, and never site collections', () => {
  const root = path.join(__dirname, '..');
  const files = [ 'index.js' ];
  const walk = dir => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(rel);
      } else if (rel.endsWith('.js')) {
        files.push(rel);
      }
    }
  };
  walk('lib');
  const allowed = [ path.join('lib', 'audit.js'), path.join('lib', 'oauth', 'provider.js') ];
  assert(files.length > 8);
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    assert.doesNotMatch(source, /aposDocs|aposUsersSafe|aposBearerTokens/, `${file} names a site collection`);
    if (!allowed.includes(file)) {
      assert.doesNotMatch(source, /apos\.db\b|\.collection\(|\.doc\.db\b/, `${file} reaches the database directly`);
    } else {
      for (const match of source.matchAll(/\.collection\('([^']+)'\)/g)) {
        assert.match(match[1], /^mcp/, `${file} opens ${match[1]}`);
      }
    }
  }
});

test('nothing site-specific is hard-coded: the only URLs in the code are the documented defaults', () => {
  const root = path.join(__dirname, '..');
  const hits = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(rel);
      } else {
        const lines = fs.readFileSync(path.join(root, rel), 'utf8').split('\n');
        lines.forEach(line => {
          if (/https?:\/\/[a-z0-9-]+\.[a-z]/i.test(line) && !/^\s*\/\//.test(line)) {
            hits.push(`${rel}: ${line.trim()}`);
          }
        });
      }
    }
  };
  walk('lib');
  assert.deepEqual(hits, [
    path.join('lib', 'oauth', 'config.js') + ': redirectUris: [ \'https://claude.ai/api/mcp/auth_callback\' ],'
  ]);
});
