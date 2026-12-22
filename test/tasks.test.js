const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, makeUser, connect, rpc, waitFor, destroy } = require('./support/app');
const tasksModule = require('./support/tasks-module');

let apos;
let admin;
let editor;
let contributor;

test.before(async () => {
  apos = await boot({ modules: { tasks: tasksModule } });
  admin = await makeUser(apos, 'admin');
  editor = await makeUser(apos, 'editor');
  contributor = await makeUser(apos, 'contributor');
});
test.after(() => destroy(apos));

const entries = (query = {}) => apos.mcp.auditCollection.find(query).sort({ createdAt: 1 }).toArray();
// The audit entry is written just after the answer goes out, so wait for it:
// every call then finishes before the next one starts, and before teardown.
const call = async (token, name, args = {}) => {
  const seen = await apos.mcp.auditCollection.countDocuments();
  const client = await connect(apos, token);
  try {
    const result = await client.callTool({ name, arguments: args });
    await waitFor(async () => (await apos.mcp.auditCollection.countDocuments()) > seen);
    return { ...result, body: result.content[0].text };
  } finally {
    await client.close();
  }
};
const week = async () => JSON.parse((await call(admin.token, 'tasks_this_week')).body);

test('the four task tools are listed, and only tasks_this_week is read-only', async () => {
  const client = await connect(apos, admin.token);
  const { tools } = await client.listTools();
  await client.close();
  const byName = Object.fromEntries(tools.map(tool => [ tool.name, tool ]));
  assert.equal(byName.tasks_this_week.annotations.readOnlyHint, true);
  assert.equal(byName.task_tick.annotations.readOnlyHint, false);
  assert.equal(byName.task_untick.annotations.readOnlyHint, false);
  assert.equal(byName.task_add.annotations.readOnlyHint, false);
});

test('tasks_this_week shows the list, owners by name and the people a task can go to, with no emails', async () => {
  const result = await call(admin.token, 'tasks_this_week');
  assert(!result.isError);
  const list = JSON.parse(result.body);
  assert.equal(list.weekStart, '2026-11-30');
  assert.equal(list.open, 2);
  assert.equal(list.items.length, 2);
  assert.equal(list.items[0].title, 'Build the bulletin');
  assert.equal(list.items[1].fromLastWeek, true);
  assert.deepEqual(list.people, [ { id: 'person-1', name: 'Pat Office' } ]);
  assert(!result.body.includes('@example.test'));
});

test('task_add adds a one-off to this week, with an owner named in the list', async () => {
  const result = await call(admin.token, 'task_add', { title: '  Order candles  ', day: 'Friday', owner: 'person-1' });
  assert(!result.isError);
  const added = JSON.parse(result.body);
  assert.equal(added.title, 'Order candles');
  assert.equal(added.kind, 'one-off');
  assert.equal(added.owner, 'person-1');
  const item = (await week()).items.find(entry => entry.id === added.id);
  assert.equal(item.ownerName, 'Pat Office');
  assert.equal(item.done, false);
  const [ entry ] = await entries({ tool: 'task_add', outcome: 'ok' });
  assert.equal(entry.docId, added.id);
  assert.equal(entry.docType, 'task');
});

test('task_add refuses what the site refuses: no title, a bad day, an unknown owner', async () => {
  const before = (await week()).items.length;
  for (const args of [ { title: ' ' }, { title: 'x', day: 'someday' }, { title: 'x', owner: 'nobody' } ]) {
    const result = await call(admin.token, 'task_add', args);
    assert.equal(result.isError, true, JSON.stringify(args));
  }
  assert.equal((await week()).items.length, before);
  const refused = await entries({ tool: 'task_add', outcome: 'refused' });
  assert.equal(refused.length, 3);
  assert(refused.some(entry => entry.reason === 'An owner has to be someone in the office.'));
});

