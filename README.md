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

What the site must set for the tools to work as drafts only:

- **Bulletin-like types that are not localized** have no draft copy, so the type's `viewRole` and `editRole` must be `contributor`. Sign-off stays in the site's own admin-only route, and the tool resets the status to draft on every edit.
- **Images:** Apostrophe's image type publishes every picture the moment it is saved (`autopublish`) and only editors may create one. Set `@apostrophecms/image` options `editRole: 'contributor'` and `autopublish: false`. Otherwise `image_upload` refuses.
- **Repeating events:** one occurrence is changed at a time; asking for a whole series is refused. Editing one occurrence marks it as edited on its own, if the site's event type does that on save.
- Fetching a picture from a web address is off. Turn on `allowUrls` and name `allowedHosts`: https only, no private or loopback address, no redirects, size and time limits.
