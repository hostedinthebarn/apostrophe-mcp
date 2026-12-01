const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { Refusal, isRefusal } = require('./refusal');

const PACKAGE = require('../package.json');

function text(value) {
  return { content: [ { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) } ] };
}

// One server per request (stateless). Each tool is wrapped so that its outcome
// lands in `state`, for the route to write to the audit log: `ok`, `refused`
// (by us or by Apostrophe) or `error`. Errors that are not refusals never
// reach the model with their message, which may name internals.
function buildServer({ tools, req, user, state }) {
  const server = new McpServer({ name: 'apostrophe-mcp', version: PACKAGE.version });
  for (const tool of tools.values()) {
    server.registerTool(tool.name, {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: { readOnlyHint: Boolean(tool.readOnly), destructiveHint: false, openWorldHint: false }
    }, async input => {
      const detail = {};
      const ctx = { user, audit: extra => Object.assign(detail, extra) };
      try {
        const result = await tool.handler(req, input, ctx);
        Object.assign(state, { outcome: 'ok', detail });
        return text(result);
      } catch (error) {
        if (isRefusal(error)) {
          const message = error instanceof Refusal ? error.message : 'The site does not allow that.';
          Object.assign(state, { outcome: 'refused', reason: message, detail });
          return { ...text(message), isError: true };
        }
        Object.assign(state, { outcome: 'error', reason: String(error?.message ?? error).slice(0, 300), detail });
        return { ...text('Something went wrong. Nothing was changed that you were not told about.'), isError: true };
      }
    });
  }
  return server;
}

module.exports = { buildServer };
