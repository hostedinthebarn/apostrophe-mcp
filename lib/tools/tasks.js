const { z } = require('zod');
const { Refusal } = require('../refusal');
const { pick } = require('../draft');

// The weekly tasks list (ADR 0002, "Weekly tasks, which act directly, since
// ticking isn't publishing").
//
// church-system keeps the list in plain collections, not in Apostrophe
// documents, so there is no draft or published copy and nothing to publish: a
// tick or a new task is saved the way the site's own /tasks screen saves it. What
// protects it is the site's own rule, checked inside the tasks module's `list`,
// `tick`, `untick` and `addOneOff` (office administrators only). So these tools call that
// module with the person's real request, not the contributor-capped one, and
// the site decides. A person it refuses (an editor, a contributor) is refused
// here too. The model supplies only a task id, a title, a day and an owner id;
// the week is always the current one, and the person is always the real signed-in
// user, never one named in the input.
//
// The module is found by the `tasksModule` option, so a site that names it
// differently needs no code change.

// Errors the tasks module throws to say "no, because of what you asked".
const ASKED_WRONG = new Set([ 'invalid', 'notfound', 'conflict' ]);

function translate(error) {
  if (ASKED_WRONG.has(error?.name)) {
    return new Refusal((error.data && error.data.message) || error.message);
  }
  return error;
}

function tasksModule(mcp) {
  const tasks = mcp.apos.modules[mcp.options.tasksModule];
  if (!tasks || typeof tasks.list !== 'function') {
    throw new Refusal('This site has no weekly tasks list.');
  }
  return tasks;
}

async function peopleNames(tasks) {
  const people = await tasks.officePeople();
  return new Map(people.map(person => [ person.id, person.name ]));
}

function tasksTools(mcp) {
  const run = async (user, fn) => {
    try {
      return await fn(tasksModule(mcp), mcp.actingReq(user));
    } catch (error) {
      throw translate(error);
    }
  };

  return [
    {
      name: 'tasks_this_week',
      title: 'This week\'s task list',
      description: 'Lists this week\'s office tasks: what is open, what is done and by whom, who owns each, '
        + 'and when it is due. Also lists the people a task can be given to.',
      inputSchema: {},
      readOnly: true,
      async handler(_req, _input, { user }) {
        return run(user, async (tasks, req) => {
          const week = await tasks.list(req);
          const names = await peopleNames(tasks);
          return {
            weekStart: week.weekStart,
            open: week.items.filter(item => !item.done).length,
            items: week.items.map(item => ({
              id: item.id,
              title: item.title,
              kind: item.kind,
              dueDate: item.dueDate,
              fromLastWeek: item.fromLastWeek,
              owner: item.owner,
              ownerName: item.owner ? (names.get(item.owner) ?? null) : null,
              done: item.done,
              doneBy: item.doneBy,
              doneAt: item.doneAt
            })),
            people: [ ...names ].map(([ id, name ]) => ({ id, name }))
          };
        });
      }
    },
    {
      name: 'task_tick',
      title: 'Tick off a task',
      description: 'Marks one of this week\'s tasks done, under the signed-in person\'s name. '
        + 'Use the id from tasks_this_week. Past weeks cannot be changed.',
      inputSchema: { id: z.string().min(1).max(200) },
      readOnly: false,
      async handler(_req, input, { user, audit }) {
        return run(user, async (tasks, req) => {
          const items = await tasks.tick(req, tasks.currentWeekStart(), input.id);
          audit({ docType: 'task', docId: input.id });
          const item = items.find(entry => entry.id === input.id);
          return {
            id: item.id,
            title: item.title,
            done: item.done,
            doneBy: item.doneBy,
            doneAt: item.doneAt
          };
        });
      }
    },
    {
      // LGC-180: the undo for a mistaken tick, as the /tasks screen offers.
      name: 'task_untick',
      title: 'Untick a task',
      description: 'Marks one of this week\'s tasks not done again, when it was ticked by mistake. '
        + 'Use the id from tasks_this_week. A task the system resolved itself cannot be unticked, '
        + 'and past weeks cannot be changed.',
      inputSchema: { id: z.string().min(1).max(200) },
      readOnly: false,
      async handler(_req, input, { user, audit }) {
        return run(user, async (tasks, req) => {
          if (typeof tasks.untick !== 'function') {
            throw new Refusal('This site\'s task list has no untick.');
          }
          const items = await tasks.untick(req, tasks.currentWeekStart(), input.id);
          audit({ docType: 'task', docId: input.id });
          const item = items.find(entry => entry.id === input.id);
          return {
            id: item.id,
            title: item.title,
            done: item.done,
            doneBy: item.doneBy,
            doneAt: item.doneAt
          };
        });
      }
    },
    {
      name: 'task_add',
      title: 'Add a one-off task',
      description: 'Adds a one-off task to this week\'s list, as the site\'s own "add a task" form does. '
        + 'Give a title; a weekday (such as friday) and an owner id from tasks_this_week are optional.',
      inputSchema: {
        title: z.string().min(1).max(200),
        day: z.string().max(20).optional(),
        owner: z.string().max(200).optional()
      },
      readOnly: false,
      async handler(_req, input, { user, audit }) {
        return run(user, async (tasks, req) => {
          const item = await tasks.addOneOff(req, pick(input, [ 'title', 'day', 'owner' ]));
          audit({ docType: 'task', docId: item.id });
          return {
            id: item.id,
            title: item.title,
            kind: item.kind,
            dueDate: item.dueDate,
            owner: item.owner
          };
        });
      }
    }
  ];
}

module.exports = { tasksTools };
