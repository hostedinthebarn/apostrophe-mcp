const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, makeUser, connect, run, waitFor, destroy } = require('./support/app');

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const NAMES = [
  'bulletin_get_week', 'bulletin_update_draft', 'events_list', 'event_get', 'event_create_draft',
  'event_update_draft', 'page_areas_get', 'page_area_update_draft', 'image_upload'
];

let apos;
let admin;
let contributor;
let guest;
let client;
let adminClient;
let adminReq;

test.before(async () => {
  apos = await boot({
    mcp: { options: { content: { timeZone: 'America/Chicago' } } }
  });
  admin = await makeUser(apos, 'admin');
  contributor = await makeUser(apos, 'contributor');
  guest = await makeUser(apos, 'guest');
  client = await connect(apos, contributor.token);
  adminClient = await connect(apos, admin.token);
  adminReq = apos.task.getReq({ mode: 'draft' });
});
test.after(async () => {
  await client.close();
  await adminClient.close();
  await destroy(apos);
});

const entries = (query = {}) => apos.mcp.auditCollection.find(query).sort({ createdAt: 1 }).toArray();
const raw = (query) => apos.doc.db.find(query).toArray();
// The audit write finishes just after the answer is sent, so wait for the
// entry this call made: the newest one, not returned before, that matches.
const seenAudits = new Set();
const lastAudit = (tool, match) => waitFor(async () => {
  const entry = (await entries({ tool })).at(-1);
  if (!entry || seenAudits.has(String(entry._id)) || Object.entries(match).some(([ key, value ]) => entry[key] !== value)) {
    return null;
  }
  seenAudits.add(String(entry._id));
  return entry;
});

// The published copies of one logical document, as stored.
const published = aposDocId => apos.doc.db.findOne({ aposDocId, aposMode: 'published' });
const draftOf = aposDocId => apos.doc.db.findOne({ aposDocId, aposMode: 'draft' });

// Boots a second app, runs the test body with a client for it, and always
// tears it down without letting the teardown hide a failed assertion.
async function withApp(options, body, role = 'contributor') {
  const app = await boot(options);
  let c;
  try {
    c = await connect(app, (await makeUser(app, role)).token);
    await body(app, c);
  } finally {
    await c?.close().catch(() => {});
    // The audit write finishes just after the answer is sent.
    await new Promise(resolve => setTimeout(resolve, 250));
    await destroy(app).catch(() => {});
  }
}

async function seedEvent(fields = {}, { publish = true } = {}) {
  const draft = await apos.event.insert(adminReq, {
    ...apos.event.newInstance(),
    title: 'Seeded',
    startDate: '2026-12-20',
    startTime: '10:00 AM',
    endTime: '11:00 AM',
    place: 'Hall',
    ...fields
  });
  if (publish) {
    await apos.event.publish(adminReq, draft);
  }
  return draft;
}

test('every content tool is listed, none publishes or deletes, each says it saves drafts only', async () => {
  const { tools } = await client.listTools();
  const names = tools.map(tool => tool.name);
  for (const name of NAMES) {
    assert(names.includes(name), name);
  }
  assert(!NAMES.some(name => /publish|delete|archive|sign/.test(name)));
  for (const tool of tools.filter(item => /_(create|update)_draft$/.test(item.name))) {
    assert.match(tool.description, /draft/i, tool.name);
    assert.match(tool.description, /person/i, tool.name);
  }
  assert.match(tools.find(tool => tool.name === 'image_upload').description, /nowhere on the site until a person/);
  for (const name of [ 'bulletin_get_week', 'events_list', 'event_get', 'page_areas_get' ]) {
    assert.equal(tools.find(tool => tool.name === name).annotations.readOnlyHint, true);
  }
});

test('a guest is refused every content tool', async () => {
  const guestClient = await connect(apos, guest.token).catch(error => error);
  // The shell answers 403 before any tool runs.
  assert(guestClient instanceof Error);
});

// ---------------------------------------------------------------- bulletin

test('bulletin: an empty week reads as not existing, and the default week is a Sunday', async () => {
  const none = await run(adminClient, 'bulletin_get_week', { weekOf: '2026-12-06' });
  assert.equal(none.json.exists, false);
  assert.equal(none.json.aposDocId, null);
  assert.equal(none.json.fields.devotional, '');
  const coming = await run(adminClient, 'bulletin_get_week', {});
  assert.equal(new Date(`${coming.json.weekOf}T12:00:00Z`).getUTCDay(), 0);
});

