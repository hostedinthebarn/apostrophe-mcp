// A stand-in for church-system's `tasks` module (modules/tasks/index.js), with
// the same calls the MCP wraps (`list`, `tick`, `untick`, `addOneOff`, `officePeople`,
// `currentWeekStart`), the same office-administrators-only check inside each,
// the same error names, and the same item shape. The week's date maths and the
// storage are simplified: a fixed Monday and one in-memory week.
const WEEKDAYS = [ 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday' ];
const WEEK = '2026-11-30';

module.exports = {
  options: { alias: 'tasks' },
  init(self) {
    self.items = [
      { id: `${WEEK}:template:build-bulletin`, title: 'Build the bulletin', kind: 'template', owner: null, dueDate: '2026-12-04', fromLastWeek: false, sourceKey: null, done: false, doneBy: null, doneAt: null, resolvedBySystem: false },
      { id: `${WEEK}:template:check-events`, title: 'Check the coming week\'s events', kind: 'template', owner: null, dueDate: '2026-12-02', fromLastWeek: true, sourceKey: null, done: false, doneBy: null, doneAt: null, resolvedBySystem: false }
    ];
    self.people = [ { id: 'person-1', name: 'Pat Office', email: 'pat@example.test', reminders: true } ];
    // What a hand-written change to the week would do to "the week changed".
    self.conflictOnNextTick = false;
  },
  methods(self) {
    const forbid = req => {
      if (!self.apos.permission.isAdmin(req)) {
        throw self.apos.error('forbidden');
      }
    };
    return {
      currentWeekStart: () => WEEK,
      async officePeople() {
        return self.people;
      },
      async list(req) {
        forbid(req);
        return { weekStart: WEEK, items: self.items };
      },
      async tick(req, weekStart, id) {
        forbid(req);
        if (weekStart !== WEEK) {
          throw self.apos.error('invalid', 'Only this week\'s list can be changed. Past weeks are a record.');
        }
        if (self.conflictOnNextTick) {
          self.conflictOnNextTick = false;
          throw self.apos.error('conflict', 'The list changed while you were working. Try again.');
        }
        if (!self.items.some(item => item.id === id)) {
          throw self.apos.error('notfound', 'No such task.');
        }
        self.items = self.items.map(item => (item.id === id
          ? { ...item, done: true, doneBy: req.user.title, doneAt: new Date().toISOString() }
          : item));
        return self.items;
      },
      // As church-system's: done comes off and so do who and when; a task the
      // system resolved can't be unticked (its RangeError becomes 'invalid').
      async untick(req, weekStart, id) {
        forbid(req);
        if (weekStart !== WEEK) {
          throw self.apos.error('invalid', 'Only this week\'s list can be changed. Past weeks are a record.');
        }
        const found = self.items.find(item => item.id === id);
        if (!found) {
          throw self.apos.error('notfound', 'No such task.');
        }
        if (found.resolvedBySystem) {
          throw self.apos.error('invalid', 'The system resolved this task, so it can\'t be unticked.');
        }
        self.items = self.items.map(item => (item.id === id
          ? { ...item, done: false, doneBy: null, doneAt: null }
          : item));
        return self.items;
      },
      async addOneOff(req, fields) {
        forbid(req);
        const title = typeof fields.title === 'string' ? fields.title.trim() : '';
        if (!title) {
          throw self.apos.error('invalid', 'Give the task a title.');
        }
        const day = fields.day ? String(fields.day).toLowerCase() : null;
        if (day && !WEEKDAYS.includes(day)) {
          throw self.apos.error('invalid', 'That is not a day of the week.');
        }
        const owner = typeof fields.owner === 'string' && fields.owner ? fields.owner : null;
        if (owner && !self.people.some(person => person.id === owner)) {
          throw self.apos.error('invalid', 'An owner has to be someone in the office.');
        }
        const item = { id: `${WEEK}:one-off:${self.items.length}`, title, kind: 'one-off', owner, dueDate: day ? '2026-12-05' : null, fromLastWeek: false, sourceKey: null, done: false, doneBy: null, doneAt: null, resolvedBySystem: false };
        self.items = [ ...self.items, item ];
        return item;
      }
    };
  }
};
