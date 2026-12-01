const { Refusal } = require('./refusal');

// Member data, demo only (ADR 0002 point 6: two locks).
//
// Lock 1 is the option `memberTools`: off, the member tools are not registered
// and so are not in the tool list at all. Lock 2 is this file: every call checks
// that the site's data is marked as demo data, and refuses if it is not, so a
// site that later gets real members and forgets the first switch is still safe.
//
// "Marked as demo data" is the site's own switch, found by option:
//   `demoCheck`   a function (apos) => boolean, if the site wants its own rule;
//   `demoModule`  otherwise the module (church-system's `church-demo`) whose
//                 `enabled()` says so. A site with no such module is not demo.
async function isDemo(mcp) {
  const { demoCheck, demoModule } = mcp.options;
  if (demoCheck) {
    return (await demoCheck(mcp.apos)) === true;
  }
  const module = mcp.apos.modules[demoModule];
  return typeof module?.enabled === 'function' && module.enabled() === true;
}

// Called first by every member tool. Throws a Refusal unless the site is demo
// data, and unless the person's role is one the site allows member tools for
// (option `memberRoles`, church-system's office administrators). The reads and
// writes themselves then go through the site's managers with the person's
// real-role req (Gary, 2026-12-01), never the database directly.
async function requireMemberAccess(mcp, user) {
  if (!await isDemo(mcp)) {
    throw new Refusal('The member tools work only on demo data, and this site\'s data is not marked as demo.');
  }
  if (!mcp.options.memberRoles.includes(user.role)) {
    throw new Refusal('The site does not let you see member records.');
  }
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

// The month after "now" as YYYY-MM, in the site's time zone (option `timeZone`;
// when it is not set, the server's own).
function nextMonth(now, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit' })
    .formatToParts(now);
  const year = Number(parts.find(part => part.type === 'year').value);
  const month = Number(parts.find(part => part.type === 'month').value);
  return month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, '0')}`;
}

function monthFor(mcp, requested) {
  if (requested) {
    return requested;
  }
  const now = mcp.options.now ? mcp.options.now() : new Date();
  return nextMonth(now, mcp.options.timeZone ?? undefined);
}

function memberType(mcp, key) {
  return mcp.options.members[key];
}

module.exports = { isDemo, requireMemberAccess, MONTH, nextMonth, monthFor, memberType };