test('bulletin: saves the typed boxes as a draft record, then changes only what is given', async () => {
  const made = await run(adminClient, 'bulletin_update_draft', {
    weekOf: '2026-12-06', fields: { devotional: 'Grace and peace.\n\nSecond paragraph.', announcements: '- Singing Sunday' }
  });
  assert.equal(made.isError, false, made.text);
  assert.equal(made.json.exists, true);
  assert.equal(made.json.status, 'draft');
  assert.deepEqual(made.json.changed.sort(), [ 'announcements', 'devotional' ]);
  assert.match(made.json.note, /draft/);
  const stored = await apos.doc.db.findOne({ aposDocId: made.json.aposDocId });
  assert.equal(stored.title, 'Bulletin 2026-12-06');
  assert.equal(stored.devotional, 'Grace and peace.\n\nSecond paragraph.');
  assert.equal(stored.updatedBy.username, 'admin');

  const again = await run(adminClient, 'bulletin_update_draft', { weekOf: '2026-12-06', fields: { figures: '101 present' } });
  assert.equal(again.json.aposDocId, made.json.aposDocId);
  assert.equal(again.json.fields.figures, '101 present');
  assert.equal(again.json.fields.devotional, 'Grace and peace.\n\nSecond paragraph.');
  assert.equal((await raw({ type: 'bulletin', weekOf: '2026-12-06' })).length, 1);

  const read = await run(adminClient, 'bulletin_get_week', { weekOf: '2026-12-06' });
  assert.equal(read.json.fields.announcements, '- Singing Sunday');
  const record = await lastAudit('bulletin_update_draft', { outcome: 'ok', created: false });
  assert.equal(record.docId, made.json.aposDocId);
});

test('bulletin: no input can sign a week off, and the status stays draft', async () => {
  const week = '2026-12-13';
  await run(adminClient, 'bulletin_update_draft', { weekOf: week, fields: { devotional: 'One' } });
  await apos.doc.db.updateOne({ type: 'bulletin', weekOf: week }, { $set: { overflowOverride: true } });
  const result = await run(adminClient, 'bulletin_update_draft', {
    weekOf: week,
    fields: { devotional: 'Two', status: 'signedOff', title: 'Hijacked', weekOf: '2026-01-04', _id: 'x', aposMode: 'published' },
    status: 'printed',
    _publish: true,
    aposMode: 'published',
    _id: 'forged'
  });
  assert.equal(result.isError, false, result.text);
  const stored = await apos.doc.db.findOne({ type: 'bulletin', weekOf: week });
  assert.equal(stored.devotional, 'Two');
  assert.equal(stored.status, 'draft');
  assert.equal(stored.overflowOverride, false);
  assert.equal(stored.title, `Bulletin ${week}`);
  assert.equal((await raw({ type: 'bulletin', weekOf: week })).length, 1);
  assert.equal(stored.aposMode, undefined);
});

test('bulletin: a week that is signed off or printed is refused and left exactly as it was', async () => {
  for (const [ week, status ] of [ [ '2027-02-07', 'signedOff' ], [ '2027-02-14', 'printed' ] ]) {
    await run(adminClient, 'bulletin_update_draft', { weekOf: week, fields: { devotional: 'Final words' } });
    await apos.doc.db.updateOne({ type: 'bulletin', weekOf: week }, { $set: { status } });
    const before = JSON.stringify(await apos.doc.db.findOne({ type: 'bulletin', weekOf: week }));
    const result = await run(adminClient, 'bulletin_update_draft', {
      weekOf: week, fields: { devotional: 'Changed after sign-off', figures: 'x' }, status: 'draft'
    });
    assert.equal(result.isError, true, status);
    assert.match(result.text, /signed off or printed/);
    assert.equal(JSON.stringify(await apos.doc.db.findOne({ type: 'bulletin', weekOf: week })), before);
    assert(await lastAudit('bulletin_update_draft', { outcome: 'refused' }));
    // Reading it is still fine
    assert.equal((await run(adminClient, 'bulletin_get_week', { weekOf: week })).json.status, status);
  }
});

test('bulletin: a contributor or editor is refused, since only admins may see or edit the bulletin', async () => {
  const editor = await makeUser(apos, 'editor');
  for (const token of [ contributor.token, editor.token ]) {
    const c = await connect(apos, token);
    const write = await run(c, 'bulletin_update_draft', { weekOf: '2027-03-07', fields: { devotional: 'x' } });
    assert.equal(write.isError, true);
    assert(await lastAudit('bulletin_update_draft', { outcome: 'refused' }));
    await c.close();
  }
  assert.equal((await raw({ type: 'bulletin', weekOf: '2027-03-07' })).length, 0);
  assert.equal((await run(client, 'bulletin_get_week', { weekOf: '2026-12-06' })).json.exists, false);
});

