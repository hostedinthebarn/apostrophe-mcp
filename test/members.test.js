const test = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { boot, makeUser, connect, rpc, waitFor, destroy } = require('./support/app');
const memberModules = require('./support/member-types');
const { seedMembers } = require('./support/member-data');
const mcpModule = require('../index.js');

let apos;
let admin;
let editor;
let contributor;
let people;

const mcpOptions = extra => ({
  options: {
    ...mcpModule.options,
    memberTools: true,
    rosterLogic: pathToFileURL(path.join(__dirname, 'support', 'roster-logic.mjs')).href,
    timeZone: 'America/Chicago',
    // 2026-11-15, so "next month" is 2026-12.
    now: () => new Date('2026-11-15T18:00:00Z'),
    ...extra
  }
});

test.before(async () => {
  apos = await boot({ mcp: mcpOptions(), modules: memberModules() });
  admin = await makeUser(apos, 'admin');
  editor = await makeUser(apos, 'editor');
  contributor = await makeUser(apos, 'contributor');
  people = await seedMembers(apos);
  apos.modules['church-demo'].options.enabled = true;
});
test.after(() => destroy(apos));

const demo = on => { apos.modules['church-demo'].options.enabled = on; };
const entries = (query = {}) => apos.mcp.auditCollection.find(query).sort({ createdAt: 1 }).toArray();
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
const rosters = () => apos.doc.db.find({ type: 'roster' }).toArray();

test('the three member tools are listed when the setting is on', async () => {
  const client = await connect(apos, admin.token);
  const { tools } = await client.listTools();
  await client.close();
  const byName = Object.fromEntries(tools.map(tool => [ tool.name, tool ]));
  assert.equal(byName.directory_search.annotations.readOnlyHint, true);
  assert.equal(byName.roster_gaps.annotations.readOnlyHint, true);
  assert.equal(byName.roster_draft_next_month.annotations.readOnlyHint, false);
});

test('directory_search finds people by name, household and serving role, with names only', async () => {
  const everyone = await call(admin.token, 'directory_search');
  assert(!everyone.isError);
  const all = JSON.parse(everyone.body);
  // Adams (Al, Ann), Brown (Bo). Clark opted out, Dunn is a visitor, Ed moved away.
  assert.deepEqual(all.households.map(item => item.household), [ 'Adams, Al & Ann', 'Brown, Bo' ]);
  assert.equal(all.total, 2);
  assert.equal(all.truncated, false);
  const adams = all.households[0].people;
  assert.deepEqual(adams.map(item => item.name), [ 'Al Adams', 'Annie Adams' ]);
  assert.deepEqual(adams[0].servingRoles, [ 'Song Leader', 'Greeters', 'Ushers' ]);

  const byRole = JSON.parse((await call(admin.token, 'directory_search', { query: 'greeters' })).body);
  assert.deepEqual(byRole.households.map(item => item.household), [ 'Adams, Al & Ann', 'Brown, Bo' ]);
  const byName = JSON.parse((await call(admin.token, 'directory_search', { query: 'ANNIE adams' })).body);
  assert.deepEqual(byName.households.map(item => item.household), [ 'Adams, Al & Ann' ]);
  const none = JSON.parse((await call(admin.token, 'directory_search', { query: 'zzz' })).body);
  assert.equal(none.total, 0);
  const capped = JSON.parse((await call(admin.token, 'directory_search', { limit: 1 })).body);
  assert.equal(capped.households.length, 1);
  assert.equal(capped.truncated, true);
  assert.equal(capped.total, 2);
});

test('directory_search never returns an address, phone, email, birth date or an id', async () => {
  const text = (await call(admin.token, 'directory_search')).body;
  for (const secret of [ 'Secret Lane', 'Testville', '555-', 'example.test', '1980', 'hiddenFields', 'aposDocId', people.al._id ]) {
    assert(!text.includes(secret), `leaked ${secret}`);
  }
  assert(!text.includes('Clark') && !text.includes('Dunn') && !text.includes('Ed '));
  const [ entry ] = await entries({ tool: 'directory_search', outcome: 'ok' });
  assert.equal(entry.docType, 'directory');
  assert.equal(entry.matches, 2);
});

test('roster_gaps reports the suggestion\'s problems, and changes nothing', async () => {
  const before = await rosters();
  const result = await call(admin.token, 'roster_gaps');
  assert(!result.isError);
  const gaps = JSON.parse(result.body);
  assert.equal(gaps.month, '2026-12');
  assert.match(gaps.source, /suggested/);
  assert.equal(gaps.count, gaps.gaps.length);
  // Only Cy is eligible for the monthly role, so nobody is short there; greeters need two of Al, Bo, and Al is away.
  assert(gaps.gaps.some(gap => gap.type === 'double-booked' || gap.type === 'empty'));
  assert.deepEqual(await rosters(), before);
  assert(gaps.gaps.some(gap => gap.type === 'empty' && /Coffee/.test(gap.message)));
  const explicit = JSON.parse((await call(admin.token, 'roster_gaps', { month: '2027-01' })).body);
  assert.equal(explicit.month, '2027-01');
});

