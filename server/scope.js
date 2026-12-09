// STUB of server/scope (same names; fixed rule: plants = sites, lines 'All' or empty = every line).
function assignmentOf(u) {
  const plants = u && u.plants && u.plants.length ? u.plants : (u && u.site ? [u.site] : null);
  const lines = !u || !u.lines || !u.lines.length || u.lines.includes('All') ? null : u.lines;
  return { sites: plants, lines };
}
function inAssignment(u, { site, line } = {}) {
  const A = assignmentOf(u || {});
  if (A.sites && site && !A.sites.includes(site)) return false;
  if (A.lines && line && !A.lines.includes(line)) return false;
  return true;
}
module.exports = { assignmentOf, inAssignment, scopedDb: () => require('./msContext').db };