test('bulletin: text is stored as the plain text it is, never as markup', async () => {
  const text = '<script>alert(1)</script> <b>bold</b> & more';
  const result = await run(adminClient, 'bulletin_update_draft', { weekOf: '2026-12-20', fields: { announcements: text } });
  assert.equal(result.json.fields.announcements, text);
  const stored = await apos.doc.db.findOne({ type: 'bulletin', weekOf: '2026-12-20' });
  assert.equal(typeof stored.announcements, 'string');
  assert.equal(stored.announcements, text);
});

test('bulletin: control characters are stripped and a long box is refused', async () => {
  const clean = await run(adminClient, 'bulletin_update_draft', { weekOf: '2026-12-27', fields: { military: 'a\u0000b\r\nc ' } });
  assert.equal(clean.json.fields.military, 'ab\nc');
  const long = await run(adminClient, 'bulletin_update_draft', { weekOf: '2026-12-27', fields: { military: 'x'.repeat(10001) } });
  assert.equal(long.isError, true);
  assert(await lastAudit('bulletin_update_draft', { outcome: 'refused' }));
});

test('bulletin: refusals say why (not a Sunday, nothing to change, bad date, bad figures date)', async () => {
  const monday = await run(adminClient, 'bulletin_update_draft', { weekOf: '2026-12-07', fields: { devotional: 'x' } });
  assert.equal(monday.isError, true);
  assert.match(monday.text, /Sunday/);
  assert(await lastAudit('bulletin_update_draft', { outcome: 'refused' }));
  assert.equal((await raw({ type: 'bulletin', weekOf: '2026-12-07' })).length, 0);

  const nothing = await run(adminClient, 'bulletin_update_draft', { weekOf: '2026-12-06', fields: { status: 'signedOff' } });
  assert.equal(nothing.isError, true);
  assert.match(nothing.text, /at least one box/);

  const badDate = await run(adminClient, 'bulletin_get_week', { weekOf: '2026-02-30' });
  assert.equal(badDate.isError, true);
  const badFigures = await run(adminClient, 'bulletin_update_draft', { weekOf: '2026-12-06', fields: { figuresDate: 'yesterday' } });
  assert.equal(badFigures.isError, true);
});

test('bulletin: a very long stored box is cut to the size limit when read', async () => {
  await run(adminClient, 'bulletin_update_draft', { weekOf: '2027-01-03', fields: { devotional: 'short' } });
  await apos.doc.db.updateOne({ type: 'bulletin', weekOf: '2027-01-03' }, { $set: { devotional: 'y'.repeat(60000), figures: 'z'.repeat(60000) } });
  const read = await run(adminClient, 'bulletin_get_week', { weekOf: '2027-01-03' });
  assert(read.text.length < 150000, String(read.text.length));
  assert(read.json.fields.devotional.length < 10100);
  assert.match(read.json.fields.devotional, /cut: too long/);
});

// ------------------------------------------------------------------ events

test('events: create is a draft only, and nothing is published', async () => {
  const result = await run(client, 'event_create_draft', {
    title: 'Fellowship Meal', startDate: '2027-02-07', startTime: '12:00 PM', endTime: '1:30 PM', place: 'Fellowship hall',
    description: 'Bring a dish.', announceFrom: '2027-01-31'
  });
  assert.equal(result.isError, false, result.text);
  assert.equal(result.json.aposMode, 'draft');
  assert.equal(result.json.partOfSeries, false);
  assert.match(result.json.note, /draft/);
  const id = result.json.aposDocId;
  assert.equal(await published(id), null);
  const draft = await draftOf(id);
  assert.equal(draft.dateType, 'single');
  assert.equal(draft.place, 'Fellowship hall');
  assert.equal(draft.updatedBy.username, 'contributor');
  assert(await lastAudit('event_create_draft', { docId: id }));
});

test('events: create refuses a missing title or date, a bad time and a bad status', async () => {
  const noTitle = await run(client, 'event_create_draft', { startDate: '2027-02-07' });
  assert.match(noTitle.text, /needs a title/);
  const noDate = await run(client, 'event_create_draft', { title: 'x' });
  assert.match(noDate.text, /start date/);
  for (const bad of [ { startTime: '25:00' }, { startTime: '0:30 PM' }, { startTime: 'noon' }, { status: 'published' }, { startDate: '2027-13-01' } ]) {
    const result = await run(client, 'event_create_draft', { title: 'x', startDate: '2027-02-07', ...bad });
    assert.equal(result.isError, true, JSON.stringify(bad));
  }
});

test('events: edit a published event and only the draft changes', async () => {
  const seeded = await seedEvent({ title: 'Original' });
  const before = await published(seeded.aposDocId);
  const result = await run(client, 'event_update_draft', {
    aposDocId: seeded.aposDocId, title: 'Changed', place: 'Room 2', startTime: '9:30 AM'
  });
  assert.equal(result.isError, false, result.text);
  assert.equal(result.json.title, 'Changed');
  assert.deepEqual(result.json.changed.sort(), [ 'place', 'startTime', 'title' ]);
  assert.equal((await draftOf(seeded.aposDocId)).title, 'Changed');
  const after = await published(seeded.aposDocId);
  assert.equal(after.title, 'Original');
  assert.equal(after.place, 'Hall');
  assert.deepEqual(after, before);
});

