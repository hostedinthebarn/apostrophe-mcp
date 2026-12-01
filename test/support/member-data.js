// A small made-up congregation. Nobody here is real.
async function seedMembers(apos) {
  const req = apos.task.getReq();
  const insert = (manager, doc) => manager.insert(req, { ...manager.newInstance(), ...doc });
  const household = (title, extra = {}) => insert(apos.household, { title, ...extra });
  const person = (hh, firstName, lastName, extra = {}) => insert(apos.person, {
    firstName,
    lastName,
    dateOfBirth: '1980-01-01',
    _household: [ { _id: hh._id } ],
    ...extra
  });

  const adams = await household('Adams, Al & Ann', {
    address: { street: '1 Secret Lane', city: 'Testville' },
    homePhone: '555-0101'
  });
  const brown = await household('Brown, Bo');
  const clark = await household('Clark, Cy', { directoryOptOut: true });
  const dunn = await household('Dunn, Di');
  const al = await person(adams, 'Al', 'Adams', { email: 'al@example.test', cellphone: '555-0102' });
  const ann = await person(adams, 'Ann', 'Adams', { preferredName: 'Annie' });
  const ed = await person(adams, 'Ed', 'Adams', { inactiveReason: 'moved' });
  const bo = await person(brown, 'Bo', 'Brown');
  const cy = await person(clark, 'Cy', 'Clark');
  const di = await person(dunn, 'Di', 'Dunn', { status: 'visitor' });

  const group = (title, members) => insert(apos.group, {
    title,
    groupType: 'serving',
    _members: members.map(member => ({ _id: member._id }))
  });
  const role = (group_, roleKey, title, slots, period, order) => insert(apos.servingRole, {
    title, roleKey, slots, period, order, _group: group_ ? [ { _id: group_._id } ] : []
  });
  const songs = await group('Song Leader', [ al, bo, ann ]);
  const greeters = await group('Greeters', [ al, bo ]);
  const communion = await group('Lord\'s Supper', [ cy ]);
  await role(songs, 'songLeader', 'Song Leader', 1, 'weekly', 50);
  await role(greeters, 'greeters', 'Greeters', 2, 'weekly', 70);
  await role(communion, 'communion', 'Lord\'s Supper', 1, 'monthly', 10);
  // Edge cases of real data: a role with the same order as another, a role with
  // no serving group at all, a group with nobody in it, and a person with no household.
  await role(greeters, 'ushers', 'Ushers', 1, 'weekly', 70);
  await role(null, 'nursery', 'Nursery', 1, 'weekly', 80);
  await role(await group('Coffee', []), 'coffee', 'Coffee', 1, 'weekly', 90);
  // Apostrophe stores an empty relationship as an empty list; older or hand-made
  // records may have no field at all, and the tools must cope.
  await apos.doc.db.updateOne({ type: 'serving-role', roleKey: 'nursery' }, { $unset: { groupIds: '' } });
  await apos.doc.db.updateOne({ type: 'group', title: 'Coffee' }, { $unset: { membersIds: '' } });
  await insert(apos.person, { firstName: 'Zed', lastName: 'Zimmer', dateOfBirth: '1990-01-01' });
  // Al is away for the first two Sundays of December 2026.
  await insert(apos.awayDate, { title: 'away', startDate: '2026-12-06', endDate: '2026-12-13', _person: [ { _id: al._id } ] });
  return { adams, brown, clark, dunn, al, ann, ed, bo, cy, di };
}

module.exports = { seedMembers };
