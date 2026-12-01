const { z } = require('zod');
const { requireMemberAccess, memberType } = require('../members');

// Search the members' directory: who is in which household, and what they serve
// in. Names, household and serving roles only. Never an address, phone, email,
// date of birth or any "hidden from other members" detail, because those are
// not read at all. Follows the directory's own listing rules: active members and
// regular attenders, not visitors, not households that opted out.
const DEFAULT_LIMIT = 20;

function fold(text) {
  return String(text || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

const name = person => `${person.preferredName || person.firstName} ${person.lastName}`.trim();

async function directoryRows(mcp) {
  const db = mcp.apos.doc.db;
  const person = memberType(mcp, 'person');
  const household = memberType(mcp, 'household');
  const group = memberType(mcp, 'group');
  const servingRole = memberType(mcp, 'servingRole');
  const [ people, households, roles, groups ] = await Promise.all([
    db.find({
      type: person,
      archived: { $ne: true },
      inactiveReason: { $in: [ null, '' ] },
      status: { $ne: 'visitor' }
    }).project({ firstName: 1, lastName: 1, preferredName: 1, householdIds: 1 }).toArray(),
    db.find({ type: household, archived: { $ne: true }, directoryOptOut: { $ne: true } })
      .project({ title: 1 }).toArray(),
    db.find({ type: servingRole }).project({ title: 1, order: 1, groupIds: 1 }).toArray(),
    db.find({ type: group }).project({ membersIds: 1 }).toArray()
  ]);
  const membersOf = new Map(groups.map(item => [ item._id, new Set(item.membersIds || []) ]));
  const rolesOf = personId => roles
    .filter(role => membersOf.get((role.groupIds || [])[0])?.has(personId))
    .sort((a, b) => (a.order - b.order) || a.title.localeCompare(b.title))
    .map(role => role.title);
  return households
    .map(item => ({
      id: item._id,
      household: item.title,
      people: people
        .filter(member => (member.householdIds || [])[0] === item._id)
        .sort((a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName))
        .map(member => ({ name: name(member), servingRoles: rolesOf(member._id) }))
    }))
    .filter(row => row.people.length)
    .sort((a, b) => a.household.localeCompare(b.household));
}

const directorySearch = mcp => ({
  name: 'directory_search',
  title: 'Search the members\' directory (demo data only)',
  description: 'Finds households and people in the members\' directory by name, household or serving role, '
    + 'and says what each person serves in. Shows names only: no addresses, phone numbers or emails. '
    + 'Works only on a site whose data is marked as demo data.',
  inputSchema: {
    query: z.string().max(100).optional(),
    limit: z.number().int().min(1).max(50).optional()
  },
  readOnly: true,
  async handler(_req, input, { user, audit }) {
    await requireMemberAccess(mcp, user, [ memberType(mcp, 'person'), memberType(mcp, 'household') ]);
    const terms = fold(input.query).split(/\s+/).filter(Boolean);
    const rows = (await directoryRows(mcp)).filter(row => {
      const haystack = fold([ row.household, ...row.people.flatMap(item => [ item.name, ...item.servingRoles ]) ].join(' '));
      return terms.every(term => haystack.includes(term));
    });
    const limit = input.limit ?? DEFAULT_LIMIT;
    audit({ docType: 'directory', matches: rows.length });
    return {
      total: rows.length,
      truncated: rows.length > limit,
      households: rows.slice(0, limit).map(({ household, people }) => ({ household, people }))
    };
  }
});

module.exports = { directorySearch };