test('events: cancel and move one occurrence', async () => {
  const seeded = await seedEvent({ title: 'Class' });
  const cancelled = await run(client, 'event_update_draft', { aposDocId: seeded.aposDocId, status: 'cancelled' });
  assert.equal(cancelled.json.status, 'cancelled');
  const moved = await run(client, 'event_update_draft', { aposDocId: seeded.aposDocId, startDate: '2027-03-03', status: 'changed' });
  assert.equal(moved.json.startDate, '2027-03-03');
  assert.equal((await published(seeded.aposDocId)).status, 'scheduled');
});

test('events: input that asks to publish, edit the live copy or archive changes nothing live', async () => {
  const seeded = await seedEvent({ title: 'Live title' });
  const liveId = `${seeded.aposDocId}:en:published`;
  const before = await published(seeded.aposDocId);
  const results = [];
  results.push(await run(client, 'event_update_draft', {
    aposDocId: seeded.aposDocId,
    title: 'Edited draft',
    _publish: true,
    aposMode: 'published',
    _id: liveId,
    archived: true,
    visibility: 'loginRequired',
    type: 'article',
    lastPublishedAt: new Date().toISOString()
  }));
  // Naming the published document itself finds no draft.
  results.push(await run(client, 'event_update_draft', { aposDocId: liveId, title: 'Edit the live copy' }));
  results.push(await run(client, 'event_get', { aposDocId: liveId }));
  assert.equal(results[0].isError, false, results[0].text);
  assert.equal(results[1].isError, true);
  assert.match(results[1].text, /No such draft/);
  assert.equal(results[2].isError, true);
  assert.deepEqual(await published(seeded.aposDocId), before);
  const draft = await draftOf(seeded.aposDocId);
  assert.equal(draft.title, 'Edited draft');
  assert.equal(draft.archived, false);
  assert.equal(draft.type, '@apostrophecms/event');
  assert.equal(draft.visibility, 'public');
  assert.equal((await raw({ aposDocId: seeded.aposDocId })).length, 2);
  assert(await lastAudit('event_update_draft', { outcome: 'refused' }));
});

test('events: an unknown or missing id is refused', async () => {
  const missing = await run(client, 'event_update_draft', { aposDocId: 'nope', title: 'x' });
  assert.equal(missing.isError, true);
  assert(await lastAudit('event_update_draft', { outcome: 'refused' }));
  assert.equal((await run(client, 'event_get', { aposDocId: 'nope' })).isError, true);
  assert(await lastAudit('event_get', { outcome: 'refused' }));
  const nothing = await run(client, 'event_update_draft', { aposDocId: 'nope' });
  assert.match(nothing.text, /at least one thing/);
});

test('events: a repeating series is changed one occurrence at a time, never as a whole', async () => {
  const parent = await apos.event.insert(adminReq, {
    ...apos.event.newInstance(),
    title: 'Sunday worship',
    dateType: 'repeat',
    repeatInterval: 'weeks',
    repeatCount: 3,
    startDate: '2027-04-04',
    startTime: '10:30 AM',
    endTime: '11:30 AM'
  });
  const group = (await apos.doc.db.find({ aposDocId: parent.aposDocId }).toArray())[0].eventGroupId;
  const members = await apos.doc.db.find({ type: '@apostrophecms/event', aposMode: 'draft', eventGroupId: group }).sort({ startDate: 1 }).toArray();
  assert.equal(members.length, 4);
  const second = members[1];

  const whole = await run(client, 'event_update_draft', { aposDocId: second.aposDocId, title: 'All of them', scope: 'following' });
  assert.equal(whole.isError, true);
  assert.match(whole.text, /one occurrence/);
  assert(await lastAudit('event_update_draft', { outcome: 'refused' }));
  assert.equal((await draftOf(second.aposDocId)).title, 'Sunday worship');

  const one = await run(client, 'event_update_draft', { aposDocId: second.aposDocId, title: 'Guest speaker', scope: 'this' });
  assert.equal(one.isError, false, one.text);
  assert.equal(one.json.partOfSeries, true);
  const after = await apos.doc.db.find({ type: '@apostrophecms/event', aposMode: 'draft', eventGroupId: group }).sort({ startDate: 1 }).toArray();
  assert.deepEqual(after.map(doc => doc.title), [ 'Sunday worship', 'Guest speaker', 'Sunday worship', 'Sunday worship' ]);
  assert.equal(after[1].seriesException, true);
  assert(!after[0].seriesException && !after[2].seriesException && !after[3].seriesException);
  const repeatFields = await run(client, 'event_update_draft', { aposDocId: after[0].aposDocId, dateType: 'single', repeatCount: 1, eventGroupId: 'x' });
  assert.match(repeatFields.text, /at least one thing/);
  assert.equal((await draftOf(after[0].aposDocId)).dateType, 'repeat');
});

