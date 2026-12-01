// The two pages the OAuth flow shows a person: the consent screen and an
// error. Plain HTML with every value escaped; no site template is needed.
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' };

function escape(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ESCAPES[ch]);
}

function shell(title, body) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#1b1b1b}
h1{font-size:1.4rem}ul{padding-left:1.2rem}
button{font:inherit;padding:.6rem 1.2rem;margin-right:.5rem;border-radius:.4rem;border:1px solid #444;cursor:pointer}
button.allow{background:#1b1b1b;color:#fff}
.who{color:#555}
</style></head><body>${body}</body></html>`;
}

function consentPage({ siteName, clientName, redirectHost, user, requestId, nonce, action }) {
  return shell(`Allow ${clientName}?`, `
<h1>Allow ${escape(clientName)} to work on ${escape(siteName)}?</h1>
<p class="who">Signed in as ${escape(user.title || user.username)}.</p>
<p><strong>${escape(clientName)}</strong> (returns to ${escape(redirectHost)}) will act as you, with these limits:</p>
<ul>
<li>It can read what you can read and <strong>save changes as drafts</strong>, in your name.</li>
<li>It <strong>cannot publish, unpublish or delete</strong> anything. The site refuses those.</li>
<li>You can see what it did in the site's activity log, and an administrator can cut this connection at any time.</li>
</ul>
<form method="post" action="${escape(action)}">
<input type="hidden" name="request" value="${escape(requestId)}">
<input type="hidden" name="nonce" value="${escape(nonce)}">
<button class="allow" type="submit" name="decision" value="allow">Allow</button>
<button type="submit" name="decision" value="deny">Cancel</button>
</form>`);
}

function errorPage(message) {
  return shell('Cannot continue', `<h1>Cannot continue</h1><p>${escape(message)}</p>`);
}

module.exports = { escape, consentPage, errorPage };