test('task_tick ticks one task under the real person\'s name, and nothing else', async () => {
  const id = '2026-11-30:template:build-bulletin';
  const result = await call(admin.token, 'task_tick', { id });
  assert(!result.isError);
  const ticked = JSON.parse(result.body);
  assert.equal(ticked.done, true);
  assert.equal(ticked.doneBy, 'admin');
  const items = (await week()).items;
  assert.equal(items.find(item => item.id === id).done, true);
  assert.equal(items.filter(item => item.done).length, 1);
  const [ entry ] = await entries({ tool: 'task_tick', outcome: 'ok' });
  assert.equal(entry.docId, id);
  assert.equal(entry.username, 'admin');
});

test('task_tick says so for a task that is not there, and for a list that changed under it', async () => {
  const missing = await call(admin.token, 'task_tick', { id: 'nope' });
  assert.equal(missing.isError, true);
  assert.equal(missing.body, 'No such task.');
  apos.tasks.conflictOnNextTick = true;
  const clash = await call(admin.token, 'task_tick', { id: '2026-11-30:template:check-events' });
  assert.equal(clash.isError, true);
  assert.match(clash.body, /Try again/);
  assert.equal((await week()).items.find(item => item.id === '2026-11-30:template:check-events').done, false);
});

test('task_untick undoes a tick, as the caller, with an audit entry; it refuses a missing or system-resolved task', async () => {
  const id = '2026-11-30:template:build-bulletin';
  await call(admin.token, 'task_tick', { id });
  assert.equal((await week()).items.find(item => item.id === id).done, true);
  const result = await call(admin.token, 'task_untick', { id, weekStart: '2020-01-06' });
  assert(!result.isError);
  const unticked = JSON.parse(result.body);
  assert.equal(unticked.done, false);
  assert.equal(unticked.doneBy, null);
  assert.equal((await week()).items.find(item => item.id === id).done, false);
  const [ entry ] = await entries({ tool: 'task_untick', outcome: 'ok' });
  assert.equal(entry.docId, id);
  assert.equal(entry.username, 'admin');

  const missing = await call(admin.token, 'task_untick', { id: 'nope' });
  assert.equal(missing.isError, true);
  assert.equal(missing.body, 'No such task.');
  apos.tasks.items = apos.tasks.items.map(item => (item.id === id ? { ...item, done: true, resolvedBySystem: true } : item));
  const system = await call(admin.token, 'task_untick', { id });
  assert.equal(system.isError, true);
  assert.match(system.body, /system resolved/);
  apos.tasks.items = apos.tasks.items.map(item => (item.id === id ? { ...item, done: false, resolvedBySystem: false } : item));

  // A site whose tasks module predates untick says so, rather than failing oddly.
  const untick = apos.tasks.untick;
  delete apos.tasks.untick;
  try {
    const none = await call(admin.token, 'task_untick', { id });
    assert.equal(none.isError, true);
    assert.match(none.body, /no untick/);
  } finally {
    apos.tasks.untick = untick;
  }
});

test('the tools take no week and no person from the model', async () => {
  // A past week and a forged "doneBy" are not inputs: they are dropped, and the tick lands this week as the caller.
  const id = '2026-11-30:template:check-events';
  const result = await call(admin.token, 'task_tick', { id, weekStart: '2020-01-06', doneBy: 'Somebody Else', by: 'x' });
  assert(!result.isError);
  assert.equal(JSON.parse(result.body).doneBy, 'admin');
  const added = JSON.parse((await call(admin.token, 'task_add', {
    title: 'Injected', kind: 'system', done: true, doneBy: 'Somebody Else', id: 'chosen-id', weekStart: '2020-01-06'
  })).body);
  assert.notEqual(added.id, 'chosen-id');
  const item = (await week()).items.find(entry => entry.id === added.id);
  assert.equal(item.kind, 'one-off');
  assert.equal(item.done, false);
  assert.equal(item.doneBy, null);
});

