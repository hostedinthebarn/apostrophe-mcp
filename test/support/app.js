// A real Apostrophe on a real MongoDB, with this module installed, plus a
// made-up `article` piece type and a test-only tool that saves articles
// through the same draft helper the content tools use.
const crypto = require('node:crypto');
const t = require('apostrophe/test-lib/util.js');
const { z } = require('zod');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { saveDraft } = require('../../lib/draft');
const { Refusal } = require('../../lib/refusal');

const mcpModule = require('../../index.js');

// Every app gets its own database, named from the server in
// APOS_MONGODB_URI, and destroy() drops only that one.
// Apostrophe reads APOS_MONGODB_URI first, so that is what we set.
const BASE_URI = process.env.APOS_MONGODB_URI || 'mongodb://localhost:27017/test';

function uniqueUri() {
  const url = new URL(BASE_URI);
  url.pathname = `/apos-mcp-test-${crypto.randomBytes(6).toString('hex')}`;
  return url.toString();
}

// Tests make many requests from one address, so the limits are lifted unless a
// test is about them.
const HIGH_LIMITS = Object.fromEntries([ 'register', 'authorize', 'token', 'unauthenticated' ].map(name => [ name, { max: 100000 } ]));

// Types shaped like church-system's: the weekly bulletin (one record per
// Sunday, not localized, no draft and published copies), the stock event module
// with the church's added fields, and a home page with plain fields and a
// rich-text area.
function churchLikeModules({ bulletinRoles = 'admin' } = {}) {
  const handFields = Object.fromEntries([
    'prayerRequests', 'continuePraying', 'shutIns', 'military', 'devotional', 'announcements', 'figures'
  ].map(name => [ name, { type: 'string', textarea: true } ]));
  return {
    '@apostrophecms/page': {
      options: { types: [ { name: '@apostrophecms/home-page', label: 'Home' } ] }
    },
    '@apostrophecms/home-page': {
      fields: {
        add: {
          heroTitle: { type: 'string' },
          heroButtonLabel: { type: 'string' },
          intro: { type: 'string', textarea: true },
          missionCards: {
            type: 'array',
            titleField: 'title',
            max: 8,
            fields: { add: { title: { type: 'string', required: true }, text: { type: 'string', textarea: true } } }
          },
          latestUrl: { type: 'url' },
          secretNote: { type: 'string' },
          story: {
            type: 'area',
            options: { widgets: { '@apostrophecms/rich-text': {}, '@apostrophecms/image': {} } }
          }
        }
      }
    },
    bulletin: {
      extend: '@apostrophecms/piece-type',
      options: {
        alias: 'bulletin', label: 'Bulletin', localized: false, searchable: false,
        viewRole: bulletinRoles, editRole: bulletinRoles, publishRole: 'admin'
      },
      fields: {
        add: {
          weekOf: { type: 'date', required: true },
          status: { type: 'select', def: 'draft', readOnly: true, choices: [ { label: 'Draft', value: 'draft' }, { label: 'Signed off', value: 'signedOff' } ] },
          overflowOverride: { type: 'boolean', def: false, readOnly: true },
          figuresDate: { type: 'date' },
          ...handFields
        }
      },
      handlers(self) {
        return {
          beforeSave: {
            sunday(req, doc) {
              if (new Date(`${doc.weekOf}T12:00:00Z`).getUTCDay() !== 0) {
                throw self.apos.error('invalid', 'A bulletin is for a Sunday. Pick the Sunday it is for.');
              }
            }
          },
          beforeInsert: {
            async oneAWeek(req, doc) {
              if (await self.apos.doc.db.findOne({ type: self.name, weekOf: doc.weekOf })) {
                throw self.apos.error('invalid', 'There is already a bulletin for that Sunday.');
              }
            }
          }
        };
      }
    },
    '@apostrophecms/event': {
      improve: '@apostrophecms/event',
      options: { alias: 'event' },
      fields: {
        add: {
          place: { type: 'string' },
          publicEvent: { type: 'boolean', def: true },
          regularService: { type: 'boolean', def: false },
          announceFrom: { type: 'date' },
          notifyFacebook: { type: 'boolean', def: true },
          status: {
            type: 'select',
            def: 'scheduled',
            choices: [ { label: 'Scheduled', value: 'scheduled' }, { label: 'Changed', value: 'changed' }, { label: 'Cancelled', value: 'cancelled' } ]
          },
          eventGroupId: { type: 'string', hidden: true, readOnly: true },
          isClone: { type: 'boolean', hidden: true, readOnly: true },
          seriesException: { type: 'boolean', hidden: true, readOnly: true }
        }
      },
      handlers(self) {
        return {
          beforeSave: {
            // As church-system does: a direct save of one occurrence of a series is a one-off.
            async markSeriesException(req, piece) {
              if (piece.aposMode !== 'draft' || !piece.eventGroupId || !piece._id) {
                return;
              }
              const stored = await self.apos.doc.db.findOne({ _id: piece._id });
              if (stored && !stored.seriesException && (stored.startDate !== piece.startDate || stored.title !== piece.title)) {
                piece.seriesException = true;
              }
            }
          }
        };
      }
    },
    '@apostrophecms/event-page': {}
  };
}

