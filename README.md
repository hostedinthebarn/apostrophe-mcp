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
- Until the OAuth layer lands, sign-in is Apostrophe's own bearer token. Override `authenticate(req)` to change it.
- Tools never take a document from the model: `lib/draft.js` loads the draft by `aposDocId` and copies only allowed fields.

Check by hand with the MCP Inspector: `npx @modelcontextprotocol/inspector --cli https://<site>/mcp --transport http --header "Authorization: Bearer <token>" --method tools/list`.

## Member tools, demo data only (LGC-55, step 5)

`directory_search`, `roster_draft_next_month` and `roster_gaps` read member data, so they sit behind two locks (ADR 0002, point 6):

1. **Off unless a setting turns them on.** `memberTools` is `false` by default; off, the tools are not registered and are not in the tool list.
2. **Refused at run time unless the site's data is marked as demo data.** Every call checks `demoModule` (default `church-demo`, via its `enabled()`), or your own `demoCheck: async (apos) => boolean`. A site with neither is never demo. Refusals are audited as `refused`.

Results carry names, household and serving roles only. Addresses, phone numbers, emails and birth dates are never read. Only roles in `memberRoles` (default `admin`, the office) may use them. `roster_draft_next_month` saves a roster in the site's own `draft` status and never publishes or emails; it refuses if the month already has a roster. It uses the site's roster module (`rolesAndNames`, `awayFor`, `history`) and roster-logic's `suggestRoster` and `checkRoster`, so eligibility, away dates and rotation are the site's rules.

Options to set: `memberTools: true`, `rosterLogic` (the roster-logic package name or file URL; default `@church-system/roster-logic`), `timeZone` (for "next month"), and, if the site differs from church-system, `demoModule`, `demoCheck` and `members` (record type and module names). All reads and writes go through the site's piece managers with the contributor-capped req, never the database (a test enforces it), so the person, household, group, serving-role and roster types need `viewRole: 'contributor'`, and the roster also `editRole: 'contributor'` with `publishRole` left at `admin` (as for the bulletin), or Apostrophe returns nothing or refuses the draft save.
