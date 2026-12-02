// The HTTP side of the OAuth server: discovery documents, dynamic client
// registration, the authorize and consent pages, and the token endpoint.
const { matches } = require('./redirects');
const { OAuthError } = require('./provider');
const pages = require('./pages');

const COOKIE = 'mcp_oauth_pending';
const PATHS = {
  authorize: '/oauth/authorize',
  consent: '/oauth/consent',
  token: '/oauth/token',
  register: '/register'
};

function oauthRoutes(self) {
  const { provider } = self;
  const config = () => self.oauthConfig;

  const noStore = res => res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
  const tooMany = res => res.set('Retry-After', '60').status(429).json({
    error: 'rate_limited', error_description: 'Too many requests. Try again shortly.'
  });

  // A redirect back to the client's callback, with `iss` (RFC 9207).
  function redirectBack(req, res, request, params) {
    const url = new URL(request.redirectUri);
    for (const [ key, value ] of Object.entries({ ...params, iss: self.issuer(req) })) {
      url.searchParams.set(key, value);
    }
    if (request.state) {
      url.searchParams.set('state', request.state);
    }
    return res.redirect(302, url.toString());
  }

  function htmlPage(res, status, body) {
    noStore(res);
    // The consent screen must not be framed (clickjacking).
    res.set({
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': 'frame-ancestors \'none\'',
      'Referrer-Policy': 'no-referrer'
    });
    return res.status(status).type('html').send(body);
  }

  const failPage = (res, status, message) => htmlPage(res, status, pages.errorPage(message));

  function setPendingCookie(req, res, id) {
    res.cookie(COOKIE, id, {
      httpOnly: true,
      sameSite: 'lax',
      secure: self.mcpUrl(req).startsWith('https:'),
      maxAge: config().pendingSeconds * 1000,
      path: '/'
    });
  }

  // True (after answering) when the caller is not an administrator.
  function adminOnly(req, res) {
    if (req.user?.role === 'admin') {
      return false;
    }
    res.status(req.user ? 403 : 401).json({ error: 'administrators only' });
    return true;
  }

  const clearPendingCookie = res => res.clearCookie(COOKIE, { path: '/' });

  // No live request behind the cookie: forget the cookie too, so the person
  // is not sent here again.
  function expired(res) {
    clearPendingCookie(res);
    return failPage(res, 400, 'This connection request has expired. Start again from Claude.');
  }

  return {
    get: {
      '/.well-known/oauth-protected-resource': (req, res) => res.json(self.protectedResourceMetadata(req)),
      '/.well-known/oauth-protected-resource/mcp': (req, res) => res.json(self.protectedResourceMetadata(req)),
      '/.well-known/oauth-authorization-server': (req, res) => res.json(self.authorizationServerMetadata(req)),

      [PATHS.authorize]: async (req, res) => {
        if (!await provider.allow('authorize', req.ip)) {
          return failPage(res, 429, 'Too many requests. Try again shortly.');
        }
        const query = req.query;
        const client = await provider.getClient(query.client_id);
        const redirectUri = typeof query.redirect_uri === 'string' ? query.redirect_uri : '';
        // Until both are known to be good, nothing is redirected: an unknown
        // client or address would make this an open redirect.
        if (!client) {
          return failPage(res, 400, 'This connection request names an unknown application.');
        }
        if (!client.redirectUris.some(registered => matches(redirectUri, registered))) {
          return failPage(res, 400, 'This connection request used an address that was not registered.');
        }
        const request = {
          clientId: client._id,
          redirectUri,
          state: typeof query.state === 'string' ? query.state : null
        };
        const problem = self.authorizeProblem(req, query);
        if (problem) {
          return redirectBack(req, res, request, problem);
        }
        const doc = await provider.createPending({
          ...request,
          codeChallenge: query.code_challenge,
          scope: self.requestedScope(query.scope),
          resource: query.resource ?? null
        });
        setPendingCookie(req, res, doc._id);
        if (!req.user) {
          return res.redirect(302, config().loginUrl);
        }
        return res.redirect(302, PATHS.consent);
      },

      [PATHS.consent]: async (req, res) => {
        const pending = await provider.getPending(req.cookies?.[COOKIE]);
        if (!pending) {
          return expired(res);
        }
        if (!req.user) {
          return res.redirect(302, config().loginUrl);
        }
        if (!self.isEditor(req.user)) {
          return failPage(res, 403, 'Your account does not have an editing role, so it cannot be connected to Claude.');
        }
        const client = await provider.getClient(pending.clientId);
        await provider.markShown(pending._id);
        return htmlPage(res, 200, pages.consentPage({
          siteName: self.siteName(),
          clientName: client.name,
          redirectHost: new URL(pending.redirectUri).host,
          user: req.user,
          requestId: pending._id,
          nonce: pending.nonce,
          action: PATHS.consent
        }));
      },

      // Administrators see every connection.
      '/mcp/connections': async (req, res) => {
        if (adminOnly(req, res)) {
          return null;
        }
        return res.json({ connections: await provider.listConnections() });
      }
    },

    post: {
      [PATHS.register]: async (req, res) => {
        noStore(res);
        if (!await provider.allow('register', req.ip)) {
          return tooMany(res);
        }
        try {
          const client = await provider.registerClient(req.body);
          return res.status(201).json({
            client_id: client._id,
            client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
            client_name: client.name,
            redirect_uris: client.redirectUris,
            token_endpoint_auth_method: 'none',
            grant_types: [ 'authorization_code', 'refresh_token' ],
            response_types: [ 'code' ]
          });
        } catch (error) {
          return self.oauthFailure(res, error);
        }
      },

      [PATHS.consent]: async (req, res) => {
        const body = req.body;
        const pending = await provider.getPending(req.cookies?.[COOKIE]);
        if (!pending) {
          return expired(res);
        }
        // The form must come from the same browser, for the same request.
        if (body.request !== pending._id || body.nonce !== pending.nonce) {
          return failPage(res, 400, 'This connection request does not match. Start again from Claude.');
        }
        if (!req.user) {
          return res.redirect(302, config().loginUrl);
        }
        await provider.deletePending(pending._id);
        clearPendingCookie(res);
        if (body.decision !== 'allow') {
          return redirectBack(req, res, pending, { error: 'access_denied' });
        }
        if (!self.isEditor(req.user)) {
          return failPage(res, 403, 'Your account does not have an editing role, so it cannot be connected to Claude.');
        }
        const code = await provider.issueCode(pending, req.user);
        return redirectBack(req, res, pending, { code });
      },

      [PATHS.token]: async (req, res) => {
        noStore(res);
        if (!await provider.allow('token', req.ip)) {
          return tooMany(res);
        }
        const body = req.body;
        const expectedResource = self.mcpUrl(req);
        try {
          if (body.grant_type === 'authorization_code') {
            return res.json(await provider.exchangeCode({
              code: body.code,
              verifier: body.code_verifier,
              clientId: body.client_id,
              redirectUri: body.redirect_uri,
              resource: body.resource,
              expectedResource
            }));
          }
          if (body.grant_type === 'refresh_token') {
            return res.json(await provider.refresh({
              token: body.refresh_token,
              clientId: body.client_id,
              resource: body.resource,
              expectedResource
            }));
          }
          throw new OAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
        } catch (error) {
          return self.oauthFailure(res, error);
        }
      },

      // Administrators cut a connection at once; its tokens stop working.
      '/mcp/connections/:id/revoke': async (req, res) => {
        if (adminOnly(req, res)) {
          return null;
        }
        const revoked = await provider.revokeGrant(req.params.id);
        if (!revoked) {
          return res.status(404).json({ error: 'no such active connection' });
        }
        await self.recordAudit({
          tool: 'connection_revoke', user: req.user, outcome: 'ok', requestId: null, ip: req.ip,
          args: { id: req.params.id }
        });
        return res.json({ revoked: true });
      }
    }
  };
}

module.exports = { oauthRoutes, COOKIE, PATHS };