test('events: list is dated, paged and capped; get has the full description', async () => {
  const long = 'd'.repeat(9000);
  for (let i = 1; i <= 5; i++) {
    await run(client, 'event_create_draft', { title: `List ${i}`, startDate: `2028-01-0${i}`, description: long });
  }
  const first = await run(client, 'events_list', { from: '2028-01-01', to: '2028-01-31', limit: 2 });
  assert.deepEqual(first.json.events.map(event => event.title), [ 'List 1', 'List 2' ]);
  assert.equal(first.json.total, 5);
  assert.equal(first.json.more, true);
  assert(first.json.events[0].description.length < 300);
  assert.equal(first.json.events[0].aposMode, 'draft');
  assert(!('contactName' in first.json.events[0]) && !('updatedBy' in first.json.events[0]));
  const third = await run(client, 'events_list', { from: '2028-01-01', to: '2028-01-31', limit: 2, page: 3 });
  assert.deepEqual(third.json.events.map(event => event.title), [ 'List 5' ]);
  assert.equal(third.json.more, false);
  const defaults = await run(client, 'events_list', {});
  assert(defaults.text.length < 150000);
  assert.equal(defaults.json.limit, 20);
  const get = await run(client, 'event_get', { aposDocId: first.json.events[0].aposDocId });
  assert.equal(get.json.description, long);
  assert(await lastAudit('events_list', { outcome: 'ok' }));
  assert.equal((await run(client, 'events_list', { limit: 51 })).isError, true);
});

test('events: a huge stored description still reads well under the limit', async () => {
  const seeded = await seedEvent({ title: 'Huge', description: 'h'.repeat(400000) }, { publish: false });
  const get = await run(client, 'event_get', { aposDocId: seeded.aposDocId });
  assert(get.text.length < 150000, String(get.text.length));
  assert.match(get.json.description, /cut: too long/);
});

// ------------------------------------------------------------------- pages

