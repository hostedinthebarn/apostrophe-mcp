// A very small browser: keeps cookies, never follows redirects, so a test can
// look at each hop of the sign-in and consent flow.
const crypto = require('node:crypto');

class Browser {
  constructor(base) {
    this.base = base;
    this.cookies = new Map();
  }

  remember(res) {
    for (const line of res.headers.getSetCookie()) {
      const [ pair ] = line.split(';');
      const index = pair.indexOf('=');
      const name = pair.slice(0, index);
      const value = pair.slice(index + 1);
      if (value === '' || /expires=Thu, 01 Jan 1970/i.test(line)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  header(extra = {}) {
    return {
      ...extra,
      cookie: [ ...this.cookies ].map(([ name, value ]) => `${name}=${value}`).join('; ')
    };
  }

  async request(method, path, { form, headers = {} } = {}) {
    const res = await fetch(new URL(path, this.base), {
      method,
      redirect: 'manual',
      headers: this.header({
        accept: 'text/html',
        ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...headers
      }),
      body: form ? new URLSearchParams(form).toString() : undefined
    });
    this.remember(res);
    return { status: res.status, location: res.headers.get('location'), text: await res.text(), headers: res.headers };
  }

  get(path, options) {
    return this.request('GET', path, options);
  }

  post(path, form, options) {
    return this.request('POST', path, { ...options, form });
  }

  // Sign in with Apostrophe's own login, as a person would, to get a session.
  async signIn(username, password = username) {
    const res = await fetch(new URL('/api/v1/@apostrophecms/login/login', this.base), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password, session: true })
    });
    this.remember(res);
    if (res.status !== 200) {
      throw new Error(`sign-in failed: ${res.status}`);
    }
    // Wait until the session can be read back, as a person's next click would.
    for (let tries = 0; tries < 40; tries++) {
      const who = await fetch(new URL('/api/v1/@apostrophecms/login/whoami', this.base), { headers: this.header() });
      if (who.status === 200) {
        return this;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('the session never became visible after sign-in');
  }
}

const pkce = () => {
  const verifier = crypto.randomBytes(48).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};

module.exports = { Browser, pkce };
