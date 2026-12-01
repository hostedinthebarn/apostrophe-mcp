// Text going in and out of the tools. Nothing the model writes is ever put in a
// document as HTML: rich text is built here from plain text, escaped first.
const RESULT_LIMIT = 120000;
const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', '#39': '\'', nbsp: ' '
};
const CLIP_STEPS = [ 10000, 2000, 500, 100 ];

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// No control characters except new lines and tabs; Windows line ends become
// new lines; outer blank space goes.
function cleanText(text) {
  return String(text)
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
}

function inline(raw) {
  return escapeHtml(raw)
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, '<a href="$2">$1</a>');
}

// Plain text with a little markdown to the HTML a rich-text widget stores:
// paragraphs split by a blank line, "- " lists, "# " and "## " headings,
// **bold**, *italic* and [text](https://link) links. Anything else, including
// HTML, is shown as the text it is.
function toRichText(text) {
  const blocks = cleanText(text).split(/\n{2,}/).filter(Boolean);
  return blocks.map(block => {
    const lines = block.split('\n');
    if (lines.every(line => line.startsWith('- '))) {
      return `<ul>${lines.map(line => `<li>${inline(line.slice(2))}</li>`).join('')}</ul>`;
    }
    if (lines.length === 1 && /^#{1,2} /.test(block)) {
      const level = block.startsWith('## ') ? 3 : 2;
      return `<h${level}>${inline(block.replace(/^#{1,2} /, ''))}</h${level}>`;
    }
    return `<p>${lines.map(inline).join('<br />')}</p>`;
  }).join('');
}

// Drops every tag, and the start of one that never closes. A scan, not a
// pattern, so no input can leave a half tag behind.
function withoutTags(html) {
  let out = '';
  let position = 0;
  for (;;) {
    const open = html.indexOf('<', position);
    if (open === -1) {
      return out + html.slice(position);
    }
    out += html.slice(position, open);
    const close = html.indexOf('>', open);
    if (close === -1) {
      return out;
    }
    position = close + 1;
  }
}

// The reverse, for showing Claude what a rich-text widget says.
function fromRichText(html) {
  const marked = String(html || '')
    .replace(/<a [^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gi, '[$2]($1)')
    .replace(/<h2[^>]*>/gi, '# ')
    .replace(/<h3[^>]*>/gi, '## ')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<\/(p|h[1-6]|ul|ol|blockquote)>/gi, '\n\n')
    .replace(/<\/li>|<br\s*\/?>/gi, '\n');
  return withoutTags(marked)
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_match, name) => ENTITIES[name])
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function clipStrings(value, cap) {
  if (typeof value === 'string') {
    return value.length > cap ? `${value.slice(0, cap)} [cut: too long to show]` : value;
  }
  if (Array.isArray(value)) {
    return value.map(item => clipStrings(item, cap));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([ key, item ]) => [ key, clipStrings(item, cap) ]));
  }
  return value;
}

// A read result well under the 150,000-character limit: long strings are cut,
// harder each time, until it fits.
function fitResult(value, limit = RESULT_LIMIT) {
  let clipped;
  for (const cap of CLIP_STEPS) {
    clipped = clipStrings(value, cap);
    if (JSON.stringify(clipped).length <= limit) {
      break;
    }
  }
  return clipped;
}

function clip(text, length) {
  const value = String(text ?? '');
  return value.length > length ? `${value.slice(0, length)}...` : value;
}

// Today as YYYY-MM-DD in the site's time zone (or the server's, when none).
function today(timeZone, now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timeZone || undefined, year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(now);
}

// The Sunday on or after today.
function upcomingSunday(timeZone, now = new Date()) {
  const date = new Date(`${today(timeZone, now)}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + (7 - date.getUTCDay()) % 7);
  return date.toISOString().slice(0, 10);
}

module.exports = {
  escapeHtml, cleanText, toRichText, fromRichText, fitResult, clip, today, upcomingSunday, RESULT_LIMIT
};
