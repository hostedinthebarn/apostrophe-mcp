// The editable parts of named pages (the home page, by default): plain fields,
// lists of small records and rich-text areas. Which pages and which fields is
// the site's choice (config.pages); anything not listed cannot be read or
// changed from here. Pictures on a page are not editable in v1.
const { z } = require('zod');
const { saveDraft, loadDraft } = require('../draft');
const { Refusal } = require('../refusal');
const { guarded, DRAFT_NOTE } = require('../safe');
const { build, kindOf, onlyKnown } = require('../fields');
const { fitResult, toRichText, fromRichText } = require('../text');

const RICH_TEXT = '@apostrophecms/rich-text';

module.exports = function pageTools(apos, config) {
  const pages = {};
  for (const [ key, page ] of Object.entries(config.pages)) {
    const manager = apos.doc.managers[page.type];
    const fields = manager ? onlyKnown(page.fields, manager) : {};
    if (Object.keys(fields).length) {
      pages[key] = { key, manager, type: page.type, fields };
    }
  }
  const keys = Object.keys(pages);
  if (!keys.length) {
    return [];
  }
  const first = keys[0];
  const pageKey = z.string().max(60).optional().describe(`Which page; one of ${keys.join(', ')}. Default ${first}.`);

  function choose(input) {
    const page = pages[input.page ?? first];
    if (!page) {
      throw new Refusal(`Unknown page. Choose one of: ${keys.join(', ')}.`);
    }
    return page;
  }

  function field(page, name) {
    if (!Object.hasOwn(page.fields, name)) {
      throw new Refusal(`Not an editable part of this page. Choose one of: ${Object.keys(page.fields).join(', ')}.`);
    }
    return page.fields[name];
  }

  const loadPage = async (req, page) => {
    const found = await page.manager.find(req).toObject();
    if (!found) {
      throw new Refusal('That page does not exist yet.');
    }
    return loadDraft(req, page.manager, found.aposDocId);
  };

  function show(doc, name, word) {
    const value = doc[name];
    if (kindOf(word) === 'richtext') {
      const widgets = value.items;
      return {
        name,
        kind: 'richtext',
        widgets: widgets
          .filter(widget => widget.type === RICH_TEXT)
          .map(widget => ({ widgetId: widget._id, text: fromRichText(widget.content) })),
        otherWidgets: widgets.filter(widget => widget.type !== RICH_TEXT).length
      };
    }
    if (kindOf(word) === 'array') {
      const subfields = Object.keys(word.array);
      return {
        name,
        kind: 'list',
        items: value.map(item => Object.fromEntries(subfields.map(sub => [ sub, item[sub] ?? '' ])))
      };
    }
    return { name, kind: kindOf(word), value: value ?? '' };
  }

  // The new value for the field, from what the model gave.
  function newValue(doc, name, word, input) {
    const kind = kindOf(word);
    if (kind === 'richtext') {
      return richTextValue(doc[name], input);
    }
    if (kind === 'array') {
      if (!Array.isArray(input.items)) {
        throw new Refusal(`"${name}" is a list: give \`items\`.`);
      }
      const items = build(word, config).parse(input.items);
      return items.map(item => ({ _id: apos.util.generateId(), ...item }));
    }
    if (typeof input.text !== 'string') {
      throw new Refusal(`"${name}" is plain text: give \`text\`.`);
    }
    const result = build(word, config).safeParse(input.text);
    if (!result.success) {
      throw new Refusal(`"${name}" was not accepted: ${result.error.issues[0].message}`);
    }
    return result.data;
  }

  function richTextValue(area, input) {
    if (typeof input.text !== 'string') {
      throw new Refusal('This is a rich-text area: give `text`.');
    }
    const content = toRichText(build('longtext', config).parse(input.text));
    const items = [ ...area.items ];
    const own = items.filter(widget => widget.type === RICH_TEXT);
    let target;
    if (input.widgetId) {
      target = own.find(widget => widget._id === input.widgetId);
      if (!target) {
        throw new Refusal('No such text block in this area.');
      }
    } else if (own.length > 1) {
      throw new Refusal('This area has several text blocks: give `widgetId` (page_areas_get lists them).');
    } else {
      target = own[0];
    }
    const updated = target
      ? items.map(widget => (widget === target ? { ...widget, content } : widget))
      : [ ...items, {
        _id: apos.util.generateId(), metaType: 'widget', type: RICH_TEXT, content, permalinkIds: [], imageIds: []
      } ];
    return { ...area, items: updated };
  }

  return [
    {
      name: 'page_areas_get',
      title: 'Read the editable parts of a page',
      description: `Reads the parts of a page Claude may edit (${keys.join(', ')}): headings, intro text, lists and text areas. `
        + 'Read only.',
      inputSchema: { page: pageKey },
      readOnly: true,
      handler: guarded(async (req, input, ctx) => {
        const page = choose(input);
        const doc = await loadPage(req, page);
        ctx.audit({ docId: doc.aposDocId, docType: page.type });
        return fitResult({
          page: page.key,
          parts: Object.entries(page.fields).map(([ name, word ]) => show(doc, name, word)),
          note: 'Pictures and anything not listed here are edited by a person on the site.'
        });
      })
    },
    {
      name: 'page_area_update_draft',
      title: 'Change one part of a page as a draft',
      description: 'Changes ONE part of a page in its DRAFT. Plain-text parts take `text`; lists take `items` (replacing the '
        + 'whole list); rich-text areas take `text` (a blank line between paragraphs, "- " for list items, **bold**, '
        + '*italic*, [label](https://link)) and, when the area has several text blocks, `widgetId`. HTML is never accepted. '
        + 'Saved as a draft only: a person must open the site and publish it.',
      inputSchema: {
        page: pageKey,
        field: z.string().min(1).max(80),
        text: z.string().max(config.maxTextLength).optional(),
        items: z.array(z.record(z.string(), z.unknown())).max(50).optional(),
        widgetId: z.string().max(60).optional()
      },
      readOnly: false,
      handler: guarded(async (req, input, ctx) => {
        const page = choose(input);
        const word = field(page, input.field);
        const doc = await loadPage(req, page);
        const value = newValue(doc, input.field, word, input);
        const saved = await saveDraft(req, page.manager, {
          aposDocId: doc.aposDocId, fields: { [input.field]: value }, allowed: [ input.field ]
        });
        ctx.audit({ docId: saved.aposDocId, docType: page.type, changed: [ input.field ] });
        return { page: page.key, ...show(saved, input.field, word), aposMode: saved.aposMode, note: DRAFT_NOTE };
      })
    }
  ];
};
