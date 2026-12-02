const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The rule (Gary, 2026-12-01): the MCP works through Apostrophe's server-side
// APIs, never straight against MongoDB, so permissions, draft mode and hooks
// always run. The only files allowed to touch the database are lib/audit.js (the
// MCP's own audit collection) and lib/oauth/provider.js (its own OAuth store,
// `mcpOauth*`).
const ROOT = path.join(__dirname, '..');
const ALLOWED = [ path.join('lib', 'audit.js'), path.join('lib', 'oauth', 'provider.js') ];
const FORBIDDEN = [
  [ /\bapos\.db\b/, 'apos.db' ],
  [ /\bdoc\.db\b/, 'apos.doc.db' ],
  [ /\.collection\(/, '.collection(' ],
  // Apostrophe's own collections, named in a string.
  [ /['"`]apos(Docs|Cache|Locks|Notifications|UsersSafe|Attachments|Migrations|Blessings|Archived\w*|Sessions|Passwords)['"`]/, 'an apos* collection name' ]
];

function sources(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? sources(full) : (full.endsWith('.js') ? [ full ] : []);
  });
}

test('no file but lib/audit.js and the OAuth store reaches for the database directly', () => {
  const files = [ path.join(ROOT, 'index.js'), ...sources(path.join(ROOT, 'lib')) ]
    .filter(file => !ALLOWED.includes(path.relative(ROOT, file)));
  assert(files.length > 3);
  for (const file of files) {
    const code = fs.readFileSync(file, 'utf8');
    for (const [ pattern, name ] of FORBIDDEN) {
      assert(!pattern.test(code), `${path.relative(ROOT, file)} uses ${name}`);
    }
  }
});

test('the guard does catch each forbidden form', () => {
  for (const sample of [ 'apos.db.x', 'self.apos.doc.db.find()', 'db.collection(\'a\')', '\'aposDocs\'' ]) {
    assert(FORBIDDEN.some(([ pattern ]) => pattern.test(sample)), sample);
  }
  assert(!FORBIDDEN.some(([ pattern ]) => pattern.test('aposMode aposDocId')));
});
