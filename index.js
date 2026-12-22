// @hostedinthebarn/apostrophe-mcp: an MCP server for ApostropheCMS 4, installed
// into the site as a module and served at /mcp. The design is in
// docs/adr/0002-v1-scope.md.
//
// Every call runs as the real signed-in person, with permissions capped at
// contributor, so Apostrophe itself refuses any publish. Every call is written
// to the audit log, refusals included.
const crypto = require('node:crypto');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const audit = require('./lib/audit');
const { buildServer } = require('./lib/server');
const whoami = require('./lib/tools/whoami');
const { resolveConfig, resolveHashKey, resolveMcpUrl, checkMcpUrl } = require('./lib/oauth/config');
const { createProvider, OAuthError } = require('./lib/oauth/provider');
const { CHALLENGE } = require('./lib/oauth/crypto');
const { oauthRoutes, COOKIE, PATHS } = require('./lib/oauth/routes');
const { contentTools } = require('./lib/tools');
const { tasksTools } = require('./lib/tools/tasks');
const { directorySearch } = require('./lib/tools/directory');
const { rosterDraftNextMonth, rosterGaps } = require('./lib/tools/roster');

const EDITING_ROLES = [ 'contributor', 'editor', 'admin' ];

module.exports = {
  options: {
    alias: 'mcp',
    // Claude sends a bearer token, never a cookie, so the CSRF check can't apply.
    // The OAuth endpoints are called by Claude's servers, which have no cookie.
    // The consent form carries its own single-use nonce instead.
    csrfExceptions: [ '/mcp', PATHS.register, PATHS.token, PATHS.consent ],
    // OAuth settings; every default is in lib/oauth/config.js.
    oauth: {},
    // The audit log is kept for 12 months.
    auditRetentionDays: 365,
    // The module that holds the weekly tasks list (church-system's `tasks`).
    // null leaves the three task tools out.
    tasksModule: 'tasks',

    // Member tools (directory_search, roster_draft_next_month, roster_gaps).
    // Two locks (ADR 0002): off by default, so they are not in the tool list;
    // and even when on, every call is refused unless the site's data is marked
    // as demo data.
    memberTools: false,
    // Roles allowed to use them (church-system: the office administrators).
    memberRoles: [ 'admin' ],
    // The module that says whether the data is demo data (church-system's
    // `church-demo`, via its `enabled()`), or your own `async (apos) => boolean`.
    demoModule: 'church-demo',
    demoCheck: null,
    // The record types and module the member tools read, church-system's names.
    members: {
      person: 'person',
      household: 'household',
      group: 'group',
      servingRole: 'serving-role',
      roster: 'roster'
    },
    // Where roster-logic comes from (a package name or file URL), and the
    // site's time zone, for "next month". Both are the site's to set.
    rosterLogic: '@church-system/roster-logic',
    timeZone: null,
    // For tests: a function returning the current time.
    now: null
  },

  async init(self) {
    self.tools = new Map();
    self.addTool(whoami);
    if (self.options.tasksModule) {
      tasksTools(self).forEach(tool => self.addTool(tool));
    }
    if (self.options.memberTools) {
      [ directorySearch, rosterDraftNextMonth, rosterGaps ].forEach(make => self.addTool(make(self)));
    }
    self.auditCollection = await audit.open(self.apos, self.options.auditRetentionDays);
    self.oauthConfig = resolveConfig(self.options.oauth);
    checkMcpUrl(self.oauthConfig, self.apos.baseUrl);
    self.provider = createProvider({
      apos: self.apos,
      config: self.oauthConfig,
      hashKey: resolveHashKey(self.oauthConfig, self.apos.modules['@apostrophecms/express'].sessionOptions?.secret),
      loadUser: id => self.loadUser(id),
      isEditor: user => self.isEditor(user)
    });
    await self.provider.ensureIndexes();
  },

  handlers(self) {
    return {
      'apostrophe:modulesRegistered': {
        // Once every piece type exists, so a tool is added only for a type the site has.
        registerContentTools() {
          for (const tool of contentTools(self, self.options.content, self.options.contentDeps)) {
            self.addTool(tool);
          }
        }
      }
    };
  },

  methods(self) {
    return {
      // Register a tool: { name, title, description, inputSchema (a zod raw
      // shape), readOnly, handler(req, input, { user, audit }) }. The handler
      // gets the capped, draft-mode req, never the raw request.
      addTool(tool) {
        self.tools.set(tool.name, tool);
      },

      // Who is calling? Only the bearer access tokens this module issues count;
      // a session cookie never does (the route has no CSRF check). The person
      // is loaded fresh on every call, so a role change or a deactivation
      // applies at once. Override to change it.
      async authenticate(req) {
        return self.provider.authenticateToken(req.mcpBearer);
      },

      // The person's req, capped at contributor and in draft mode. Apostrophe
      // refuses publish, unpublish and delete for it; `aposAi` marks every
      // write as AI-assisted in the version history.
      cappedReq(user) {
        return self.apos.task.getReq({
          user: { ...user, role: 'contributor' },
          mode: 'draft',
          aposAi: true
        });
      },

      // The person's own req, at their real role, in draft mode. Only for tools
      // whose target keeps its own check or is admin-only and demo-only: the
      // weekly tasks list, the member tools, the bulletin and the media library
      // (Gary, 2026-12-01). Content with Apostrophe draft copies always goes
      // through `cappedReq`.
      actingReq(user) {
        return self.apos.task.getReq({ user, mode: 'draft', aposAi: true });
      },

      async recordAudit(entry) {
        const record = audit.buildRecord(entry);
        self.logInfo('audit', record);
        // The call has already happened (and the response may be sent), so a
        // failed write is logged, never thrown.
        try {
          await self.auditCollection.insertOne({ ...record });
        } catch (error) {
          self.logError('audit-write-failed', { requestId: record.requestId, tool: record.tool, message: String(error?.message ?? error) });
        }
      },

      isEditor(user) {
        return EDITING_ROLES.includes(user.role);
      },

      // A person, loaded fresh from Apostrophe, or null when they are gone or
      // switched off. Never from a copy kept in a token.
      async loadUser(id) {
        const user = await self.apos.user.find(self.apos.task.getReq(), { _id: id }).toObject();
        return user && !user.disabled && !user.archived ? user : null;
      },

      // ---- OAuth helpers ----
      mcpUrl(req) {
        return resolveMcpUrl(self.oauthConfig, self.apos.baseUrl, req);
      },

      issuer(req) {
        return new URL(self.mcpUrl(req)).origin;
      },

      siteName() {
        return self.oauthConfig.siteName || self.apos.options.shortName;
      },

      protectedResourceMetadata(req) {
        return {
          resource: self.mcpUrl(req),
          authorization_servers: [ self.issuer(req) ],
          scopes_supported: self.oauthConfig.scopes,
          bearer_methods_supported: [ 'header' ],
          resource_name: `${self.siteName()} (drafts only)`
        };
      },

      authorizationServerMetadata(req) {
        const issuer = self.issuer(req);
        return {
          issuer,
          authorization_endpoint: new URL(PATHS.authorize, issuer).toString(),
          token_endpoint: new URL(PATHS.token, issuer).toString(),
          registration_endpoint: new URL(PATHS.register, issuer).toString(),
          response_types_supported: [ 'code' ],
          grant_types_supported: [ 'authorization_code', 'refresh_token' ],
          code_challenge_methods_supported: [ 'S256' ],
          token_endpoint_auth_methods_supported: [ 'none' ],
          scopes_supported: self.oauthConfig.scopes
        };
      },

      // What is wrong with an authorization request, as the error to send back
      // to the client, or null.
      authorizeProblem(req, query) {
        const problem = (error, description) => ({ error, error_description: description });
        if (query.response_type !== 'code') {
          return problem('unsupported_response_type', 'Only response_type=code is supported.');
        }
        if (query.code_challenge_method !== 'S256' || !CHALLENGE.test(String(query.code_challenge))) {
          return problem('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
        }
        if (query.resource !== undefined && query.resource !== self.mcpUrl(req)) {
          return problem('invalid_target', 'resource does not name this server.');
        }
        const scopes = typeof query.scope === 'string' ? query.scope.split(' ').filter(Boolean) : [];
        if (scopes.some(scope => !self.oauthConfig.scopes.includes(scope))) {
          return problem('invalid_scope', 'Unknown scope.');
        }
        return null;
      },

      requestedScope(scope) {
        const scopes = typeof scope === 'string' ? scope.split(' ').filter(Boolean) : [];
        return (scopes.length ? scopes : self.oauthConfig.scopes).join(' ');
      },

      oauthFailure(res, error) {
        if (!(error instanceof OAuthError)) {
          throw error;
        }
        return res.status(error.status).json({ error: error.error, error_description: error.message });
      },

      // WWW-Authenticate for a 401 (RFC 9728 section 5.1).
      challenge(req, presented) {
        const base = `Bearer resource_metadata="${new URL('/.well-known/oauth-protected-resource', self.issuer(req))}"`;
        return presented ? `${base}, error="invalid_token"` : base;
      },

      // Used by tests and by sites that sign someone in some other way: a
      // connection and its first tokens for a person, with no browser step.
      async issueConnection(user, { clientName = 'Direct connection', scope } = {}) {
        const client = await self.provider.registerClient({
          client_name: clientName,
          redirect_uris: [ 'http://localhost/callback' ]
        });
        const grant = await self.provider.createGrant({
          clientId: client._id, user, scope: scope ?? self.oauthConfig.scopes.join(' '), resource: null
        });
        return self.provider.mintTokens(grant);
      },

      describeCall(body) {
        if (Array.isArray(body)) {
          return { tool: 'batch', args: null, batch: true };
        }
        if (body?.method === 'tools/call') {
          return { tool: String(body.params?.name), args: body.params?.arguments };
        }
        return null;
      }
    };
  },

  middleware(self) {
    return {
      // Apostrophe answers 401 to any bearer token it did not issue, on every
      // route. Ours are different, so on /mcp the header is taken out of its
      // way, before its own middleware runs, and kept for `authenticate`.
      captureBearer: {
        before: '@apostrophecms/express',
        middleware(req, res, next) {
          const match = req.path === '/mcp' && /^Bearer (\S+)$/i.exec(req.headers.authorization || '');
          if (match) {
            req.mcpBearer = match[1];
            delete req.headers.authorization;
          }
          return next();
        }
      },

      // Apostrophe 4.35 added a core OAuth module whose routes sit on the same
      // `/.well-known/` paths and answer 404 while no core resource is on, so a
      // route of ours would never be reached. Middleware runs before any route.
      wellKnown: {
        middleware(req, res, next) {
          if (req.method !== 'GET') {
            return next();
          }
          if (req.path === '/.well-known/oauth-authorization-server') {
            return res.json(self.authorizationServerMetadata(req));
          }
          if (req.path === '/.well-known/oauth-protected-resource' || req.path === '/.well-known/oauth-protected-resource/mcp') {
            return res.json(self.protectedResourceMetadata(req));
          }
          return next();
        }
      },

      // After signing in through the site's own page, the person lands
      // wherever that page sends them. If an authorization request is waiting
      // in their browser, take them on to the consent screen.
      resumeAuthorization: {
        async middleware(req, res, next) {
          try {
            const waiting = req.method === 'GET' && req.user && req.cookies?.[COOKIE]
              && !req.path.startsWith('/oauth/') && !req.path.startsWith('/api/')
              && /text\/html/.test(req.get('accept'));
            if (!waiting) {
              return next();
            }
            const pending = await self.provider.getPending(req.cookies[COOKIE]);
            if (!pending) {
              // Stale or unknown: forget it rather than bounce the person.
              res.clearCookie(COOKIE, { path: '/' });
              return next();
            }
            // Once per request: after the consent page has been shown, browse freely.
            return pending.shownAt ? next() : res.redirect(302, PATHS.consent);
          } catch (error) {
            return next(error);
          }
        }
      }
    };
  },

  routes(self) {
    const oauth = oauthRoutes(self);
    return {
      post: {
        ...oauth.post,
        '/mcp': async (req, res) => {
          const requestId = crypto.randomUUID();
          const call = self.describeCall(req.body);
          const base = { tool: call?.tool ?? req.body?.method ?? null, args: call?.args, requestId, ip: req.ip };
          const user = await self.authenticate(req);
          if (!user) {
            // Anyone on the internet can get here, so a refusal goes to the
            // structured log only, never to the database.
            if (!await self.provider.allow('unauthenticated', req.ip)) {
              return res.set('Retry-After', '60').status(429).json({ error: 'rate_limited' });
            }
            self.logWarn('mcp-unauthenticated', { ...base, args: undefined });
            res.set('WWW-Authenticate', self.challenge(req, Boolean(req.mcpBearer)));
            return res.status(401).json({ error: 'unauthenticated' });
          }
          if (!EDITING_ROLES.includes(user.role)) {
            await self.recordAudit({ ...base, user, outcome: 'refused', reason: 'role may not use the MCP' });
            return res.status(403).json({ error: 'forbidden' });
          }
          if (call?.batch) {
            await self.recordAudit({ ...base, user, outcome: 'refused', reason: 'batches are not supported' });
            return res.status(400).json({
              jsonrpc: '2.0', error: { code: -32600, message: 'Batches are not supported.' }, id: null
            });
          }
          const state = {};
          const server = buildServer({ tools: self.tools, req: self.cappedReq(user), user, state });
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true
          });
          res.on('close', () => {
            transport.close();
            server.close();
          });
          await server.connect(transport);
          await transport.handleRequest(req, res, req.body);
          // A tools/call our wrapper never saw: an unknown tool or invalid input.
          if (call && !state.outcome) {
            Object.assign(state, { outcome: 'refused', reason: 'unknown tool or invalid input' });
          }
          if (call) {
            await self.recordAudit({ ...base, user, ...state });
          }
        }
      },
      // A stateless server has no stream to offer.
      get: {
        ...oauth.get,
        // Administrators read the audit log here (newest first; ?userId=,
        // ?tool=, ?outcome=, ?limit=).
        '/mcp/audit': async (req, res) => {
          if (req.user?.role !== 'admin') {
            return res.status(req.user ? 403 : 401).json({ error: 'administrators only' });
          }
          return res.json({ entries: await audit.list(self.auditCollection, req.query) });
        },
        '/mcp': (req, res) => res.status(405).set('Allow', 'POST').json({ error: 'method not allowed' })
      },
      delete: {
        '/mcp': (req, res) => res.status(405).set('Allow', 'POST').json({ error: 'method not allowed' })
      }
    };
  }
};
