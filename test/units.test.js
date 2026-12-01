const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const text = require('../lib/text');
const fields = require('../lib/fields');
const { resolve, DEFAULTS } = require('../lib/config');
const { asRefusal, guarded } = require('../lib/safe');
const { Refusal } = require('../lib/refusal');
const { fetchImage, isPublicAddress } = require('../lib/fetch-image');

test('rich text: escapes everything, converts a little markdown', () => {
  assert.equal(text.toRichText('a & b <i>x</i>'), '<p>a &amp; b &lt;i&gt;x&lt;/i&gt;</p>');
  assert.equal(text.toRichText('# One\n\n## Two\n\n- a\n- b'), '<h2>One</h2><h3>Two</h3><ul><li>a</li><li>b</li></ul>');
  assert.equal(text.toRichText('a\nb'), '<p>a<br />b</p>');
  assert.equal(text.toRichText('[m](mailto:a@b.test) [x](ftp://nope) "q" \'s\''), '<p><a href="mailto:a@b.test">m</a> [x](ftp://nope) &quot;q&quot; &#39;s&#39;</p>');
  assert.equal(text.toRichText('\n\n'), '');
  assert.equal(text.toRichText('- a\nnot a list'), '<p>- a<br />not a list</p>');
});

test('rich text: reads back as plain text', () => {
  const html = '<h2>T</h2><p>a &amp; b &lt;x&gt; &quot;q&quot; &#39;s&#39;&nbsp;z<br />c <a href="https://e.test">link</a></p><ul><li>one</li><li>two</li></ul>';
  assert.equal(text.fromRichText(html), '# T\n\na & b <x> "q" \'s\' z\nc [link](https://e.test)\n\n- one\n- two');
  assert.equal(text.fromRichText(undefined), '');
  assert.equal(text.fromRichText('<p>a<scr<b>ipt>x</p>'), 'aipt>x');
  assert.equal(text.fromRichText('<p>a</p><scr'), 'a');
  // One pass only: an escaped entity is not decoded twice.
  assert.equal(text.fromRichText('<p>&amp;lt;b&amp;gt;</p>'), '&lt;b&gt;');
});

