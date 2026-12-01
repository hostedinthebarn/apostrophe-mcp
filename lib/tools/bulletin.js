// The weekly bulletin's typed boxes. A bulletin is one record per Sunday, with
// no draft and published copies, and only admins may view or edit it. So these
// tools run as the person's real role (`actingReq`) and keep to drafts
// themselves: the status is forced to draft on every save, and a bulletin that
// is signed off or printed is refused, because an edit would change the live
// one. The status, the sign-off and the event ticks are never in the
// allow-list: a person signs a bulletin off in the site's own screen.
const { z } = require('zod');
const { saveDraft } = require('../draft');
const { Refusal } = require('../refusal');
const { guarded, DRAFT_NOTE } = require('../safe');
const { shape, onlyKnown, validDate } = require('../fields');
const { fitResult, upcomingSunday, clip } = require('../text');

module.exports = function bulletinTools(mcp, config) {
  const { apos } = mcp;
  const settings = config.bulletin;
  const manager = apos.doc.managers[settings.type];
  const fields = onlyKnown(settings.fields, manager);
  const names = Object.keys(fields);
  const resetOnEdit = onlyKnown(settings.resetOnEdit, manager);
  const { dateField } = settings;
  const weekOf = z.string().refine(validDate, 'Use the date as YYYY-MM-DD.');

  const find = (req, date) => manager.find(req, { [dateField]: date }).toObject();

  function view(doc, date) {
    const typed = {};
    for (const name of names) {
      typed[name] = clip(doc?.[name], config.maxTextLength);
    }
    return {
      weekOf: date,
      exists: Boolean(doc),
      aposDocId: doc?.aposDocId ?? null,
      status: doc?.status ?? null,
      fields: typed
    };
  }

  return [
    {
      name: 'bulletin_get_week',
      title: 'Read a week\'s bulletin',
      description: 'Reads the typed boxes of one week\'s bulletin (prayer list, devotional, announcements, figures). '
        + 'Leave weekOf out for the coming Sunday. Read only; nothing is changed.',
      inputSchema: { weekOf: weekOf.optional() },
      readOnly: true,
      handler: guarded(async (_capped, input, ctx) => {
        const req = mcp.actingReq(ctx.user);
        const date = input.weekOf ?? upcomingSunday(config.timeZone);
        const doc = await find(req, date);
        ctx.audit({ docId: doc?.aposDocId, docType: settings.type, weekOf: date });
        return fitResult(view(doc, date));
      })
    },
    {
      name: 'bulletin_update_draft',
      title: 'Save a week\'s bulletin boxes as a draft',
      description: 'Saves the typed boxes of one week\'s bulletin as a DRAFT, creating the week if it has none. '
        + 'Only the boxes in `fields` are changed; the rest stay as they are. Plain text: a blank line between paragraphs, '
        + 'a line starting "- " is a list item. A bulletin that is already signed off or printed is refused. Claude '
        + 'cannot sign a bulletin off or print it; a person does that on the site.',
      inputSchema: { weekOf, fields: z.object(shape(fields, config)) },
      readOnly: false,
      handler: guarded(async (_capped, input, ctx) => {
        const req = mcp.actingReq(ctx.user);
        const typed = Object.fromEntries(Object.entries(input.fields).filter(([ , value ]) => value !== undefined));
        if (!Object.keys(typed).length) {
          throw new Refusal(`Give at least one box to change: ${names.join(', ')}.`);
        }
        const existing = await find(req, input.weekOf);
        if (existing && existing.status !== 'draft') {
          throw new Refusal('That week\'s bulletin is already signed off or printed. Ask the office to reopen it before changing it.');
        }
        const base = {
          fields: { ...typed, ...resetOnEdit },
          allowed: [ ...names, ...Object.keys(resetOnEdit) ]
        };
        const doc = existing
          ? await saveDraft(req, manager, { aposDocId: existing.aposDocId, ...base })
          : await saveDraft(req, manager, {
            fields: { ...base.fields, title: `${manager.options.label} ${input.weekOf}`, [dateField]: input.weekOf },
            allowed: [ ...base.allowed, 'title', dateField ]
          });
        ctx.audit({
          docId: doc.aposDocId, docType: settings.type, weekOf: input.weekOf, created: !existing, changed: Object.keys(typed)
        });
        return { ...view(doc, input.weekOf), changed: Object.keys(typed), note: DRAFT_NOTE };
      })
    }
  ];
};