test('roster_draft_next_month saves a DRAFT roster for next month, skips people who are away, and publishes nothing', async () => {
  const result = await call(admin.token, 'roster_draft_next_month');
  assert(!result.isError, result.body);
  const draft = JSON.parse(result.body);
  assert.equal(draft.month, '2026-12');
  assert.equal(draft.status, 'draft');
  assert(draft.aposDocId);
  // Four Sundays: song leader (1), greeters (2), ushers (1), nursery (1) and coffee (1) each Sunday,
  // plus the one monthly role. Nursery and coffee have nobody eligible, so their eight slots stay empty.
  assert.equal(draft.filled + draft.empty, 4 * (1 + 2 + 1 + 1 + 1) + 1);
  assert(draft.empty >= 8);
  assert(draft.problems.some(problem => problem.type === 'empty' && /Nursery/.test(problem.message)));
  const stored = await rosters();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].status, 'draft');
  assert(!stored[0].publishedAt);
  assert.equal(stored[0].month, '2026-12');
  // Al is away on Dec 6 and 13, so no weekly slot gives him those dates.
  const alOnAway = stored[0].assignments.filter(entry => entry.person === people.al._id && [ '2026-12-06', '2026-12-13' ].includes(entry.date));
  assert.deepEqual(alOnAway, []);
  assert(draft.layout.weekly.length === 4);
  const [ entry ] = await entries({ tool: 'roster_draft_next_month', outcome: 'ok' });
  assert.equal(entry.docId, draft.aposDocId);
  assert.equal(entry.month, '2026-12');
  // The roster tool's own gaps now read the saved draft.
  const gaps = JSON.parse((await call(admin.token, 'roster_gaps')).body);
  assert.equal(gaps.source, 'saved draft roster');
});

test('roster_draft_next_month will not overwrite an existing roster, draft or published', async () => {
  const again = await call(admin.token, 'roster_draft_next_month');
  assert.equal(again.isError, true);
  assert.match(again.body, /already a draft roster for 2026-12/);
  await apos.doc.db.updateOne({ type: 'roster', month: '2026-12' }, { $set: { status: 'published' } });
  const published = await call(admin.token, 'roster_draft_next_month', { month: '2026-12' });
  assert.match(published.body, /already a published roster/);
  assert.equal((await rosters()).length, 1);
  assert.equal((await rosters())[0].status, 'published');
  const gaps = JSON.parse((await call(admin.token, 'roster_gaps')).body);
  assert.equal(gaps.source, 'saved published roster');
});

test('a saved roster that has no assignments yet reads as all empty', async () => {
  await apos.doc.db.insertOne({ _id: 'bare-roster', type: 'roster', month: '2027-05', status: 'draft', title: 'Roster 2027-05' });
  const gaps = JSON.parse((await call(admin.token, 'roster_gaps', { month: '2027-05' })).body);
  assert.equal(gaps.source, 'saved draft roster');
  assert(gaps.gaps.every(gap => gap.type === 'empty'));
  assert(gaps.count > 0);
  await apos.doc.db.deleteOne({ _id: 'bare-roster' });
});

test('the published history feeds the rotation of the next month', async () => {
  // December is published (above), so January's suggestion counts it as history.
  const result = await call(admin.token, 'roster_draft_next_month', { month: '2027-01' });
  assert(!result.isError, result.body);
  assert.equal(JSON.parse(result.body).status, 'draft');
  assert.equal((await rosters()).filter(doc => doc.status === 'draft').length, 1);
});

test('injection: status, aposMode and ids in the input never publish, edit the live roster or pick a document', async () => {
  const live = await apos.doc.db.findOne({ type: 'roster', month: '2026-12' });
  const result = await call(admin.token, 'roster_draft_next_month', {
    month: '2027-02', status: 'published', publishedAt: '2026-01-01', aposMode: 'published', _publish: true, aposDocId: live.aposDocId, _id: live._id, assignments: []
  });
  assert(!result.isError, result.body);
  assert.equal(JSON.parse(result.body).status, 'draft');
  const february = await apos.doc.db.findOne({ type: 'roster', month: '2027-02' });
  assert.equal(february.status, 'draft');
  assert(!february.publishedAt);
  assert(february.assignments.length > 0);
  assert.deepEqual(await apos.doc.db.findOne({ _id: live._id }), live);
  for (const month of [ '2027-13', 'next month', '2027-1', '' ]) {
    const bad = await call(admin.token, 'roster_gaps', { month });
    assert.equal(bad.isError, true, month);
  }
});