test('clean text, clipping, dates', () => {
  assert.equal(text.cleanText(' a\u0000\r\nb\u0007 '), 'a\nb');
  assert.equal(text.clip('abcdef', 3), 'abc...');
  assert.equal(text.clip(undefined, 3), '');
  assert.equal(text.today('America/Chicago', new Date('2026-12-06T03:00:00Z')), '2026-12-05');
  assert.equal(text.today('Asia/Tokyo', new Date('2026-12-05T20:00:00Z')), '2026-12-06');
  assert.match(text.today(null), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(text.upcomingSunday('America/Chicago', new Date('2026-12-02T18:00:00Z')), '2026-12-06');
  assert.equal(text.upcomingSunday('America/Chicago', new Date('2026-12-06T18:00:00Z')), '2026-12-06');
  assert.equal(text.upcomingSunday(null, new Date('2026-12-07T12:00:00Z')), '2026-12-13');
});

test('results are cut harder until they fit', () => {
  const small = { a: 'x', list: [ 1, null, true ] };
  assert.deepEqual(text.fitResult(small), small);
  const long = { a: 'y'.repeat(30000) };
  assert.equal(text.fitResult(long, 15000).a.length < 10100, true);
  assert.equal(text.fitResult(long, 3000).a.length < 2100, true);
  const many = { items: Array.from({ length: 400 }, () => 'z'.repeat(600)) };
  assert.equal(JSON.stringify(text.fitResult(many, 100000)).length <= 100000, true);
  assert.equal(JSON.stringify(text.fitResult(many, 10)).includes('z'.repeat(101)), false);
});

test('field words become validators', () => {
  const options = { maxTextLength: 50 };
  const check = (word, value) => fields.build(word, options).safeParse(value).success;
  assert.equal(check('text', 'ok'), true);
  assert.equal(check('text', 'x'.repeat(201)), false);
  assert.equal(check('longtext', 'x'.repeat(51)), false);
  assert.equal(check('richtext', 'x'), true);
  assert.equal(check('date', '2026-02-29'), false);
  assert.equal(check('date', '2028-02-29'), true);
  assert.equal(check('date', '2026-2-9'), false);
  for (const [ time, ok ] of [ [ '09:30', true ], [ '9:30 AM', true ], [ '23:59:00', true ], [ '12:00 pm', true ], [ '0:30 PM', false ], [ '13:00 PM', false ], [ '24:00', false ], [ '10:60', false ], [ 'noon', false ] ]) {
    assert.equal(check('time', time), ok, time);
  }
  assert.equal(check('boolean', 'true'), false);
  assert.equal(check('url', 'https://e.test/a'), true);
  assert.equal(check('url', ''), true);
  assert.equal(check('url', 'javascript:alert(1)'), false);
  assert.equal(check([ 'a', 'b' ], 'c'), false);
  assert.equal(check({ array: { t: 'text' } }, [ { t: 'x' } ]), true);
  assert.equal(check({ array: { t: 'text' }, max: 1 }, [ {}, {} ]), false);
  assert.equal(check({ array: { t: 'text' } }, Array.from({ length: 21 }, () => ({}))), false);
  assert.throws(() => fields.build('mystery', options), /Unknown field type/);
  assert.deepEqual(Object.keys(fields.shape({ a: 'text', b: 'date' }, options)), [ 'a', 'b' ]);
  assert.equal(fields.kindOf([ 'a' ]), 'select');
});

test('config: defaults, replacing fields, switching groups off', () => {
  const plain = resolve();
  assert.deepEqual(plain.bulletin.fields, DEFAULTS.bulletin.fields);
  assert.equal(plain.pages.home.type, '@apostrophecms/home-page');
  const custom = resolve({
    bulletin: { fields: { notes: 'longtext' } }, events: false, pages: { front: { type: 'x', fields: { a: 'text' } } }, images: false
  });
  assert.deepEqual(custom.bulletin.fields, { notes: 'longtext' });
  assert.equal(custom.bulletin.type, 'bulletin');
  assert.equal(custom.events, false);
  assert.equal(custom.images, false);
  assert.deepEqual(Object.keys(custom.pages), [ 'front' ]);
  assert.equal(resolve({ pages: false }).pages, false);
  // The defaults are never changed by a site's settings.
  assert.equal(Object.keys(DEFAULTS.pages).join(), 'home');
});

test('site rules become refusals, other errors stay errors', async () => {
  const invalid = Object.assign(new Error('x'), { name: 'invalid', data: { message: 'A bulletin is for a Sunday.' } });
  assert(asRefusal(invalid) instanceof Refusal);
  assert.equal(asRefusal(invalid).message, 'A bulletin is for a Sunday.');
  assert.equal(asRefusal(Object.assign(new Error('gone'), { name: 'notfound' })).message, 'gone');
  assert.match(asRefusal(Object.assign(new Error(''), { name: 'invalid' })).message, /did not accept/);
  const other = new Error('boom');
  assert.equal(asRefusal(other), other);
  assert.equal(asRefusal(undefined), undefined);
  assert.equal(await guarded(async value => value)(5), 5);
  await assert.rejects(guarded(async () => { throw invalid; })(), Refusal);
});

test('addresses: private, loopback, link-local and mapped ones are never public', () => {
  for (const address of [ '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '224.0.0.1', '::1', '::', 'fe80::1', 'fc00::1', 'fd12::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '2001:db8::1', 'not an address' ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of [ '8.8.8.8', '93.184.216.34', '172.32.0.1', '2606:4700:4700::1111' ]) {
    assert.equal(isPublicAddress(address), true, address);
  }
});

// A stand-in for https.get.
function fakeGet({ status = 200, headers = { 'content-type': 'image/png' }, body = Buffer.from('abc'), fail, onStream } = {}) {
  const seen = {};
  const get = (url, options, callback) => {
    Object.assign(seen, { url, options });
    const request = new EventEmitter();
    request.destroy = error => process.nextTick(() => request.emit('error', error));
    process.nextTick(() => {
      if (fail === 'timeout') {
        request.emit('timeout');
      } else if (fail === 'error') {
        request.emit('error', new Error('reset'));
      } else {
        const response = Readable.from(onStream ? onStream() : [ body ]);
        response.statusCode = status;
        response.headers = headers;
        callback(response);
      }
    });
    return request;
  };
  return { get, seen };
}
const settings = { allowedHosts: [ 'Pics.Example.com' ], maxBytes: 10, timeoutMs: 500 };
const publicLookup = async () => [ { address: '93.184.216.34', family: 4 } ];

test('fetching: a good picture is fetched from the pinned address', async () => {
  const { get, seen } = fakeGet();
  const body = await fetchImage('https://pics.example.com/a.png', settings, { lookup: publicLookup, get });
  assert.equal(body.toString(), 'abc');
  assert.equal(seen.options.timeout, 500);
  const pinned = await new Promise(resolve => seen.options.lookup('whatever', {}, (error, address, family) => resolve({ error, address, family })));
  assert.deepEqual(pinned, { error: null, address: '93.184.216.34', family: 4 });
});

test('fetching: everything unsafe is refused before or while connecting', async () => {
  const ok = { lookup: publicLookup, get: fakeGet().get };
  const refused = async (address, deps, pattern, config = settings) => {
    await assert.rejects(fetchImage(address, config, deps), error => {
      assert(error instanceof Refusal, `${address}: ${error}`);
      assert.match(error.message, pattern, address);
      return true;
    });
  };
  await refused('not a url', ok, /not a web address/);
  await refused('http://pics.example.com/a.png', ok, /https/);
  await refused('https://user:pw@pics.example.com/a.png', ok, /https/);
  await refused('https://pics.example.com:8443/a.png', ok, /https/);
  await refused('https://evil.example.org/a.png', ok, /that host/);
  await refused('https://pics.example.com/a.png', { ...ok, lookup: async () => { throw new Error('nx'); } }, /could not be found/);
  await refused('https://pics.example.com/a.png', { ...ok, lookup: async () => [] }, /not a public address/);
  await refused('https://pics.example.com/a.png', { ...ok, lookup: async () => [ { address: '10.0.0.5', family: 4 } ] }, /not a public address/);
  await refused('https://pics.example.com/a.png', { ...ok, lookup: async () => [ { address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 } ] }, /not a public address/);
  await refused('https://pics.example.com/a.png', { ...ok, lookup: async () => [ { address: '::ffff:169.254.169.254', family: 6 } ] }, /not a public address/);
  await refused('https://pics.example.com/a.png', { ...ok, lookup: async () => [ { address: '93.184.216.34', family: 4 } ], get: fakeGet({ status: 302 }).get }, /could not be fetched/);
  await refused('https://pics.example.com/a.png', { ...ok, get: fakeGet({ headers: { 'content-type': 'text/html' } }).get }, /not a picture/);
  await refused('https://pics.example.com/a.png', { ...ok, get: fakeGet({ headers: {} }).get }, /not a picture/);
  await refused('https://pics.example.com/a.png', { ...ok, get: fakeGet({ headers: { 'content-type': 'image/png', 'content-length': '999' } }).get }, /bigger/);
  await refused('https://pics.example.com/a.png', { ...ok, get: fakeGet({ body: Buffer.alloc(50) }).get }, /bigger/);
  await refused('https://pics.example.com/a.png', { ...ok, get: fakeGet({ fail: 'timeout' }).get }, /could not be fetched/);
  await refused('https://pics.example.com/a.png', { ...ok, get: fakeGet({ fail: 'error' }).get }, /could not be fetched/);
  await refused('https://pics.example.com/a.png', {
    ...ok,
    get: fakeGet({ onStream: () => (async function* () { yield Buffer.from('ab'); throw new Error('cut'); })() }).get
  }, /could not be fetched/);
  await refused('https://pics.example.com/a.png', ok, /that host/, { ...settings, allowedHosts: [] });
});

test('fetching: with the real lookup, a host that is loopback is refused', async () => {
  await assert.rejects(fetchImage('https://localhost/a.png', { ...settings, allowedHosts: [ 'localhost' ] }), /not a public address/);
});
