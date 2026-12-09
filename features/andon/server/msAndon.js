// Digital Andon - MS-02 / MS-03 backend: technicians on shift, the andon hooks (raise / resolve / reopen), technician shift
// assignments, the andon alerts, the all-andons popup of the Plant manager and the supervisor, the andon summary.
// Moved verbatim from server/msFeatures.js (v2.6.72); the MS hub registers these routes at the place they always had.
const crypto = require('crypto');
const { priorityLevel } = require('../../../server/priority'); // v2.6.72: the technician's red alert (critical = P1)
const ctx = require('../../../server/msContext');
const { R2, pj, localDate, localHHMM, isoNow, truthy, lineMatch } = require('../../../server/platform/msUtil');
const { dtDuration } = require('../../downtime/server/msDowntime');
// v2.7.1 (pile Q2-317-A; port of QLean v2.6.74): a Plant manager / CI lead is limited to his assigned plants and lines
// (scope.inAssignment with managers); floor roles are already limited by scopedDb, Admin roles see all.
const managerCovers = (u, a) => require('../../../server/scope').inAssignment(u, { site: a.site, line: a.line }, { managers: true });
const D = () => ctx.db;

// ---------------------------------------------------------------- shifts and technicians (MS-02)
// shift number (1..n) of a moment by the plant schedule; 0 = outside every scheduled shift
function shiftNoAt(ms) {
  const plan = ctx.planAt(ms, ctx.shiftPlans());
  if (!ctx.inScheduledShift(ms, plan)) return 0;
  const perDay = Math.max(1, Math.round(86400000 / plan.durMs));
  const mid = new Date(ms); mid.setHours(0, 0, 0, 0);
  let best = 0;
  for (const back of [1, 0]) { // the shift containing ms may have started on the previous date
    const base = new Date(mid); base.setDate(base.getDate() - back); base.setHours(plan.startH, plan.startM, 0, 0);
    const off = ms - base.getTime();
    if (off >= 0) best = (Math.floor(off / plan.durMs) % perDay) + 1;
  }
  return best;
}
function technicians() {
  return D().prepare("SELECT username, name, site, lines, plants, products FROM users WHERE role = 'Maintenance Technician' AND COALESCE(active, 1) = 1").all();
}
function techCovers(u, site, line) {
  const A = require('../../../server/scope').assignmentOf({ role: u.role || 'Maintenance Technician', site: u.site, plants: pj(u.plants), lines: pj(u.lines), products: pj(u.products) });
  if (A.sites && site && !A.sites.includes(site)) return false;
  if (A.lines && line && !A.lines.some(l => lineMatch(l, line))) return false;
  return true;
}
// technicians of the line who are on shift at ms: assigned to the line (profile) and, when they have shift assignments
// for the line, assigned to the shift running then (no assignment rows = every shift; shift_no 0 = every shift)
function techsOnShift(site, line, ms) {
  const no = shiftNoAt(ms);
  const rows = D().prepare('SELECT username, site, line, shift_no FROM tech_shift_assignments').all();
  return technicians().filter(u => {
    if (!techCovers(u, site, line)) return false;
    const mine = rows.filter(r => r.username === u.username && (!r.site || r.site === site) && (!r.line || lineMatch(r.line, line)));
    if (!mine.length) return no !== 0 || true;
    return mine.some(r => r.shift_no === 0 || r.shift_no === no);
  });
}
// the plant has technicians configured at all (otherwise the "no technician on shift" rule is not applicable)
function plantHasTechnicians(site) { return technicians().some(u => techCovers(u, site, null)); }
// v2.6.48 (F-006 T1): the downtime of a line-stopping andon carries the shift of the andon time in the plant's zone (was 'A')
function andonShiftLabel(site, ms) {
  let sh = 0; try { sh = require('../../site-time/server/msTime').siteWallShiftMin(site, ms); } catch (e) { sh = 0; }
  try { return ctx.shiftLabelAtWall ? ctx.shiftLabelAtWall(ms + sh * 60000) : 'Off-shift'; } catch (e) { return 'Off-shift'; }
}
function noTechOnShift(site, line, ms) {
  if (!plantHasTechnicians(site)) return false;
  return techsOnShift(site, line, ms).length === 0;
}
// QN-P2-ANDON (ruling MS 5, 2026-10-26: "No technician on shift: nobody else may fix it (no plant-wide fallback)"):
// never grants rights; only a technician on shift for the andon's line may act. Export and signature kept.
function plantTechMayAct(user, andon) { // eslint-disable-line no-unused-vars
  return false;
}

