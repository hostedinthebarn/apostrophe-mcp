const crypto = require('node:crypto');

// The audit log: one append-only record per MCP tool call, refusals included,
// in the `mcpAudit` collection. A TTL index on `createdAt` keeps 12 months
// (option `auditRetentionDays`). Each record is also written to Apostrophe's
// structured log so it survives a database restore.
const DAY_SECONDS = 24 * 60 * 60;
const MAX_LIST = 500;

function hashArguments(args) {
  return crypto.createHash('sha256').update(JSON.stringify(args ?? null)).digest('hex');
}

// The one place that touches the database directly: the MCP's own audit
// collection. Everything else goes through Apostrophe's APIs (a test checks).
async function open(apos, retentionDays) {
  const collection = apos.db.collection('mcpAudit');
  await ensureIndex(collection, retentionDays);
  return collection;
}

async function ensureIndex(collection, retentionDays) {
  await collection.createIndex(
    { createdAt: 1 },
    { expireAfterSeconds: Math.round(retentionDays * DAY_SECONDS), name: 'createdAt_ttl' }
  );
  await collection.createIndex({ userId: 1, createdAt: -1 });
}

// A tool's own `detail` goes first, so it can add fields but never overwrite who, when or what.
function buildRecord({ user, tool, args, outcome, reason, detail, requestId, ip }) {
  return {
    ...detail,
    createdAt: new Date(),
    requestId,
    ip,
    userId: user?._id ?? null,
    username: user?.username ?? null,
    role: user?.role ?? null,
    tool,
    argsHash: hashArguments(args),
    outcome,
    reason: reason ?? null
  };
}

// Newest first. Filters are exact matches on known fields only.
async function list(collection, query = {}) {
  const filter = {};
  for (const key of [ 'userId', 'tool', 'outcome' ]) {
    if (typeof query[key] === 'string' && query[key]) {
      filter[key] = query[key];
    }
  }
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 100, 1), MAX_LIST);
  return collection.find(filter, { projection: { _id: 0 } }).sort({ createdAt: -1 }).limit(limit).toArray();
}

module.exports = { hashArguments, open, ensureIndex, buildRecord, list, MAX_LIST };
