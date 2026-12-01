const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, makeUser, connect, destroy } = require('./support/app');
const mcpModule = require('../index.js');

test('tasksModule: null leaves the task tools out of the list altogether', async () => {
  const apos = await boot({ mcp: { options: { ...mcpModule.options, tasksModule: null } } });
  try {
    const { token } = await makeUser(apos, 'admin');
    const client = await connect(apos, token);
    const { tools } = await client.listTools();
    await client.close();
    assert(tools.some(tool => tool.name === 'whoami'));
    assert(!tools.some(tool => tool.name.startsWith('task')));
  } finally {
    await destroy(apos);
  }
});