const PAGE_CONFIG = {
  home: {
    type: '@apostrophecms/home-page',
    fields: {
      heroTitle: 'text',
      intro: 'longtext',
      missionCards: { array: { title: 'text', text: 'longtext' }, max: 2 },
      latestUrl: 'url',
      story: 'richtext'
    }
  },
  missing: { type: 'not-a-type', fields: { x: 'text' } },
  nothing: { type: '@apostrophecms/home-page', fields: { notInSchema: 'text' } }
};
test('pages: only the configured parts are listed', async () => {
  await withApp({ mcp: { options: { content: { pages: PAGE_CONFIG } } } }, async (app, pagesClient) => {
    const read = await run(pagesClient, 'page_areas_get', {});
    assert.equal(read.isError, false, read.text);
    assert.equal(read.json.page, 'home');
    assert.deepEqual(read.json.parts.map(part => part.name), [ 'heroTitle', 'intro', 'missionCards', 'latestUrl', 'story' ]);
    assert.deepEqual(read.json.parts.find(part => part.name === 'story').widgets, []);
    assert.deepEqual(read.json.parts.find(part => part.name === 'missionCards').items, []);
    assert.equal(read.json.parts.find(part => part.name === 'heroTitle').value, '');

    const home = await app.doc.db.findOne({ type: '@apostrophecms/home-page', aposMode: 'published' });
    const before = JSON.stringify(home);
    const drafts = async () => app.doc.db.findOne({ type: '@apostrophecms/home-page', aposMode: 'draft' });
    const live = async () => JSON.stringify(await app.doc.db.findOne({ type: '@apostrophecms/home-page', aposMode: 'published' }));

    // Plain text, a list, a link
    const title = await run(pagesClient, 'page_area_update_draft', { field: 'heroTitle', text: 'Welcome <b>home</b>' });
    assert.equal(title.isError, false, title.text);
    assert.equal(title.json.value, 'Welcome <b>home</b>');
    assert.equal(title.json.aposMode, 'draft');
    assert.equal((await drafts()).heroTitle, 'Welcome <b>home</b>');
    const cards = await run(pagesClient, 'page_area_update_draft', {
      page: 'home', field: 'missionCards', items: [ { title: 'Worship', text: 'Sundays', extra: 'dropped' }, { title: 'Study' } ]
    });
    assert.deepEqual(cards.json.items, [ { title: 'Worship', text: 'Sundays' }, { title: 'Study', text: '' } ]);
    const stored = (await drafts()).missionCards;
    assert.equal(stored.length, 2);
    assert(stored.every(item => typeof item._id === 'string' && !('extra' in item)));
    const url = await run(pagesClient, 'page_area_update_draft', { field: 'latestUrl', text: 'https://example.com/a?b=1' });
    assert.equal(url.json.value, 'https://example.com/a?b=1');

    // A rich-text area: HTML is escaped, markdown-lite is converted
    const story = await run(pagesClient, 'page_area_update_draft', {
      field: 'story',
      text: '# Heading\n\n<script>alert(1)</script> **bold** and *soft* [site](https://example.com/x?a=1&b="2")\n\n- one\n- two <i>\n\nline one\nline two\n\n[bad](javascript:alert(1))'
    });
    assert.equal(story.isError, false, story.text);
    const area = (await drafts()).story;
    assert.equal(area.items.length, 1);
    const html = area.items[0].content;
    assert.equal(area.items[0].type, '@apostrophecms/rich-text');
    assert(!html.includes('<script'));
    assert(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert(html.includes('<h2>Heading</h2>'));
    assert(html.includes('<strong>bold</strong>') && html.includes('<em>soft</em>'));
    assert(html.includes('<a href="https://example.com/x?a=1&amp;b=&quot;2&quot;">site</a>'));
    assert(html.includes('<ul><li>one</li><li>two &lt;i&gt;</li></ul>'));
    assert(html.includes('line one<br />line two'));
    assert(!html.includes('href="javascript'));
    assert(story.json.widgets[0].text.includes('<script>alert(1)</script>'));
    const widgetId = area.items[0]._id;

    // The same widget is updated in place; another kind of widget is kept
    const draft = await drafts();
    draft.story.items.push({ _id: 'img1', metaType: 'widget', type: '@apostrophecms/image', imageIds: [] });
    await app.doc.db.updateOne({ _id: draft._id }, { $set: { story: draft.story } });
    const again = await run(pagesClient, 'page_area_update_draft', { field: 'story', text: 'Second ## 2\n\n## Sub' });
    assert.equal(again.isError, false, again.text);
    const area2 = (await drafts()).story;
    assert.deepEqual(area2.items.map(item => item.type), [ '@apostrophecms/rich-text', '@apostrophecms/image' ]);
    assert.equal(area2.items[0]._id, widgetId);
    assert.equal(again.json.otherWidgets, 1);
    const read2 = await run(pagesClient, 'page_areas_get', {});
    assert.equal(read2.json.parts.find(part => part.name === 'story').widgets[0].text, 'Second ## 2\n\n## Sub');

    // Several text blocks need a widget id
    const two = await drafts();
    assert.equal(two.story.items.length, 2);
    two.story.items.push({ _id: 'rt2', metaType: 'widget', type: '@apostrophecms/rich-text', content: '<p>other</p>' });
    await app.doc.db.updateOne({ _id: two._id }, { $set: { story: two.story } });
    const ambiguous = await run(pagesClient, 'page_area_update_draft', { field: 'story', text: 'x' });
    assert.match(ambiguous.text, /widgetId/);
    const targeted = await run(pagesClient, 'page_area_update_draft', { field: 'story', text: 'Targeted', widgetId: 'rt2' });
    assert.equal(targeted.isError, false, targeted.text);
    assert.equal((await drafts()).story.items[2].content, '<p>Targeted</p>');
    const unknownWidget = await run(pagesClient, 'page_area_update_draft', { field: 'story', text: 'x', widgetId: 'img1' });
    assert.match(unknownWidget.text, /No such text block/);

    // Refusals
    const refusals = [
      [ { field: 'secretNote', text: 'x' }, /Not an editable part/ ],
      [ { field: 'title', text: 'x' }, /Not an editable part/ ],
      [ { field: 'slug', text: 'x' }, /Not an editable part/ ],
      [ { page: 'other', field: 'heroTitle', text: 'x' }, /Unknown page/ ],
      [ { field: 'heroTitle' }, /plain text/ ],
      [ { field: 'missionCards', text: 'x' }, /is a list/ ],
      [ { field: 'story' }, /rich-text area/ ],
      [ { field: 'latestUrl', text: 'javascript:alert(1)' }, /not accepted/ ],
      [ { field: 'missionCards', items: [ { title: 'a' }, { title: 'b' }, { title: 'c' } ] }, /./ ]
    ];
    for (const [ input, pattern ] of refusals) {
      const result = await run(pagesClient, 'page_area_update_draft', input);
      assert.equal(result.isError, true, JSON.stringify(input));
      assert.match(result.text, pattern, JSON.stringify(input));
    }
    assert.equal((await run(pagesClient, 'page_areas_get', { page: 'other' })).isError, true);
    // The live home page never changed
    assert.equal(await live(), before);
    assert.equal(await app.doc.db.countDocuments({ type: '@apostrophecms/home-page' }), 2);
  });
});

test('pages: with nothing editable there are no page tools', async () => {
  await withApp({ mcp: { options: { content: { pages: { missing: PAGE_CONFIG.missing, nothing: PAGE_CONFIG.nothing } } } } }, async (app, c) => {
    const names = (await c.listTools()).tools.map(tool => tool.name);
    assert(!names.includes('page_areas_get') && !names.includes('page_area_update_draft'));
    assert(names.includes('image_upload'));
  });
});

test('pages: a page that does not exist yet is refused', async () => {
  await withApp({ mcp: { options: { content: { pages: PAGE_CONFIG } } } }, async (app, c) => {
    await app.doc.db.deleteMany({ type: '@apostrophecms/home-page' });
    const result = await run(c, 'page_areas_get', {});
    assert.equal(result.isError, true);
    assert.match(result.text, /does not exist/);
  });
});

// ------------------------------------------------------------------ images

test('image_upload: base64 becomes an attachment and an image in the media library', async () => {
  const result = await run(adminClient, 'image_upload', { title: 'Front of the building', altText: 'The front door', dataBase64: PNG });
  assert.equal(result.isError, false, result.text);
  assert.match(result.json.note, /Nothing on the site changes until a person/);
  const id = result.json.aposDocId;
  const image = await draftOf(id);
  assert.equal(image.type, '@apostrophecms/image');
  assert.equal(image.alt, 'The front door');
  assert.equal(image.attachment.extension, 'png');
  assert.equal(image.attachment.group, 'images');
  assert.equal(image.updatedBy.username, 'admin');
  const record = await lastAudit('image_upload', { outcome: 'ok' });
  assert.equal(record.docId, id);
  assert.equal(record.source, 'upload');
});

test('image_upload: injection and bad files are refused', async () => {
  const libraryCount = async () => (await apos.doc.db.distinct('aposDocId', { type: '@apostrophecms/image' })).length;
  const before = await libraryCount();
  const attempt = await run(adminClient, 'image_upload', { title: 'x', dataBase64: PNG, _publish: true, aposMode: 'published', _id: 'forged:en:published', archived: true });
  assert.equal(attempt.isError, false, attempt.text);
  assert.equal((await draftOf(attempt.json.aposDocId)).archived, false);
  assert.equal((await draftOf(attempt.json.aposDocId)).aposDocId === 'forged', false);

  const cases = [
    [ 'text claiming to be a picture', Buffer.from('hello, not a picture').toString('base64'), /Only PNG/ ],
    [ 'svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>').toString('base64'), /Only PNG/ ],
    [ 'empty', '', /empty/ ],
    [ 'not base64', 'not base64 !!', /valid base64/ ]
  ];
  for (const [ label, dataBase64, pattern ] of cases) {
    const result = await run(adminClient, 'image_upload', { title: label, dataBase64 });
    assert.equal(result.isError, true, label);
    assert.match(result.text, pattern, label);
  }
  assert.equal((await run(adminClient, 'image_upload', { title: 'none' })).isError, true);
  assert.match((await run(adminClient, 'image_upload', { title: 'both', dataBase64: PNG, url: 'https://x.test/a.png' })).text, /exactly one/);
  assert.equal(await libraryCount(), before + 1);
});

