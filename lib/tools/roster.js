const { z } = require('zod');
const { Refusal } = require('../refusal');
const { saveDraft } = require('../draft');
const { requireMemberAccess, monthFor, MONTH, memberType } = require('../members');

// The servers roster (church-system's `roster` module and `roster-logic`).
//
// Both tools read through the roster module's own methods (`rolesAndNames`,
// `awayFor`, `history`), so who is eligible for a role, who is away and who
// served when are the site's rules, not ours; the rotation and the checks are
// roster-logic's `suggestRoster` and `checkRoster`, loaded from the package named
// by the option `rosterLogic`.
//
// roster_draft_next_month saves a roster in the site's own "draft" state through
// `saveDraft` (fields copied from an allowlist; the model never supplies a
// document). It uses the person's real-role req, because church-system's roster
// type is admin-edit and the capped req could not write it without widening
// `editRole` (Gary, 2026-12-01: no church-system permission changes; the tools are
// admin-only and demo-only). So the draft-only guarantee is the tool's own: it
// fixes `status: 'draft'` itself and never calls a publish. Publishing, which also
// emails the congregation, stays a button in the roster screen.

const monthInput = { month: z.string().regex(MONTH).optional() };

function rosterModule(mcp) {
  const roster = mcp.apos.modules[memberType(mcp, 'roster')];
  if (!roster || typeof roster.rolesAndNames !== 'function') {
    throw new Refusal('This site has no servers roster.');
  }
  return roster;
}

async function state(mcp, req, roster, month) {
  const logic = await import(mcp.options.rosterLogic);
  const { roles, names } = await roster.rolesAndNames();
  const away = await roster.awayFor(month);
  // Through the roster manager, so the site's permissions and hooks run.
  const doc = await roster.find(req, { month }).toObject();
  return { logic, roles, names, away, doc, history: () => roster.history(month) };
}

function describe(logic, { month, roles, names, assignments, away }) {
  return {
    layout: logic.layoutRoster({ month, roles, assignments, names }),
    problems: logic.checkRoster({ month, roles, assignments, away: away.sundays, names })
      .map(({ type, role, date, message }) => ({ type, role, date, message }))
  };
}

const rosterDraftNextMonth = mcp => ({
  name: 'roster_draft_next_month',
  title: 'Draft next month\'s servers roster (demo data only)',
  description: 'Suggests next month\'s servers roster by the site\'s rotation (who has gone longest since serving, '
    + 'skipping people who are away) and saves it as a DRAFT roster. It is never published, and nobody is emailed: '
    + 'an administrator checks it on the roster screen and publishes it there. Refuses if that month already has '
    + 'a roster. Works only on a site whose data is marked as demo data.',
  inputSchema: monthInput,
  readOnly: false,
  async handler(_req, input, { user, audit }) {
    await requireMemberAccess(mcp, user);
    const req = mcp.actingReq(user);
    const roster = rosterModule(mcp);
    const month = monthFor(mcp, input.month);
    const found = await state(mcp, req, roster, month);
    if (found.doc) {
      throw new Refusal(`There is already a ${found.doc.status} roster for ${month}. Adjust it on the roster screen.`);
    }
    const { assignments } = found.logic.suggestRoster({
      month,
      roles: found.roles,
      away: found.away.sundays,
      history: await found.history()
    });
    const saved = await saveDraft(req, roster, {
      // The title is only a starting value: the roster type sets its own on save.
      fields: { title: month, month, status: 'draft', assignments },
      allowed: [ 'title', 'month', 'status', 'assignments' ]
    });
    audit({ docId: saved.aposDocId, docType: saved.type, month });
    return {
      month,
      status: saved.status,
      aposDocId: saved.aposDocId,
      filled: assignments.filter(entry => entry.person).length,
      empty: assignments.filter(entry => !entry.person).length,
      ...describe(found.logic, { month, roles: found.roles, names: found.names, assignments, away: found.away })
    };
  }
});

const rosterGaps = mcp => ({
  name: 'roster_gaps',
  title: 'Gaps and problems in a month\'s roster (demo data only)',
  description: 'Lists what is wrong in a month\'s servers roster: empty slots, people marked away, people down '
    + 'twice or in two roles on one Sunday. Looks at the saved roster for that month, or at the suggested one if '
    + 'none is saved yet. Changes nothing. Works only on a site whose data is marked as demo data.',
  inputSchema: monthInput,
  readOnly: true,
  async handler(_req, input, { user }) {
    await requireMemberAccess(mcp, user);
    const req = mcp.actingReq(user);
    const roster = rosterModule(mcp);
    const month = monthFor(mcp, input.month);
    const found = await state(mcp, req, roster, month);
    const saved = Boolean(found.doc);
    const assignments = saved
      ? (found.doc.assignments || [])
      : found.logic.suggestRoster({
        month,
        roles: found.roles,
        away: found.away.sundays,
        history: await found.history()
      }).assignments;
    const { problems } = describe(found.logic, { month, roles: found.roles, names: found.names, assignments, away: found.away });
    return {
      month,
      source: saved ? `saved ${found.doc.status} roster` : 'suggested (nothing saved yet)',
      count: problems.length,
      gaps: problems
    };
  }
});

module.exports = { rosterDraftNextMonth, rosterGaps };