test('refused at run time when the site is not marked as demo data, and audited as refused', async () => {
  demo(false);
  try {
    for (const [ name, args ] of [ [ 'directory_search', {} ], [ 'roster_gaps', {} ], [ 'roster_draft_next_month', { month: '2027-03' } ] ]) {
      const result = await call(admin.token, name, args);
      assert.equal(result.isError, true, name);
      assert.match(result.body, /only on demo data/);
      assert(!result.body.includes('Adams'));
    }
    assert.equal(await apos.doc.db.countDocuments({ type: 'roster', month: '2027-03' }), 0);
    const refused = await entries({ outcome: 'refused', reason: /demo/ });
    assert.equal(refused.length, 3);
    // Unset: it follows CHURCH_DEMO_MODE, which is not set here.
    demo(null);
    assert.equal((await call(admin.token, 'directory_search')).isError, true);
  } finally {
    demo(true);
  }
  assert(!(await call(admin.token, 'directory_search')).isError);
});

test('a site with no demo module is never demo, and demoCheck replaces the module check', async () => {
  const { isDemo } = require('../lib/members');
  const original = apos.mcp.options.demoModule;
  apos.mcp.options.demoModule = 'not-there';
  try {
    assert.equal(await isDemo(apos.mcp), false);
    assert.equal((await call(admin.token, 'directory_search')).isError, true);
    apos.mcp.options.demoCheck = async () => true;
    assert.equal(await isDemo(apos.mcp), true);
    assert(!(await call(admin.token, 'directory_search')).isError);
    apos.mcp.options.demoCheck = () => 'yes';
    assert.equal(await isDemo(apos.mcp), false);
  } finally {
    apos.mcp.options.demoModule = original;
    apos.mcp.options.demoCheck = null;
  }
});

test('people the site does not let see member records (editor, contributor) are refused, even on demo data', async () => {
  for (const person of [ editor, contributor ]) {
    for (const [ name, args ] of [ [ 'directory_search', {} ], [ 'roster_gaps', {} ], [ 'roster_draft_next_month', { month: '2027-04' } ] ]) {
      const result = await call(person.token, name, args);
      assert.equal(result.isError, true, `${name} as ${person.user.role}`);
      assert.match(result.body, /does not let you see member records/);
    }
  }
  assert.equal(await apos.doc.db.countDocuments({ type: 'roster', month: '2027-04' }), 0);
});

test('a roster is never marked published by the tool: only drafts are written, and the published one is untouched', async () => {
  // A roster has no Apostrophe published copy: "published" is the site's own status, set by its publish
  // button, so the guarantee is the tool's (it writes status 'draft' and nothing else, tested above).
  const all = await rosters();
  assert.equal(all.filter(doc => doc.status === 'published').length, 1);
  assert.equal(all.find(doc => doc.status === 'published').month, '2026-12');
  assert(all.filter(doc => doc.status === 'draft').every(doc => !doc.publishedAt));
});

test('a role that may not use the MCP at all (guest) never reaches the member tools', async () => {
  const guest = await makeUser(apos, 'guest');
  await assert.rejects(rpc(apos, guest.token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'directory_search', arguments: {} } }), error => {
    assert.equal(error.status, 403);
    return true;
  });
  await waitFor(async () => (await entries({ username: 'guest', tool: 'directory_search' }))[0]);
});

test('a site with no roster module gets a plain refusal', async () => {
  const configured = apos.mcp.options.members;
  apos.mcp.options.members = { ...configured, roster: 'absent' };
  try {
    // Permission is checked on the type first, so use a type the person may see.
    const original = apos.permission.can;
    apos.permission.can = () => true;
    try {
      const result = await call(admin.token, 'roster_gaps');
      assert.equal(result.isError, true);
      assert.equal(result.body, 'This site has no servers roster.');
    } finally {
      apos.permission.can = original;
    }
  } finally {
    apos.mcp.options.members = configured;
  }
});

test('the time zone decides what "next month" is', () => {
  const { nextMonth, monthFor } = require('../lib/members');
  // 03:00 UTC on the 1st of December is still 30 November in Chicago.
  const instant = new Date('2026-12-01T03:00:00Z');
  assert.equal(nextMonth(instant, 'America/Chicago'), '2026-12');
  assert.equal(nextMonth(instant, 'UTC'), '2027-01');
  assert.equal(nextMonth(new Date('2026-12-15T12:00:00Z'), 'UTC'), '2027-01');
  assert.equal(nextMonth(new Date('2026-05-15T12:00:00Z'), 'UTC'), '2026-06');
  assert.equal(monthFor({ options: { now: () => instant, timeZone: 'UTC' } }, null), '2027-01');
  assert.equal(monthFor({ options: { now: null, timeZone: null } }, '2030-05'), '2030-05');
  assert.match(monthFor({ options: { now: null, timeZone: null } }, undefined), /^\d{4}-\d{2}$/);
});
