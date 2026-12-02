const crypto = require('node:crypto');

// Tokens and codes are random, shown once, and stored only as a keyed hash.
function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function keyedHash(key, value) {
  return crypto.createHmac('sha256', key).update(String(value)).digest('hex');
}

// PKCE S256: base64url(sha256(verifier)) must equal the challenge.
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9\-_]{43}$/;

function challengeFor(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

function verifierMatches(verifier, challenge) {
  if (typeof verifier !== 'string' || !VERIFIER.test(verifier)) {
    return false;
  }
  const a = Buffer.from(challengeFor(verifier));
  const b = Buffer.from(String(challenge));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { randomToken, keyedHash, challengeFor, verifierMatches, CHALLENGE };
