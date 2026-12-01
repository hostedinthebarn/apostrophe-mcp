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
const { contentTools } = require('./lib/tools');

const EDITING_ROLES = [ 'contributor', 'editor', 'admin' ];

module.exports = {
  options: {
    alias: 'mcp',
    // Claude sends a bearer token, never a cookie, so the CSRF check can't apply.
    csrfExceptions: [ '/mcp' ],
    // The audit log is kept for 12 months.
    auditRetentionDays: 365
  },

  async init(self) {
    self.tools = new Map();
    self.addTool(whoami);
    self.auditCollection = audit.collectionFor(self.apos);
    await audit.ensureIndex(self.auditCollection, self.options.auditRetentionDays);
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

      // Who is calling? The default is Apostrophe's own sign-in (a bearer token
      // from its login API). The OAuth layer replaces this method.
      async authenticate(req) {
        return req.user ?? null;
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

      // The person's own req, in draft mode and marked AI-assisted, with their
      // real role. Only for content Apostrophe keeps no draft copy of (the
      // bulletin, the media library); the tool itself keeps those to drafts.
      actingReq(user) {
        return self.apos.task.getReq({ user, mode: 'draft', aposAi: true });
      },

      async recordAudit(entry) {
        const record = audit.buildRecord(entry);
        await self.auditCollection.insertOne({ ...record });
        self.logInfo('audit', record);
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

  routes(self) {
    return {
      post: {
        '/mcp': async (req, res) => {
          const requestId = crypto.randomUUID();
          const call = self.describeCall(req.body);
          const base = { tool: call?.tool ?? req.body?.method ?? null, args: call?.args, requestId, ip: req.ip };
          const user = await self.authenticate(req);
          if (!user) {
            await self.recordAudit({ ...base, outcome: 'refused', reason: 'not signed in' });
            res.set('WWW-Authenticate', 'Bearer');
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