// ---------------------------------------------------------------- andon hooks (MS-02, MS-03)
function runningProduct(site, line) {
  try {
    const rows = D().prepare("SELECT product, line FROM production_logs WHERE (site = ? OR site IS NULL OR site = '') AND work_order != 'MISSED-WINDOW' ORDER BY date DESC, id DESC LIMIT 50").all(site || null);
    const hit = rows.find(r => lineMatch(r.line, line));
    return hit ? hit.product : null;
  } catch (e) { return null; }
}
function onAndonRaised(andon, opts) {
  const ms = Date.parse(andon.raised_at);
  const out = { line_stopped: false, no_technician: false };
  const prod = (opts && opts.product) || runningProduct(andon.site, andon.line);
  D().prepare('UPDATE andons SET line_stopped = ?, product = ? WHERE andon_id = ?').run(opts && opts.line_stopped ? 1 : 0, prod || null, andon.andon_id);
  if (opts && opts.line_stopped) {
    const reason = andon.anomaly ? `${andon.category} / ${andon.anomaly}` : andon.category;
    const eventId = `DT-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    D().prepare(`INSERT INTO downtime_events (event_id, date, shift, line, workstation, work_order, reason_code, start_time, end_time, duration_min, planned_unplanned, waste_category, action_taken, verified_cause, site, product, source, andon_id, is_open, started_at)
      VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, 0, 'Unplanned', 'Waiting', ?, 'No', ?, ?, 'andon', ?, 1, ?)`)
      .run(eventId, localDate(ms), andonShiftLabel(andon.site, ms), andon.line, andon.workstation || 'General', reason, localHHMM(ms), localHHMM(ms), `Line stopped by andon ${andon.andon_id}`, andon.site, prod || null, andon.andon_id, andon.raised_at);
    ctx.logAudit('downtime_events', eventId, 'CREATE', andon.operator_id, null, { source: 'andon', andon_id: andon.andon_id, reason_code: reason });
    out.line_stopped = true; out.downtime_id = eventId;
  }
  if (noTechOnShift(andon.site, andon.line, ms)) {
    const upd = D().prepare("UPDATE andons SET status = 'Escalated', escalation_level = 2, no_tech_on_shift = 1 WHERE andon_id = ? AND status = 'Raised'").run(andon.andon_id);
    if (upd.changes) {
      const txt = `Andon ${andon.andon_id} [${andon.priority}] raised on ${andon.line} with no technician on shift; escalated to level 2 (supervisor) at once.`;
      ctx.andonEscalationEvent(andon, 'AndonNoTechnician', andon.raised_at, ms, txt);
      ctx.andonEscalationEvent(andon, 'AndonSLAMissed', andon.raised_at, ms, `Andon ${andon.andon_id}: no technician on shift, response missed from the start.`);
      ctx.logAudit('andons', andon.andon_id, 'ESCALATE', 'SYSTEM', andon, { ...andon, status: 'Escalated', escalation_level: 2, no_tech_on_shift: 1 });
      out.no_technician = true;
    }
  }
  return out;
}
function onAndonResolved(andon, resolvedIso) {
  const row = D().prepare("SELECT * FROM downtime_events WHERE source = 'andon' AND andon_id = ?").get(andon.andon_id);
  if (!row) return;
  const ms = Date.parse(resolvedIso);
  D().prepare('UPDATE downtime_events SET is_open = 0, ended_at = ?, end_time = ?, duration_min = ? WHERE id = ?').run(resolvedIso, localHHMM(ms), dtDuration(row.started_at, ms), row.id);
}
function onAndonReopened(andon) { // validator proposal: one stop, one record; the time until the reject counts as downtime
  D().prepare("UPDATE downtime_events SET is_open = 1, ended_at = NULL WHERE source = 'andon' AND andon_id = ?").run(andon.andon_id);
}

function register(app) {
  const { requireAuth, forbidSystemAdmin, scopedDb } = ctx;
  const ADMIN = ['Admin', 'System Administrator'];

  // MS-02: technician shift assignments (admin only)
  app.get('/api/config/tech-shifts', requireAuth, (req, res) => {
    if (!req.user || !(ADMIN.includes(req.user.role) || req.user.role === 'Supervisor' || req.user.role === 'Plant Manager')) return res.status(403).json({ error: 'Forbidden: technician shift assignments are read by the admin, supervisors and plant managers.' });
    res.json(D().prepare('SELECT id, username, site, line, shift_no, created_by, created_at FROM tech_shift_assignments ORDER BY username, shift_no').all());
  });
  app.post('/api/config/tech-shifts', requireAuth, (req, res) => {
    if (!req.user || !ADMIN.includes(req.user.role)) return res.status(403).json({ error: 'Forbidden: only the admin assigns technicians to lines and shifts.' });
    const { username, site, line, shift_no } = req.body || {};
    if (typeof username !== 'string' || !username.trim()) return res.status(400).json({ error: 'Validation Error: username is required.' });
    const n = Number(shift_no === undefined || shift_no === '' ? 0 : shift_no);
    if (!Number.isInteger(n) || n < 0 || n > 24) return res.status(400).json({ error: 'Validation Error: shift_no must be a whole number (0 = every shift).' });
    for (const v of [site, line]) if (v !== undefined && v !== null && (typeof v !== 'string' || v.length > 100)) return res.status(400).json({ error: 'Validation Error: site and line must be text of at most 100 characters.' });
    const u = D().prepare("SELECT username FROM users WHERE username = ? AND role IN ('Maintenance Technician', 'Supervisor', 'Machine Operator')").get(username.trim()); // v2.6.47 (test 320): operators get shifts too
    if (!u) return res.status(400).json({ error: 'Validation Error: unknown technician, supervisor or machine operator.' });
    D().prepare('INSERT OR IGNORE INTO tech_shift_assignments (username, site, line, shift_no, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(u.username, site || '', line || '', n, req.user.username, isoNow());
    ctx.logAudit('tech_shift_assignments', u.username, 'CREATE', req.user.username, null, { username: u.username, site, line, shift_no: n });
    res.status(201).json({ success: true });
  });
  app.delete('/api/config/tech-shifts/:id', requireAuth, (req, res) => {
    if (!req.user || !ADMIN.includes(req.user.role)) return res.status(403).json({ error: 'Forbidden: only the admin assigns technicians to lines and shifts.' });
    const r = D().prepare('DELETE FROM tech_shift_assignments WHERE id = ?').run(Number(req.params.id) || 0);
    if (!r.changes) return res.status(404).json({ error: 'Assignment not found.' });
    ctx.logAudit('tech_shift_assignments', req.params.id, 'DELETE', req.user.username, null, null);
    res.json({ success: true });
  });

  // MS-02: the alerts of the caller, derived from the OPEN andons (so a logon sees them too) and recorded in the delivery log
  app.get('/api/andons/alerts', requireAuth, forbidSystemAdmin, (req, res) => {
    const SD = scopedDb(req, res); if (!SD) return;
    ctx.sweepAndonSla();
    const u = req.user; const now = Date.now();
    const rows = SD.prepare("SELECT * FROM andons WHERE status IN ('Raised','Escalated') OR (status IN ('Acknowledged','In Progress') AND acknowledged_at > ?) ORDER BY raised_at ASC").all(new Date(now - 15 * 60000).toISOString());
    const alerts = [];
    const seen = ctx.andonSeenMap();
    const record = (a, kind) => {
      const cycle = Number(a.reopened_count) || 0;
      const had = D().prepare('SELECT delivered_at FROM andon_alert_deliveries WHERE andon_id = ? AND username = ? AND cycle = ? AND kind = ?').get(a.andon_id, u.username, cycle, kind);
      if (had) return { delivered_at: had.delivered_at, first: false };
      const at = new Date(now).toISOString();
      D().prepare('INSERT OR IGNORE INTO andon_alert_deliveries (andon_id, username, cycle, kind, delivered_at) VALUES (?, ?, ?, ?, ?)').run(a.andon_id, u.username, cycle, kind, at);
      return { delivered_at: at, first: true };
    };
    const lineWord = a => String(a.line).split(' - ')[0];
    const pr = a => (String(a.priority).match(/^P[1-4]/) || [a.priority])[0];
    for (const a of rows) {
      const base = { andon_id: a.andon_id, site: a.site, line: a.line, priority: a.priority, status: a.status, escalation_level: a.escalation_level, raised_at: a.raised_at, no_technician_on_shift: !!Number(a.no_tech_on_shift) };
      if (u.role === 'Maintenance Technician') {
        // QN-P2-ANDON: active alert exactly when he is on shift for the line (= when PATCH status lets him act on a
        // no-technician andon); no plant-wide fallback (plantTechMayAct never grants)
        const on = techsOnShift(a.site, a.line, now).some(t => t.username === u.username);
        if (a.status === 'Acknowledged' || a.status === 'In Progress') {
          if (on) alerts.push({ ...base, kind: 'acknowledged', banner: null, tone: false, acknowledged_by: a.acknowledged_by, acknowledged_at: a.acknowledged_at, note: `Acknowledged by ${a.acknowledged_by} ${localHHMM(Date.parse(a.acknowledged_at))}` });
        } else if (on) {
          const d = record(a, 'raise');
          alerts.push({ ...base, kind: 'raise', banner: `New andon: ${lineWord(a)} - ${pr(a)}`, tone: true, repeat_seconds: 30, delivered_at: d.delivered_at, first_delivery: d.first });
        } else {
          alerts.push({ ...base, kind: 'info', banner: null, tone: false, read_only: true, note: 'Outside your shift: information only.' });
        }
      } else if (a.status === 'Acknowledged' || a.status === 'In Progress') {
        continue;
      } else if (u.role === 'Supervisor' && Number(a.escalation_level) >= 2) {
        const mine = (seen.get(a.andon_id + '|' + (Number(a.reopened_count) || 0)) || []).some(x => x.username === u.username);
        if (!mine) {
          const d = record(a, 'escalation');
          alerts.push({ ...base, kind: 'escalation', banner: `Escalated andon: ${lineWord(a)} - ${pr(a)}${base.no_technician_on_shift ? ' - no technician on shift' : ''}`, tone: true, repeat_seconds: 30, delivered_at: d.delivered_at, first_delivery: d.first, red_ring: true });
        }
      } else if (u.role === 'Plant Manager' && Number(a.escalation_level) >= 3 && managerCovers(u, a)) {
        // v2.7.1 (pile Q2-317-A): a level-3 alert reaches only the Plant manager whose assigned plants/lines cover the andon
        const d = record(a, 'level3');
        alerts.push({ ...base, kind: 'level3', banner: `Level 3 andon: ${lineWord(a)} - ${pr(a)}`, tone: true, repeat_seconds: 30, delivered_at: d.delivered_at, first_delivery: d.first });
      } else if (u.role === 'Machine Operator' && a.operator_id === u.username && Number(a.no_tech_on_shift)) {
        alerts.push({ ...base, kind: 'notice', banner: 'No technician on shift - supervisor informed', tone: false });
      }
    }
    // v2.6.72 (user order 2026-11-09 ~16:20): the technician gets NO popups or banners, only ONE red alert on every page while
    // a CRITICAL (P1) andon in his scope is still not replied to (Raised / Escalated) and its response SLA has passed. The
    // due time is the same as sla_due_at of GET /api/andons (clock start = raise or last reject, + the andon's SLA minutes).
    let red_alert = [];
    if (u.role === 'Maintenance Technician') {
      red_alert = rows.filter(a => (a.status === 'Raised' || a.status === 'Escalated') && priorityLevel(a.priority) === 1).map(a => {
        const slaMin = Number(a.sla_minutes) > 0 ? Number(a.sla_minutes) : ctx.andonSlaForPriority(a.priority);
        const dueMs = ctx.andonClockStartMs(a) + slaMin * 60000;
        return { andon_id: a.andon_id, site: a.site, line: a.line, workstation: a.workstation, priority: a.priority, status: a.status, raised_at: a.raised_at,
          sla_minutes: slaMin, sla_due_at: new Date(dueMs).toISOString(), overdue_minutes: Math.floor((now - dueMs) / 60000), _due: dueMs };
      }).filter(x => now > x._due).sort((x, y) => x._due - y._due).map(({ _due, ...x }) => x);
    }
    res.json({ server_time: new Date(now).toISOString(), tone_repeat_seconds: 30, alerts, red_alert });
  });
  // v2.6.21 (F-001): the Plant manager's and the supervisor's ONE popup of all active andons and its single "I have seen all" receipt.
  // Active = Raised, Escalated, Acknowledged or In Progress inside the manager's scope. The receipt (table andon_pm_seen,
  // one row per andon, manager and raise cycle) is read-only like the supervisor's Seen: no status, SLA or escalation change.
  const PM_ACTIVE = "status IN ('Raised','Escalated','Acknowledged','In Progress')";
  const pmOnly = (req, res) => {
    if (!req.user || !['Plant Manager', 'Supervisor'].includes(req.user.role)) { res.status(403).json({ error: `Forbidden: the all-andons popup belongs to the Plant manager and the supervisor; your role ${req.user ? req.user.role : 'unknown'} cannot use it.` }); return false; }
    return true;
  };
  const pmRows = (SD, user) => {
    const mine = new Set(D().prepare('SELECT andon_id, cycle FROM andon_pm_seen WHERE username = ?').all(user.username).map(r => r.andon_id + '|' + (Number(r.cycle) || 0)));
    const rank = a => (/^P1/i.test(a.priority) || /^critical$/i.test(a.priority)) ? 1 : (/^P2/i.test(a.priority) || /^high$/i.test(a.priority)) ? 2 : 3;
    return SD.prepare(`SELECT andon_id, site, line, workstation, category, anomaly, priority, status, escalation_level, raised_at, reopened_count FROM andons WHERE ${PM_ACTIVE} ORDER BY raised_at DESC`).all()
      .filter(a => managerCovers(user, a))
      .map(a => ({ ...a, seen: mine.has(a.andon_id + '|' + (Number(a.reopened_count) || 0)) }))
      .sort((x, y) => rank(x) - rank(y));
  };
  app.get('/api/andons/popup-summary', requireAuth, forbidSystemAdmin, (req, res) => {
    if (!pmOnly(req, res)) return;
    const SD = scopedDb(req, res); if (!SD) return;
    ctx.sweepAndonSla();
    const andons = pmRows(SD, req.user);
    res.json({ server_time: isoNow(), total: andons.length, unseen: andons.filter(a => !a.seen).length, andons });
  });
  app.post('/api/andons/seen-all', requireAuth, forbidSystemAdmin, (req, res) => {
    if (!pmOnly(req, res)) return;
    const ids = req.body && req.body.andon_ids;
    if (ids !== undefined && (!Array.isArray(ids) || ids.length > 500 || ids.some(x => typeof x !== 'string' || !x || x.length > 64))) return res.status(400).json({ error: 'Validation Error: andon_ids must be a list of up to 500 andon ids.' });
    const SD = scopedDb(req, res); if (!SD) return;
    ctx.sweepAndonSla();
    const want = ids === undefined ? null : new Set(ids);
    const at = isoNow();
    let count = 0;
    for (const a of pmRows(SD, req.user)) {
      if (a.seen || (want && !want.has(a.andon_id))) continue;
      const r = D().prepare('INSERT OR IGNORE INTO andon_pm_seen (andon_id, username, cycle, seen_at) VALUES (?, ?, ?, ?)').run(a.andon_id, req.user.username, Number(a.reopened_count) || 0, at);
      if (req.user.role === 'Supervisor' && (a.status === 'Escalated' || (Number(a.escalation_level) > 1 && ['Raised', 'Acknowledged', 'In Progress'].includes(a.status)))) {
        // the supervisor's existing read-only Seen receipt of an escalated andon (same table and meaning as POST /api/andons/:id/seen)
        D().prepare('INSERT OR IGNORE INTO andon_seen_receipts (andon_id, username, cycle, escalation_level, seen_at) VALUES (?, ?, ?, ?, ?)').run(a.andon_id, req.user.username, Number(a.reopened_count) || 0, Number(a.escalation_level) || 2, at);
      }
      if (r.changes) { count++; ctx.logAudit('andon_pm_seen', a.andon_id, 'SEEN', req.user.username, null, { andon_id: a.andon_id, seen_at: at }); }
    }
    const andons = pmRows(SD, req.user);
    res.json({ success: true, count, seen_at: at, response: false, total: andons.length, unseen: andons.filter(a => !a.seen).length, andons });
  });
  app.get('/api/andons/:id/alert-log', requireAuth, forbidSystemAdmin, (req, res) => {
    if (!req.user || !['Supervisor', 'Plant Manager', 'Admin', 'Maintenance Technician', 'Continuous Improvement Lead'].includes(req.user.role)) return res.status(403).json({ error: 'Forbidden: the alert delivery log is read by technicians, supervisors, managers and the admin.' });
    const SD = scopedDb(req, res); if (!SD) return;
    const a = SD.prepare('SELECT andon_id FROM andons WHERE andon_id = ?').get(req.params.id);
    if (!a) return res.status(403).json({ error: ctx.ANDON_NOT_YOURS });
    res.json(D().prepare('SELECT andon_id, username, kind, cycle, delivered_at FROM andon_alert_deliveries WHERE andon_id = ? ORDER BY delivered_at ASC, id ASC').all(req.params.id));
  });

  // MS-03: andon and downtime summaries (same definitions, filters)
  app.get('/api/andons/summary', requireAuth, forbidSystemAdmin, (req, res) => {
    const SD = scopedDb(req, res); if (!SD) return;
    const lineStop = truthy(req.query.line_stop);
    const rows = SD.prepare('SELECT * FROM andons' + (lineStop ? ' WHERE line_stopped = 1' : '')).all();
    // v2.6.3 (test 383 step 4358): the same basis as the Executive Cockpit / loss tree (reliabilityFigures): both times are
    // counted from the FIRST raise (a reopen clock restart is not used), MTTA = first acknowledge - raise, MTTR = the
    // accepted (Closed) resolution's resolved_at - raise; a negative difference is never counted.
    const ack = [], resv = [];
    const mins = (from, to) => { const f = Date.parse(from), q = Date.parse(to); return Number.isFinite(f) && Number.isFinite(q) && q >= f ? (q - f) / 60000 : null; };
    for (const a of rows) {
      const k = mins(a.raised_at, a.first_acknowledged_at || a.acknowledged_at);
      if (k !== null) ack.push(k);
      if (a.status === 'Closed' || a.closed_at) { const r = mins(a.raised_at, a.resolved_at); if (r !== null) resv.push(r); }
    }
    const avg = x => x.length ? R2(x.reduce((s, y) => s + y, 0) / x.length) : null;
    let sla = {}; try { sla = ctx.andonSlaStats ? ctx.andonSlaStats(rows) : {}; } catch (e) { sla = {}; } // v2.6.47 (test 317)
    // AQ-10 (test 499 step 5304): the same reopen and priority split as the Executive Cockpit reliability block
    const tally = v => { const o = {}; for (const k of v) { const m = /^P([1-4])/.exec(String(k || '')); const key = m ? 'P' + m[1] : 'unknown'; o[key] = (o[key] || 0) + 1; } return o; };
    const split = { andons_reopened: rows.filter(x => Number(x.reopened_count) > 0).length, reopens_total: rows.reduce((t, x) => t + (Number(x.reopened_count) || 0), 0),
      by_final_priority: tally(rows.map(x => x.priority)), by_initial_priority: tally(rows.map(x => x.initial_priority || x.priority)) };
    res.json({ line_stop: lineStop, count: rows.length, acknowledged: ack.length, resolved: resv.length, mtta_min: avg(ack), mttr_min: avg(resv), ...sla, ...split });
  });
}

module.exports = { register, shiftNoAt, techsOnShift, noTechOnShift, plantTechMayAct, runningProduct, onAndonRaised, onAndonResolved, onAndonReopened };
