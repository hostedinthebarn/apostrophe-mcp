const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The package works through Apostrophe's own APIs, with the capped req, so
// permissions, draft mode and hooks always run. Only the audit log (and later
// the OAuth store) may touch the database.
const ROOT = path.join(__dirname, '..');
const ALLOWED = [ 'lib/audit.js' ];
const FORBIDDEN = [ /\bapos\.db\b/, /\.db\.collection\b/, /\.collection\(/, /aposDocs/, /aposAttachments/, /doc\.db\b/, /attachment\.db\b/ ];

function sources(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? sources(full) : [ full ];
  }).filter(file => file.endsWith('.js'));
}

test('no file but the audit log reaches the database directly', () => {
  const files = [ path.join(ROOT, 'index.js'), ...sources(path.join(ROOT, 'lib')) ];
  assert(files.length > 8);
  for (const file of files) {
    const relative = path.relative(ROOT, file);
    if (ALLOWED.includes(relative)) {
      continue;
    }
    const code = fs.readFileSync(file, 'utf8');
    for (const pattern of FORBIDDEN) {
      assert.doesNotMatch(code, pattern, `${relative} must not use ${pattern}`);
    }
  }
});
