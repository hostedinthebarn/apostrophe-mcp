// church-system's `roster` module (modules/roster/index.js), reduced to what the
// MCP uses: the schema, the one-a-month and title handlers, and the three
// methods `rolesAndNames`, `awayFor` and `history`, copied as written. The
// screens, mail and publish route are left out.
//
// One deliberate difference from church-system: `viewRole` and `editRole` are
// 'contributor'. The real roster type has both at 'admin', and the site must
// lower them, as for the bulletin (ADR 0002, spike result), before
// roster_draft_next_month can save: Apostrophe will not let a role edit what it
// cannot view. `publishRole` stays 'admin'.
const { pathToFileURL } = require('node:url');
const path = require('node:path');

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const LOGIC = pathToFileURL(path.join(__dirname, 'roster-logic.mjs')).href;

module.exports = {
  extend: '@apostrophecms/piece-type',
  options: {
    alias: 'roster',
    localized: false,
    viewRole: 'contributor',
    editRole: 'contributor',
    publishRole: 'admin',
    searchable: false
  },
  fields: {
    add: {
      title: { type: 'string', readOnly: true },
      month: { type: 'string', required: true },
      status: { type: 'select', def: 'draft', readOnly: true, choices: [ { label: 'Draft', value: 'draft' }, { label: 'Published', value: 'published' } ] },
      publishedAt: { type: 'string', readOnly: true }
    }
  },
  handlers(self) {
    return {
      beforeSave: {
        titleAndMonth(req, doc) {
          if (!MONTH_RE.test(doc.month || '')) {
            throw self.apos.error('invalid', 'Give the month as YYYY-MM.', { field: 'month' });
          }
          doc.title = `Roster ${doc.month}`;
        }
      },
      beforeInsert: {
        async oneAMonth(req, doc) {
          if (await self.apos.doc.db.findOne({ type: self.name, month: doc.month })) {
            throw self.apos.error('invalid', 'There is already a roster for that month.', { field: 'month' });
          }
        }
      }
    };
  },
  methods(self) {
    const db = () => self.apos.doc.db;
    const personName = person => `${person.preferredName || person.firstName} ${person.lastName}`;
    return {
      async rolesAndNames() {
        const roleDocs = await db().find({ type: 'serving-role' }).toArray();
        roleDocs.sort((a, b) => (a.order - b.order) || a.title.localeCompare(b.title));
        const groupIds = roleDocs.flatMap(role => role.groupIds || []);
        const groups = await db().find({ type: 'group', _id: { $in: groupIds } }).toArray();
        const memberIds = groups.flatMap(group => group.membersIds || []);
        const people = await db().find({ type: 'person', _id: { $in: memberIds }, archived: { $ne: true } }).toArray();
        const active = people
          .filter(person => !person.inactiveReason)
          .sort((a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName));
        const names = Object.fromEntries(people.map(person => [ person._id, personName(person) ]));
        const roles = roleDocs.map(role => {
          const group = groups.find(item => item._id === (role.groupIds || [])[0]);
          const members = new Set((group && group.membersIds) || []);
          return {
            id: role.roleKey,
            name: role.title,
            slots: role.slots,
            period: role.period,
            eligible: active.filter(person => members.has(person._id)).map(person => person._id)
          };
        });
        return { roles, names };
      },
      async awayFor(month) {
        const logic = await import(LOGIC);
        const spans = await db().find({
          type: 'away-date',
          startDate: { $lte: `${month}-31` },
          endDate: { $gte: `${month}-01` }
        }).toArray();
        const list = spans.map(span => ({
          person: (span.personIds || [])[0],
          startDate: span.startDate,
          endDate: span.endDate
        })).filter(span => span.person);
        return { list, sundays: logic.awaySundays(list, month) };
      },
      async history(month) {
        const logic = await import(LOGIC);
        const docs = await db().find({ type: self.name, status: 'published', month: { $ne: month } }).toArray();
        return docs.flatMap(doc => (doc.assignments || [])
          .filter(entry => entry.person)
          .map(entry => ({
            role: entry.role,
            person: entry.person,
            date: entry.date || logic.sundaysOf(doc.month).at(-1)
          })));
      }
    };
  }
};
