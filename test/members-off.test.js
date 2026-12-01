const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, makeUser, connect, waitFor, destroy } = require('./support/app');
const memberModules = require('./support/member-types');

test('with the setting off (the default) the member tools are not in the tool list, demo or not', async () => {
  process.env.CHURCH_DEMO_MODE = '1';
  const apos = await boot({ modules: memberModules() });
  try {
    apos.modules['church-demo'].options.enabled = true;
    const { token } = await makeUser(apos, 'admin');
    const client = await connect(apos, token);
    const { tools } = await client.listTools();
    const asked = await client.callTool({ name: 'directory_search', arguments: {} });
    await client.close();
    await waitFor(async () => apos.mcp.auditCollection.findOne({ tool: 'directory_search' }));
    assert(tools.some(tool => tool.name === 'whoami'));
    for (const name of [ 'directory_search', 'roster_draft_next_month', 'roster_gaps' ]) {
      assert(!tools.some(tool => tool.name === name), name);
    }
    assert.equal(asked.isError, true);
  } finally {
    delete process.env.CHURCH_DEMO_MODE;
    await destroy(apos);
  }
});