async function boot(extra = {}) {
  process.env.APOS_MONGODB_URI = uniqueUri();
  const apos = await t.create({
    root: module,
    modules: {
      mcp: { ...mcpModule, ...extra.mcp, options: { ...mcpModule.options, ...extra.mcp?.options, oauth: { hashKey: 'test-hash-key-test-hash-key', rateLimits: HIGH_LIMITS, ...extra.oauth } } },
      ...(extra.bare ? {} : churchLikeModules(extra)),
      article: {
        extend: '@apostrophecms/piece-type',
        options: { alias: 'article' },
        fields: { add: { body: { type: 'string' } } }
      },
      ...extra.modules
    }
  });
  apos.mcp.addTool({
    name: 'article_save',
    description: 'Test tool: save an article draft.',
    inputSchema: { aposDocId: z.string().optional(), title: z.string(), body: z.string().optional() },
    async handler(req, input, ctx) {
      const doc = await saveDraft(req, apos.article, {
        aposDocId: input.aposDocId, fields: input, allowed: [ 'title', 'body' ]
      });
      ctx.audit({ docId: doc.aposDocId, docType: doc.type });
      return { aposDocId: doc.aposDocId, aposMode: doc.aposMode };
    }
  });
  apos.mcp.addTool({
    name: 'always_refuses',
    description: 'Test tool.',
    inputSchema: {},
    async handler() {
      throw new Refusal('No.');
    }
  });
  apos.mcp.addTool({
    name: 'publish_attempt',
    description: 'Test tool: asks Apostrophe to publish as the capped person.',
    inputSchema: { aposDocId: z.string() },
    async handler(req, input) {
      const draft = await apos.article.find(req, { aposDocId: input.aposDocId }).toObject();
      await apos.article.publish(req, draft);
      return 'published';
    }
  });
  apos.mcp.addTool({
    name: 'explodes',
    description: 'Test tool.',
    inputSchema: {},
    async handler() {
      throw new Error('secret internal detail');
    }
  });
  apos.mcp.addTool({
    name: 'throws_string',
    description: 'Test tool.',
    inputSchema: {},
    async handler() {
      throw 'plain string';
    }
  });
  return apos;
}

// Apostrophe's own token for the test user of this role.
async function signIn(apos, role) {
  const { token } = await apos.http.post('/api/v1/@apostrophecms/login/login', {
    body: { username: role, password: role, session: false }
  });
  return token;
}

async function makeUser(apos, role) {
  const user = await t.createUser(apos, role);
  // `token` is one of ours (what Claude would send to /mcp); `aposToken` is
  // Apostrophe's own, for its REST API and the administrator routes.
  const aposToken = await signIn(apos, role);
  const { access_token: token } = await apos.mcp.issueConnection(user);
  return { user, token, aposToken };
}

async function connect(apos, token) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${apos.http.getBase()}/mcp`), {
    requestInit: { headers: token ? { Authorization: `Bearer ${token}` } : {} }
  });
  await client.connect(transport);
  return client;
}

function rpc(apos, token, body, headers = {}) {
  return apos.http.post('/mcp', {
    body,
    fullResponse: true,
    headers: {
      Accept: 'application/json, text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers
    }
  });
}

async function waitFor(fn, timeout = 3000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) {
      return value;
    }
    if (Date.now() > end) {
      throw new Error('timed out waiting');
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

// Calls a tool through the official client and parses the answer.
async function run(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content[0].text;
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // an error message, not JSON
  }
  return { isError: Boolean(result.isError), text, json };
}

module.exports = { boot, makeUser, signIn, connect, rpc, waitFor, run, destroy: t.destroy };
