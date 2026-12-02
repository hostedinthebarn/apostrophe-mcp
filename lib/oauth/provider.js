// The authorization server's data and rules: clients, pending requests, codes,
// grants (a "connection"), access tokens and rotating refresh tokens. It knows
// nothing about HTTP. Only keyed hashes of tokens and codes are stored.
const { randomToken, keyedHash, verifierMatches } = require('./crypto');
const { isAllowed } = require('./redirects');
const ratelimit = require('./ratelimit');

const DAY_MS = 24 * 60 * 60 * 1000;
const TOUCH_MS = 60 * 1000;
const MAX_NAME = 100;

class OAuthError extends Error {
  constructor(error, description, status = 400) {
    super(description);
    this.error = error;
    this.status = status;
  }
}

function createProvider({ apos, config, hashKey, loadUser, isEditor }) {
  const db = apos.db;
  const clients = db.collection('mcpOauthClients');
  const pending = db.collection('mcpOauthPending');
  const codes = db.collection('mcpOauthCodes');
  const tokens = db.collection('mcpOauthTokens');
  const grants = db.collection('mcpOauthGrants');
  const limits = db.collection('mcpOauthRateLimits');
  const hash = value => keyedHash(hashKey, value);
  const after = seconds => new Date(Date.now() + seconds * 1000);

  async function ensureIndexes() {
    await ratelimit.ensureIndex(limits);
    for (const collection of [ pending, codes, tokens, clients ]) {
      await collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    }
    await codes.createIndex({ hash: 1 }, { unique: true });
    await tokens.createIndex({ hash: 1 }, { unique: true });
    await grants.createIndex({ userId: 1 });
  }

  const allow = (bucket, key) => ratelimit.allow(limits, bucket, key, config.rateLimits[bucket]);

  // RFC 7591 dynamic client registration, for public clients only.
  async function registerClient(meta) {
    const bad = description => new OAuthError('invalid_client_metadata', description);
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      throw bad('Send a JSON object.');
    }
    const uris = meta.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > config.maxRedirectUris) {
      throw bad('redirect_uris must list between 1 and ' + config.maxRedirectUris + ' addresses.');
    }
    for (const uri of uris) {
      if (!isAllowed(uri, config)) {
        throw new OAuthError('invalid_redirect_uri', 'That redirect address is not allowed for this site.');
      }
    }
    if (meta.token_endpoint_auth_method !== undefined && meta.token_endpoint_auth_method !== 'none') {
      throw bad('Only public clients are supported: token_endpoint_auth_method must be "none".');
    }
    const name = typeof meta.client_name === 'string' ? meta.client_name.trim().slice(0, MAX_NAME) : '';
    const client = {
      _id: randomToken(16),
      name: name || 'An MCP client',
      redirectUris: [ ...new Set(uris) ],
      createdAt: new Date(),
      expiresAt: after(config.clientRetentionDays * DAY_MS / 1000)
    };
    await clients.insertOne(client);
    return client;
  }

  const getClient = id => (typeof id === 'string' && id ? clients.findOne({ _id: id }) : null);

  // The authorization request waits here while the person signs in and decides.
  async function createPending(request) {
    const doc = { _id: randomToken(16), nonce: randomToken(16), ...request, expiresAt: after(config.pendingSeconds) };
    await pending.insertOne(doc);
    return doc;
  }

  async function getPending(id) {
    const doc = typeof id === 'string' && id ? await pending.findOne({ _id: id }) : null;
    return doc && doc.expiresAt > new Date() ? doc : null;
  }

  const deletePending = id => pending.deleteOne({ _id: id });
  // The consent page has been shown once; the resume step stops redirecting.
  const markShown = id => pending.updateOne({ _id: id }, { $set: { shownAt: new Date() } });

  async function issueCode(request, user) {
    const code = randomToken();
    await codes.insertOne({
      hash: hash(code),
      clientId: request.clientId,
      userId: user._id,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      scope: request.scope,
      resource: request.resource ?? null,
      usedAt: null,
      grantId: null,
      expiresAt: after(config.codeSeconds)
    });
    return code;
  }

  async function mintTokens(grant) {
    const access = randomToken();
    const refresh = randomToken();
    await tokens.insertMany([
      { hash: hash(access), kind: 'access', grantId: grant._id, expiresAt: after(config.accessTokenSeconds) },
      { hash: hash(refresh), kind: 'refresh', grantId: grant._id, usedAt: null, expiresAt: after(config.refreshTokenSeconds) }
    ]);
    await clients.updateOne(
      { _id: grant.clientId },
      { $set: { expiresAt: after(config.clientRetentionDays * DAY_MS / 1000) } }
    );
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: config.accessTokenSeconds,
      refresh_token: refresh,
      scope: grant.scope
    };
  }

  async function createGrant({ clientId, user, scope, resource }) {
    const grant = {
      _id: randomToken(16),
      clientId,
      userId: user._id,
      scope,
      resource,
      createdAt: new Date(),
      lastUsedAt: null,
      revokedAt: null
    };
    await grants.insertOne(grant);
    return grant;
  }

  const revokeGrant = async id => {
    const result = await grants.updateOne({ _id: id, revokedAt: null }, { $set: { revokedAt: new Date() } });
    return result.modifiedCount === 1;
  };

  // Is this person still able to use the MCP right now?
  async function liveUser(userId) {
    const user = await loadUser(userId);
    return user && isEditor(user) ? user : null;
  }

  async function exchangeCode({ code, verifier, clientId, redirectUri, resource, expectedResource }) {
    const invalid = description => new OAuthError('invalid_grant', description);
    if (typeof code !== 'string' || !code) {
      throw new OAuthError('invalid_request', 'code is required.');
    }
    if (resource !== undefined && resource !== expectedResource) {
      throw new OAuthError('invalid_target', 'resource does not name this server.');
    }
    const record = await codes.findOneAndUpdate(
      { hash: hash(code), usedAt: null, expiresAt: { $gt: new Date() } },
      { $set: { usedAt: new Date() } }
    );
    if (!record) {
      // A code used twice: whatever it produced is withdrawn.
      const reused = await codes.findOne({ hash: hash(code) });
      if (reused?.grantId) {
        await revokeGrant(reused.grantId);
      }
      throw invalid('That code is unknown, used or expired.');
    }
    if (record.clientId !== clientId || record.redirectUri !== redirectUri) {
      throw invalid('client_id or redirect_uri does not match the authorization request.');
    }
    if (!verifierMatches(verifier, record.codeChallenge)) {
      throw invalid('code_verifier does not match the code_challenge.');
    }
    if (record.resource !== null && record.resource !== expectedResource) {
      throw new OAuthError('invalid_target', 'The code was issued for a different resource.');
    }
    const user = await liveUser(record.userId);
    if (!user) {
      throw invalid('That person can no longer use this connection.');
    }
    const grant = await createGrant({
      clientId, user, scope: record.scope, resource: record.resource
    });
    await codes.updateOne({ _id: record._id }, { $set: { grantId: grant._id } });
    return mintTokens(grant);
  }

  async function refresh({ token, clientId, resource, expectedResource }) {
    const invalid = description => new OAuthError('invalid_grant', description);
    if (typeof token !== 'string' || !token) {
      throw new OAuthError('invalid_request', 'refresh_token is required.');
    }
    if (resource !== undefined && resource !== expectedResource) {
      throw new OAuthError('invalid_target', 'resource does not name this server.');
    }
    const record = await tokens.findOneAndUpdate(
      { hash: hash(token), kind: 'refresh', usedAt: null, expiresAt: { $gt: new Date() } },
      { $set: { usedAt: new Date() } }
    );
    if (!record) {
      // A refresh token used again was stolen or replayed: withdraw the connection.
      const reused = await tokens.findOne({ hash: hash(token), kind: 'refresh' });
      if (reused) {
        await revokeGrant(reused.grantId);
      }
      throw invalid('That refresh token is unknown, used, revoked or expired.');
    }
    const grant = await grants.findOne({ _id: record.grantId, revokedAt: null });
    if (!grant || (clientId !== undefined && clientId !== grant.clientId)) {
      throw invalid('That connection is no longer valid.');
    }
    if (!await liveUser(grant.userId)) {
      throw invalid('That person can no longer use this connection.');
    }
    return mintTokens(grant);
  }

  // The person behind a bearer token, loaded fresh, or null.
  async function authenticateToken(token) {
    if (!token) {
      return null;
    }
    const record = await tokens.findOne({ hash: hash(token), kind: 'access', expiresAt: { $gt: new Date() } });
    const grant = record && await grants.findOne({ _id: record.grantId, revokedAt: null });
    // A person whose role was lowered still authenticates; the route then
    // answers 403. One who is gone or switched off does not.
    const user = grant && await loadUser(grant.userId);
    if (!user) {
      return null;
    }
    if (!grant.lastUsedAt || Date.now() - grant.lastUsedAt.getTime() > TOUCH_MS) {
      await grants.updateOne({ _id: grant._id }, { $set: { lastUsedAt: new Date() } });
    }
    return user;
  }

  async function listConnections() {
    const rows = await grants.find({}).sort({ createdAt: -1 }).limit(500).toArray();
    const out = [];
    for (const grant of rows) {
      const client = await clients.findOne({ _id: grant.clientId });
      const user = await loadUser(grant.userId);
      out.push({
        id: grant._id,
        client: client?.name ?? null,
        user: user ? { id: user._id, username: user.username, title: user.title } : null,
        scope: grant.scope,
        createdAt: grant.createdAt,
        lastUsedAt: grant.lastUsedAt,
        revokedAt: grant.revokedAt
      });
    }
    return out;
  }

  return {
    ensureIndexes,
    allow,
    registerClient,
    getClient,
    createPending,
    getPending,
    deletePending,
    markShown,
    issueCode,
    exchangeCode,
    refresh,
    createGrant,
    mintTokens,
    revokeGrant,
    authenticateToken,
    listConnections,
    collections: { clients, pending, codes, tokens, grants, limits }
  };
}

module.exports = { createProvider, OAuthError };