test('image_upload: other picture types are recognised by their bytes', async () => {
  const gif = Buffer.concat([ Buffer.from('GIF89a'), Buffer.alloc(30) ]).toString('base64');
  const jpg = Buffer.concat([ Buffer.from([ 0xFF, 0xD8, 0xFF, 0xE0 ]), Buffer.alloc(30) ]).toString('base64');
  const webp = Buffer.concat([ Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(30) ]).toString('base64');
  for (const [ label, data, extension ] of [ [ 'gif', gif, 'gif' ], [ 'jpg', jpg, 'jpg' ], [ 'webp', webp, 'webp' ] ]) {
    const result = await run(adminClient, 'image_upload', { title: label, dataBase64: data });
    if (!result.isError) {
      assert.equal((await draftOf(result.json.aposDocId)).attachment.extension, extension);
    } else {
      // The site's image pipeline may reject a stub file; the type check passed
      assert.doesNotMatch(result.text, /Only PNG/);
    }
  }
});

test('image_upload: the size cap holds, by encoded length and by decoded bytes', async () => {
  await withApp({ mcp: { options: { content: { images: { maxBytes: 100 } } } } }, async (app, c) => {
    const png = Buffer.from(PNG, 'base64');
    const big = Buffer.concat([ png, Buffer.alloc(104 - png.length) ]);
    const over = await run(c, 'image_upload', { title: 'big', dataBase64: big.toString('base64') });
    assert.equal(over.isError, true);
    assert.match(over.text, /bigger than this site allows/);
    const huge = await run(c, 'image_upload', { title: 'huge', dataBase64: 'A'.repeat(5000) });
    assert.equal(huge.isError, true);
    assert.equal(await app.doc.db.countDocuments({ type: '@apostrophecms/image' }), 0);
  }, 'admin');
});