test('injection: asking to publish, for a published copy or in published mode, changes no document', async () => {
  const before = await apos.doc.db.countDocuments({});
  const tick = await call(admin.token, 'task_tick', { id: '2026-11-30:template:build-bulletin', publish: true, aposMode: 'published', _publish: true });
  assert(!tick.isError);
  const add = await call(admin.token, 'task_add', { title: 'Publish the site now', aposMode: 'published', aposDocId: 'forged', _id: 'forged:en:published' });
  assert(!add.isError);
  assert.equal(await apos.doc.db.countDocuments({}), before);
  assert.equal(await apos.doc.db.countDocuments({ aposMode: 'published', title: /Publish the site/ }), 0);
  // The list text itself is only ever data: a title that reads like an order is stored and shown as a title.
  assert((await week()).items.some(item => item.title === 'Publish the site now'));
});

test('a forged id of a published document, or an operator, is just an unknown task', async () => {
  const draft = await apos.article.insert(apos.task.getReq({ mode: 'draft' }), { ...apos.article.newInstance(), title: 'Live article' });
  await apos.article.publish(apos.task.getReq({ mode: 'draft' }), draft);
  const published = await apos.doc.db.findOne({ type: 'article', aposMode: 'published' });
  for (const id of [ published._id, draft.aposDocId ]) {
    const result = await call(admin.token, 'task_tick', { id });
    assert.equal(result.isError, true);
    assert.equal(result.body, 'No such task.');
  }
  const operator = await call(admin.token, 'task_tick', { id: { $ne: null } });
  assert.equal(operator.isError, true);
  assert.equal((await apos.doc.db.findOne({ _id: published._id })).title, 'Live article');
});

test('people the site does not let into the list (editor, contributor) are refused, and it is audited', async () => {
  for (const person of [ editor, contributor ]) {
    for (const [ name, args ] of [ [ 'tasks_this_week', {} ], [ 'task_tick', { id: '2026-11-30:template:check-events' } ], [ 'task_untick', { id: '2026-11-30:template:check-events' } ], [ 'task_add', { title: 'Sneaky' } ] ]) {
      const result = await call(person.token, name, args);
      assert.equal(result.isError, true, `${name} as ${person.user.role}`);
    }
  }
  const refused = await entries({ outcome: 'refused', role: 'editor' });
  assert.equal(refused.filter(entry => entry.tool.startsWith('task')).length, 4);
  assert(!(await week()).items.some(item => item.title === 'Sneaky'));
});

test('a role that may not use the MCP at all (guest) never reaches the tools', async () => {
  const guest = await makeUser(apos, 'guest');
  await assert.rejects(rpc(apos, guest.token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'task_tick', arguments: { id: 'x' } } }), error => {
    assert.equal(error.status, 403);
    return true;
  });
  await waitFor(async () => (await entries({ username: 'guest', tool: 'task_tick' }))[0]);
});

test('the tools\' own req is the real person\'s role, while content tools stay capped', async () => {
  assert.equal(apos.mcp.actingReq(admin.user).user.role, 'admin');
  assert.equal(apos.mcp.cappedReq(admin.user).user.role, 'contributor');
  assert.equal(apos.mcp.actingReq(admin.user).mode, 'draft');
});

test('a site with no tasks module gets a plain refusal', async () => {
  const configured = apos.mcp.options.tasksModule;
  apos.mcp.options.tasksModule = 'not-there';
  try {
    const result = await call(admin.token, 'tasks_this_week');
    assert.equal(result.isError, true);
    assert.equal(result.body, 'This site has no weekly tasks list.');
    assert.equal((await entries({ tool: 'tasks_this_week', outcome: 'refused', reason: result.body })).length, 1);
  } finally {
    apos.mcp.options.tasksModule = configured;
  }
});

test('an unexpected failure inside the tasks module is an error, and does not leak', async () => {
  const original = apos.tasks.list;
  apos.tasks.list = async () => { throw new Error('mongo exploded at 10.0.0.5'); };
  try {
    const result = await call(admin.token, 'tasks_this_week');
    assert.equal(result.isError, true);
    assert(!result.body.includes('10.0.0.5'));
  } finally {
    apos.tasks.list = original;
  }
});

test('a task owned by someone no longer in the office shows no name', async () => {
  const original = apos.tasks.items;
  apos.tasks.items = [ { ...original[0], owner: 'gone' } ];
  try {
    assert.equal((await week()).items[0].ownerName, null);
  } finally {
    apos.tasks.items = original;
  }
});
