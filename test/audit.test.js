const test = require('node:test');
const assert = require('node:assert/strict');
const audit = require('../lib/audit');

test('a tool\'s audit detail can add fields but never overwrite who, when or what', () => {
  const user = { _id: 'u1', username: 'pat', role: 'editor' };
  const record = audit.buildRecord({
    user,
    tool: 'whoami',
    args: {},
    outcome: 'ok',
    requestId: 'r1',
    detail: { userId: 'forged', outcome: 'forged', createdAt: 'forged', aposDocId: 'd1' }
  });
  assert.equal(record.userId, 'u1');
  assert.equal(record.outcome, 'ok');
  assert.ok(record.createdAt instanceof Date);
  assert.equal(record.aposDocId, 'd1');
});
