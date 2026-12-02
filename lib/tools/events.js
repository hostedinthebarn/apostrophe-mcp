// Events: read them, add one, change or cancel one occurrence. Each repeat of a
// series is its own record, so "this one only" is the natural edit. Whole-series
// edits are refused here and stay in the site's own editor.
const { z } = require('zod');
const { saveDraft, loadDraft } = require('../draft');
const { Refusal } = require('../refusal');
const { guarded, DRAFT_NOTE } = require('../safe');
const { shape, onlyKnown, validDate } = require('../fields');
const { fitResult, today, clip } = require('../text');

const MAX_PER_PAGE = 50;
const SERIES_MESSAGE = 'Only one occurrence can be changed from here (scope "this"). '
  + 'To change a whole series or all the dates after one, ask the office to use the site\'s own event editor.';

module.exports = function eventTools(apos, config) {
  const settings = config.events;
  const manager = apos.doc.managers[settings.type];
  const fields = onlyKnown(settings.fields, manager);
  const names = Object.keys(fields);
  const createDefaults = onlyKnown(settings.createDefaults, manager);
  const { dateField } = settings;
  const date = z.string().refine(validDate, 'Use the date as YYYY-MM-DD.');
  const aposDocId = z.string().min(1).max(100);
  const scope = z.string().max(20).optional()
    .describe('Leave out, or "this". Whole-series changes are refused.');

  function summary(doc, { long = false } = {}) {
    const out = { aposDocId: doc.aposDocId };
    for (const name of names) {
      const value = doc[name];
      out[name] = name === 'description' && !long ? clip(value, 200) : value;
    }
    out.partOfSeries = Boolean(doc.eventGroupId);
    out.aposMode = doc.aposMode;
    return out;
  }

  function checkScope(input) {
    if (input.scope !== undefined && input.scope !== 'this') {
      throw new Refusal(SERIES_MESSAGE);
    }
  }

  const changes = input => Object.fromEntries(names
    .filter(name => input[name] !== undefined)
    .map(name => [ name, input[name] ]));

  return [
    {
      name: 'events_list',
      title: 'List upcoming events',
      description: 'Lists events in date order, from today (or from `from`), up to `limit` at a time; use `page` for more. '
        + 'Each entry is one occurrence and says whether it is part of a repeating series. Read only.',
      inputSchema: {
        from: date.optional(),
        to: date.optional(),
        limit: z.number().int().min(1).max(MAX_PER_PAGE).optional(),
        page: z.number().int().min(1).max(1000).optional()
      },
      readOnly: true,
      handler: guarded(async (req, input, ctx) => {
        const from = input.from ?? today(config.timeZone);
        const limit = input.limit ?? 20;
        const page = input.page ?? 1;
        const range = { $gte: from, ...(input.to ? { $lte: input.to } : {}) };
        const criteria = { [dateField]: range };
        const total = await manager.find(req, criteria).toCount();
        const docs = await manager.find(req, criteria)
          .sort({ [dateField]: 1 }).skip((page - 1) * limit).limit(limit).toArray();
        ctx.audit({ docType: settings.type, count: docs.length });
        return fitResult({
          from, page, limit, total, events: docs.map(doc => summary(doc)), more: page * limit < total
        });
      })
    },
    {
      name: 'event_get',
      title: 'Read one event',
      description: 'Reads one event occurrence by its aposDocId, with its full description. Read only.',
      inputSchema: { aposDocId },
      readOnly: true,
      handler: guarded(async (req, input, ctx) => {
        const doc = await loadDraft(req, manager, input.aposDocId);
        ctx.audit({ docId: doc.aposDocId, docType: settings.type });
        return fitResult(summary(doc, { long: true }));
      })
    },
    {
      name: 'event_create_draft',
      title: 'Add a single event as a draft',
      description: 'Adds one single-day event as a DRAFT. Repeating events are not created from here. '
        + 'Saved as a draft only: a person must open the site and publish it before anyone sees it.',
      inputSchema: shape(fields, config),
      readOnly: false,
      handler: guarded(async (req, input, ctx) => {
        if (!input.title) {
          throw new Refusal('An event needs a title.');
        }
        if (!input[dateField]) {
          throw new Refusal('An event needs a start date.');
        }
        const doc = await saveDraft(req, manager, {
          fields: { ...changes(input), ...createDefaults },
          allowed: [ ...names, ...Object.keys(createDefaults) ]
        });
        ctx.audit({ docId: doc.aposDocId, docType: settings.type, created: true });
        return { ...summary(doc, { long: true }), note: DRAFT_NOTE };
      })
    },
    {
      name: 'event_update_draft',
      title: 'Change, move or cancel one event as a draft',
      description: 'Changes one event occurrence in its DRAFT: new details, a new date or time (move it), or '
        + 'status "cancelled" to cancel that one occurrence. Only the fields given are changed. A repeating series is '
        + 'never changed as a whole from here. Saved as a draft only: a person must open the site and publish it.',
      inputSchema: { aposDocId, scope, ...shape(fields, config) },
      readOnly: false,
      handler: guarded(async (req, input, ctx) => {
        checkScope(input);
        const values = changes(input);
        if (!Object.keys(values).length) {
          throw new Refusal(`Give at least one thing to change: ${names.join(', ')}.`);
        }
        const doc = await saveDraft(req, manager, {
          aposDocId: input.aposDocId, fields: values, allowed: names
        });
        ctx.audit({
          docId: doc.aposDocId, docType: settings.type, changed: Object.keys(values), partOfSeries: Boolean(doc.eventGroupId)
        });
        return { ...summary(doc, { long: true }), changed: Object.keys(values), note: DRAFT_NOTE };
      })
    }
  ];
};
