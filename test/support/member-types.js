// Record types shaped like church-system's member data: person, household, group,
// serving-role, away-date and roster (their schema fields, relationships and
// `roster`'s methods copied from modules/*/index.js, without the pages, mail and
// sign-in), plus `church-demo` with the same `enabled()` rule.
const rosterModule = require('./roster-module');

// viewRole 'contributor': the MCP reads these through the contributor-capped req,
// so the site must let that role view them (church-system has 'admin' today).
const base = { localized: false, viewRole: 'contributor', editRole: 'admin', publishRole: 'admin', searchable: false };

module.exports = function memberModules() {
  return {
    person: {
      extend: '@apostrophecms/piece-type',
      options: { ...base, alias: 'person' },
      fields: {
        add: {
          firstName: { type: 'string', required: true },
          lastName: { type: 'string', required: true },
          preferredName: { type: 'string' },
          dateOfBirth: { type: 'date', required: true },
          email: { type: 'email' },
          cellphone: { type: 'string' },
          hiddenFields: { type: 'checkboxes', choices: [ { label: 'Email', value: 'email' }, { label: 'Cellphone', value: 'cellphone' }, { label: 'Address', value: 'address' } ] },
          status: { type: 'select', def: 'member', choices: [ { label: 'Member', value: 'member' }, { label: 'Regular', value: 'regular' }, { label: 'Visitor', value: 'visitor' } ] },
          inactiveReason: { type: 'select', def: '', choices: [ { label: 'Active', value: '' }, { label: 'Deceased', value: 'deceased' }, { label: 'Moved', value: 'moved' }, { label: 'Left', value: 'left' } ] },
          _household: { type: 'relationship', withType: 'household', max: 1 }
        }
      },
      handlers: () => ({
        beforeInsert: { setTitle(req, doc) { doc.title = `${doc.lastName}, ${doc.firstName}`; } }
      })
    },
    household: {
      extend: '@apostrophecms/piece-type',
      options: { ...base, alias: 'household' },
      fields: {
        add: {
          address: { type: 'object', fields: { add: { street: { type: 'string' }, city: { type: 'string' } } } },
          homePhone: { type: 'string' },
          directoryOptOut: { type: 'boolean', def: false }
        }
      }
    },
    group: {
      extend: '@apostrophecms/piece-type',
      options: { ...base, alias: 'group' },
      fields: {
        add: {
          groupType: { type: 'select', def: 'fellowship', choices: [ { label: 'Serving', value: 'serving' }, { label: 'Fellowship', value: 'fellowship' } ] },
          _members: { type: 'relationship', withType: 'person' }
        }
      }
    },
    'serving-role': {
      extend: '@apostrophecms/piece-type',
      options: { ...base, alias: 'servingRole' },
      fields: {
        add: {
          roleKey: { type: 'string', required: true },
          slots: { type: 'integer', def: 1 },
          period: { type: 'select', def: 'weekly', choices: [ { label: 'Every Sunday', value: 'weekly' }, { label: 'Month', value: 'monthly' } ] },
          order: { type: 'integer', def: 100 },
          _group: { type: 'relationship', withType: 'group', max: 1 }
        }
      }
    },
    'away-date': {
      extend: '@apostrophecms/piece-type',
      options: { ...base, alias: 'awayDate' },
      fields: {
        add: {
          _person: { type: 'relationship', withType: 'person', max: 1 },
          startDate: { type: 'date', required: true },
          endDate: { type: 'date' }
        }
      }
    },
    roster: rosterModule,
    'church-demo': {
      options: { alias: 'churchDemo', enabled: null },
      methods: self => ({
        // church-demo's own rule: follow CHURCH_DEMO_MODE unless `enabled` is set.
        enabled() {
          return self.options.enabled == null
            ? process.env.CHURCH_DEMO_MODE === '1'
            : Boolean(self.options.enabled);
        }
      })
    }
  };
};
