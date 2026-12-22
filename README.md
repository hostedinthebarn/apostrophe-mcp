# apostrophe-mcp

An open-source [Model Context Protocol](https://modelcontextprotocol.io) server for [ApostropheCMS 4](https://apostrophecms.com), so the people who look after an Apostrophe site can update it by asking Claude. Built by [Hosted in the Barn](https://hostedinthebarn.com). **Not an official ApostropheCMS product.**

**Status:** designed, not built yet. The first site to use it is [church-system](https://github.com/hostedinthebarn/church-system).

## How it works

- It's an Apostrophe module you add to your site. It serves the MCP at `/mcp`, so editors add your site to Claude as a custom connector by its URL. Nobody installs Node.
- Each editor signs in as **their own Apostrophe user**, so the site's history shows who changed what, marked as AI-assisted.
- **Claude can only save drafts.** Every call runs with the editor's permissions capped at contributor level, so Apostrophe itself refuses to publish. A person reviews and publishes in Apostrophe's own editor.
- There are no publish or delete tools, and every call is written to an audit log administrators can read.

The design is in [docs/adr/0002-v1-scope.md](docs/adr/0002-v1-scope.md).

## Security

See [SECURITY.md](SECURITY.md). Releases are published from GitHub Actions with npm provenance, so each version on npm links to the commit that built it.

## Licence

MIT. Changes reach `main` through pull requests only, and CI must pass.

## Status: the shell (LGC-55, step 1)

`/mcp` is served by this module with the MCP SDK's stateless Streamable HTTP transport. Tools so far: `whoami`.

- Every call runs as the signed-in person with permissions capped at contributor, in draft mode and marked AI-assisted. Apostrophe refuses any publish.
- Every tool call, refusals included, is written to the `mcpAudit` collection and to the structured log. Administrators read it at `GET /mcp/audit` (filters `userId`, `tool`, `outcome`, `limit`). Records older than `auditRetentionDays` (default 365) expire.
- Tools never take a document from the model: `lib/draft.js` loads the draft by `aposDocId` and copies only allowed fields.

Check by hand with the MCP Inspector: `npx @modelcontextprotocol/inspector --cli https://<site>/mcp --transport http --header "Authorization: Bearer <token>" --method tools/list`.

## Status: OAuth for Claude custom connectors (LGC-55, step 2)

The module is its own OAuth 2.1 authorization server. A person adds `https://<site>/mcp` in Claude, signs in through the **site's own login** (an Apostrophe session; the church site uses an emailed link), and sees a consent screen that says Claude can save drafts as them and cannot publish or delete.

- Discovery: `/.well-known/oauth-protected-resource` (and `/mcp`), `/.well-known/oauth-authorization-server`. An unauthenticated `POST /mcp` is a 401 with `WWW-Authenticate: Bearer resource_metadata="..."`.
- `/register` (dynamic client registration, public clients), `/oauth/authorize`, `/oauth/consent`, `/oauth/token`. Authorization code with PKCE S256 only. Refresh tokens rotate; a used one is `invalid_grant` and withdraws the connection. Redirect addresses: `https://claude.ai/api/mcp/auth_callback` and loopback (`localhost`, `127.0.0.1`, `[::1]`, any port).
- Only keyed hashes of tokens and codes are stored (`mcpOauth*` collections, with TTL indexes). The person is loaded fresh through Apostrophe on every call, so a deactivated, deleted or demoted user loses access at once.
- Administrators: `GET /mcp/connections` lists connections; `POST /mcp/connections/:id/revoke` cuts one (Apostrophe's own bearer token or session; CSRF applies).
- Rate limits on `/register`, `/oauth/authorize`, `/oauth/token` and unauthenticated `/mcp`. Behind a proxy or tunnel, set Apostrophe's `trustProxy` so `req.ip` is the caller, not the proxy.
- Unauthenticated refusals go to the structured log only; the audit collection holds authenticated calls.

Options (module option `oauth`, every default in `lib/oauth/config.js`): `publicUrl` (default: site `baseUrl` + `/mcp`; **required in production if there is no baseUrl**), `loginUrl` (default `/login`; set it to the site's sign-in page), `siteName`, `hashKey` (default: the site's session secret; the module refuses to start with neither), `scopes`, `accessTokenSeconds` (3600), `refreshTokenSeconds` (30 days), `codeSeconds`, `pendingSeconds`, `clientRetentionDays`, `redirectUris`, `allowLoopbackRedirects`, `rateLimits`.

Data access rule: the module reads people only through Apostrophe (`apos.user.find`), and opens only its own `mcp*` collections (the audit log and the OAuth store). A test fails if any other file touches `apos.db` or `.collection(`, or names `aposDocs` or `aposUsersSafe`.

## Content tools (LGC-55, step 3)

`bulletin_get_week`, `bulletin_update_draft`, `events_list`, `event_get`, `event_create_draft`, `event_update_draft`, `page_areas_get`, `page_area_update_draft` and `image_upload`. None publishes, archives or deletes. Every write goes through `lib/draft.js` with an explicit list of fields, names the document by `aposDocId`, and never reads `_id`, `aposMode`, `_publish`, `archived` or `visibility` from the input. Rich text is built from plain text (paragraphs, `- ` lists, `**bold**`, `*italic*`, `[label](https://link)`) with everything escaped, so HTML from the model is shown as text.

The package works only through Apostrophe's own APIs with the capped request. `test/no-direct-db.test.js` fails if any file other than `lib/audit.js` touches the database directly.

Which types, fields and pages are editable comes from the module's `content` option. The defaults match church-system; a site's `fields` replaces the default list, and `false` switches a group off (`bulletin`, `events`, `pages`, `images`). A group whose piece type isn't registered adds no tools.

```js
mcp: {
  options: {
    content: {
      timeZone: 'America/Chicago',          // for "today" and "this Sunday"
      bulletin: { type: 'bulletin', dateField: 'weekOf', fields: { devotional: 'longtext' } },
      events: { type: '@apostrophecms/event', fields: { title: 'text', startDate: 'date' } },
      pages: { home: { type: '@apostrophecms/home-page', fields: { heroTitle: 'text', story: 'richtext' } } },
      images: { maxBytes: 5 * 1024 * 1024, allowUrls: false, allowedHosts: [] }
    }
  }
}
```

Field words: `text`, `longtext`, `date`, `time`, `boolean`, `url`, `richtext` (pages), a list of allowed values, or `{ array: { sub: 'text' }, max }`.

No change to the site's permissions is needed. Where Apostrophe keeps draft and published copies (events, pages), the tools run with the person's permissions capped at contributor. Two things have no draft copy, so they run as the person's real role (`actingReq`) and keep to drafts themselves:

- **The bulletin** (not localized, admin-only). The tool forces `status: 'draft'` on every save and refuses to edit a week that is signed off or printed, since an edit would change the live bulletin. Only people Apostrophe lets edit the bulletin (admins) can use it.
- **Pictures.** `image_upload` adds to the media library the normal way. A picture in the library shows nowhere until a person puts it on a page or event and publishes that.

Other notes:

- **Repeating events:** one occurrence is changed at a time; asking for a whole series is refused. Editing one occurrence marks it as edited on its own, if the site's event type does that on save.
- Fetching a picture from a web address is off. Turn on `allowUrls` and name `allowedHosts`: https only, no private or loopback address, no redirects, size and time limits.

## Weekly task tools (LGC-55, step 4)

`tasks_this_week`, `task_tick`, `task_untick` and `task_add` wrap the site's weekly tasks list (church-system's `tasks` module). The list lives in plain collections, so there is no draft or published copy: a tick or a new task is saved the way the site's own `/tasks` screen saves it, under the signed-in person's name.

- These tools call the tasks module with the person's real request, not the contributor-capped one, because the module keeps its own rule (office administrators only) and checks it itself. Anyone it refuses is refused here, and the refusal is audited. They never touch an Apostrophe document.
- The model supplies only a task id, a title, a weekday and an owner id. The week is always the current one, and the person is never taken from the input.
- Option `tasksModule` (default `tasks`) names the module; set it to `null` to leave the three tools out.

The tool code never touches the database directly: only `lib/audit.js` (the audit collection) does, and `test/no-direct-db.test.js` fails if anything else does.

## Member tools, demo data only (LGC-55, step 5)

`directory_search`, `roster_draft_next_month` and `roster_gaps` read member data, so they sit behind two locks (ADR 0002, point 6):

1. **Off unless a setting turns them on.** `memberTools` is `false` by default; off, the tools are not registered and are not in the tool list.
2. **Refused at run time unless the site's data is marked as demo data.** Every call checks `demoModule` (default `church-demo`, via its `enabled()`), or your own `demoCheck: async (apos) => boolean`. A site with neither is never demo. Refusals are audited as `refused`.

Results carry names, household and serving roles only. Addresses, phone numbers, emails and birth dates are never read. Only roles in `memberRoles` (default `admin`, the office) may use them. `roster_draft_next_month` saves a roster in the site's own `draft` status and never publishes or emails; it refuses if the month already has a roster. It uses the site's roster module (`rolesAndNames`, `awayFor`, `history`) and roster-logic's `suggestRoster` and `checkRoster`, so eligibility, away dates and rotation are the site's rules.

Options to set: `memberTools: true`, `rosterLogic` (the roster-logic package name or file URL; default `@church-system/roster-logic`), `timeZone` (for "next month"), and, if the site differs from church-system, `demoModule`, `demoCheck` and `members` (record type and module names). All reads and writes go through the site's piece managers (never the database; a test enforces it) with the person's real-role req: the cap applies to content writes, and these tools are admin-only (`memberRoles`) and demo-only, so no `viewRole` or `editRole` change is needed on the site. `roster_draft_next_month` fixes `status: 'draft'` itself.