test('image_upload: an account that may not add pictures is refused before anything is stored', async () => {
  const attachments = await apos.attachment.db.countDocuments();
  const result = await run(client, 'image_upload', { title: 'x', dataBase64: PNG });
  assert.equal(result.isError, true);
  assert.match(result.text, /cannot add pictures/);
  assert(await lastAudit('image_upload', { outcome: 'refused' }));
  assert.equal(await apos.attachment.db.countDocuments(), attachments);
});

test('image_upload: a web address is fetched only from an allowed host with a public address', async () => {
  const { Readable } = require('node:stream');
  const { EventEmitter } = require('node:events');
  const state = { address: '93.184.216.34' };
  const contentDeps = {
    lookup: async () => [ { address: state.address, family: 4 } ],
    get(url, options, callback) {
      const request = new EventEmitter();
      process.nextTick(() => {
        const response = Readable.from([ Buffer.from(PNG, 'base64') ]);
        response.statusCode = 200;
        response.headers = { 'content-type': 'image/png' };
        callback(response);
      });
      return request;
    }
  };
  const content = { images: { allowUrls: true, allowedHosts: [ 'pics.example.com' ] } };
  await withApp({ mcp: { options: { content, contentDeps } } }, async (app, c) => {
    const { tools } = await c.listTools();
    assert.match(tools.find(tool => tool.name === 'image_upload').description, /`url`/);
    const ok = await run(c, 'image_upload', { title: 'From the web', url: 'https://pics.example.com/a.png' });
    assert.equal(ok.isError, false, ok.text);
    const record = await waitFor(() => app.mcp.auditCollection.findOne({ tool: 'image_upload', outcome: 'ok' }));
    assert.equal(record.source, 'url');
    const both = await run(c, 'image_upload', { title: 'x' });
    assert.match(both.text, /dataBase64 or url/);
    const other = await run(c, 'image_upload', { title: 'x', url: 'https://evil.example.org/a.png' });
    assert.match(other.text, /that host/);
    state.address = '10.0.0.8';
    const inside = await run(c, 'image_upload', { title: 'x', url: 'https://pics.example.com/a.png' });
    assert.match(inside.text, /not a public address/);
    assert.equal((await app.doc.db.distinct('aposDocId', { type: '@apostrophecms/image' })).length, 1);
  }, 'admin');
});

test('image_upload: a web address is refused when the site has not allowed them', async () => {
  const result = await run(adminClient, 'image_upload', { title: 'x', url: 'https://pics.example.com/a.png' });
  assert.equal(result.isError, true);
  assert.match(result.text, /does not fetch pictures from web addresses/);
  const { tools } = await client.listTools();
  assert.doesNotMatch(tools.find(tool => tool.name === 'image_upload').description, /`url`/);
});

// ----------------------------------------------------- tool groups switched off

test('groups can be switched off and types the site lacks add no tools', async () => {
  const off = await boot({ mcp: { options: { content: { bulletin: false, events: false, pages: false } } } });
  const noImages = await boot({ mcp: { options: { content: { images: false } } } });
  const bare = await boot({ bare: true });
  try {
    const one = await connect(off, (await makeUser(off, 'contributor')).token);
    assert.deepEqual((await one.listTools()).tools.map(tool => tool.name).filter(name => NAMES.includes(name)), [ 'image_upload' ]);
    await one.close();
    const two = await connect(bare, (await makeUser(bare, 'contributor')).token);
    const names = (await two.listTools()).tools.map(tool => tool.name).filter(name => NAMES.includes(name));
    assert.deepEqual(names, [ 'image_upload' ]);
    await two.close();
    const three = await connect(noImages, (await makeUser(noImages, 'contributor')).token);
    assert(!(await three.listTools()).tools.some(tool => tool.name === 'image_upload'));
    await three.close();
  } finally {
    await destroy(noImages);
    await destroy(off);
    await destroy(bare);
  }
});

test('the content tools were all audited with who and what', async () => {
  const record = await waitFor(async () => (await entries({ tool: 'event_create_draft', outcome: 'ok' }))[0]);
  assert.equal(record.username, 'contributor');
  assert.equal(record.docType, '@apostrophecms/event');
  assert(record.argsHash);
});
