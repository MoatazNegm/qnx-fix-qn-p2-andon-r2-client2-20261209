// Digital Andon - backend module of the feature.
// Feature folder: features/andon (ui = Digital Andon floor page, raise/acknowledge dialogs, andon settings).
// Moved verbatim from the former single server/index.js (v2.6.72, lines 575-1005, 3995-4009, 5534-5591).
// register(app) adds the routes; server/index.js calls it at the place these routes always had in the route order.
const crypto = require('crypto');
const db = require('../../../server/db');
const { masterDb } = require('../../../server/db');
const { PRIORITY_LABELS, priorityHasLabel, priorityLevel } = require('../../../server/priority');
const { requireAuth, requireRole } = require('../../../server/auth');
const { inAssignment, scopedDb } = require('../../../server/scope');
const ms = require('../../../server/msFeatures');
const { SETTINGS_ADMIN_ROLES } = require('../../storage/server');
const { auditSnapshot, logAudit } = require('../../../server/platform/audit');
const { forbidSystemAdmin } = require('../../../server/platform/guards');
const { inScheduledShift, planAt, shiftPlans } = require('../../../server/platform/shifts');
const { badText, refuseNotText } = require('../../../server/platform/validation');

// --------------------------------------------------------------------------
// 1. PAGE 1: DIGITAL ANDON & LIVE FLOOR VIEW
// --------------------------------------------------------------------------
// v2.4.8: server-side Andon SLA. An andon still Raised (no response) after the SLA minutes becomes Escalated (level 2) once,
// with exactly one AndonSLAMissed event stamped at the due time. The clock restarts at the latest reopen.
function andonSlaMinutes() {
  try {
    const r = db.prepare("SELECT value FROM system_settings WHERE key = 'andon_sla_minutes'").get();
    const v = Number(r && r.value);
    return Number.isFinite(v) && v > 0 ? v : 5;
  } catch (e) { return 5; }
}
// v2.4.68 (platform test 317, MS-01, user rulings 1-3): response SLA per priority (settings andon_sla_p1/p2/p3_minutes,
// admin only, P1 < P2 < P3) and the further period to level 3 (andon_escalation_l3_minutes, counted from the level-2 time).
// A priority without its own SLA (P4, or a setting never entered) uses the general andon_sla_minutes.
const ANDON_SLA_KEYS = { 1: 'andon_sla_p1_minutes', 2: 'andon_sla_p2_minutes', 3: 'andon_sla_p3_minutes' };
const ANDON_L3_KEY = 'andon_escalation_l3_minutes';
const ANDON_L3_DEFAULT_MIN = 5;
function settingNum(key) {
  try {
    const r = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(key);
    if (!r || r.value === null || r.value === '') return null;
    const v = Number(r.value);
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch (e) { return null; }
}
function andonSlaForPriority(priority) {
  const lvl = priorityLevel(priority || 'P2');
  const own = ANDON_SLA_KEYS[lvl] ? settingNum(ANDON_SLA_KEYS[lvl]) : null;
  return own || andonSlaMinutes();
}
// v2.6.47 (test 317 MS-01 sub-step 7): SLA met / missed and MTTA per priority from the raw andon rows. An andon counts as
// met when its first acknowledge came within its SLA (the stored sla_minutes, else the SLA of the priority it was raised
// with) counted from the first raise; missed when it was acknowledged later, or is still not acknowledged after its SLA;
// an andon still inside its SLA without acknowledge is not counted yet. MTTA per priority = mean first acknowledge - first
// raise of the andons RAISED at that priority (P1/P2/P3).
function andonSlaStats(rows, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  let met = 0, missed = 0; const byP = {};
  const r2 = v => Math.round(v * 100) / 100;
  for (const a of rows) {
    const raised = Date.parse(a.raised_at); if (!Number.isFinite(raised)) continue;
    const p0 = a.initial_priority || a.priority;
    // a reject stores the SLA of the raised priority in sla_minutes; the first raise is judged with the first priority's SLA
    const sla = Number(a.sla_minutes) > 0 && !(Number(a.reopened_count) > 0) ? Number(a.sla_minutes) : andonSlaForPriority(p0);
    const ack = Date.parse(a.first_acknowledged_at || a.acknowledged_at || '');
    if (Number.isFinite(ack) && ack >= raised) {
      const m = (ack - raised) / 60000;
      if (m <= sla + 1e-9) met++; else missed++;
      const k = 'P' + priorityLevel(p0 || 'P2'); (byP[k] = byP[k] || []).push(m);
    } else if (!Number.isFinite(ack) && now > raised + sla * 60000) missed++;
  }
  const n = met + missed;
  const mtta_by_priority = {};
  for (const k of Object.keys(byP).sort()) mtta_by_priority[k] = r2(byP[k].reduce((x, y) => x + y, 0) / byP[k].length);
  return { sla_met: met, sla_missed: missed, sla_counted: n, sla_met_pct: n ? r2(met / n * 100) : null, sla_missed_pct: n ? r2(missed / n * 100) : null, mtta_by_priority,
    sla_text: n ? `SLA met ${met} of ${n} (${(met / n * 100).toFixed(2)} %), missed ${missed} of ${n} (${(missed / n * 100).toFixed(2)} %)` : 'SLA: no andon to count yet' };
}
function andonL3Minutes() { return settingNum(ANDON_L3_KEY) || ANDON_L3_DEFAULT_MIN; }
function andonClockStartMs(a) {
  let start = Date.parse(a.raised_at);
  const re = /\[REOPENED #\d+ by [^\]]*? at (\d{4}-\d{2}-\d{2}T[^\]]*?Z)\]/g;
  let m;
  while ((m = re.exec(a.notes || '')) !== null) { const t = Date.parse(m[1]); if (t > start) start = t; }
  return start;
}
function andonEscalationEvent(a, type, atIso, nowMs, text) {
  const evtId = `EVT-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  db.prepare(`
    INSERT OR IGNORE INTO events (event_id, event_type, event_timestamp, server_received_at, operator_id, device_id, site, line, workstation, reason_code, source, sync_status, verification_status, notes)
    VALUES (?, ?, ?, ?, 'SYSTEM', 'Server', ?, ?, ?, ?, 'Server', 'Synced', 'Recorded', ?)
  `).run(evtId, type, atIso, new Date(nowMs).toISOString(), a.site, a.line, a.workstation, a.category, text);
}
function sweepAndonSla() {
  try {
    const nowMs = Date.now();
    // ruling 3: no escalation while the line is outside its scheduled shifts; the sweep waits for the next scheduled time
    if (!inScheduledShift(nowMs, planAt(nowMs, shiftPlans()))) return;
    const l3Ms = andonL3Minutes() * 60000;
    const rows = db.prepare("SELECT * FROM andons WHERE status = 'Raised' OR (status = 'Escalated' AND COALESCE(escalation_level, 2) < 3)").all();
    for (const a of rows) {
      const slaMin = Number(a.sla_minutes) > 0 ? Number(a.sla_minutes) : andonSlaForPriority(a.priority);
      const slaMs = slaMin * 60000;
      const start = andonClockStartMs(a);
      let cur = a;
      if (a.status === 'Raised') {
        if (!(nowMs - start > slaMs)) continue;
        const dueMs = start + slaMs;
        const upd = db.prepare("UPDATE andons SET status = 'Escalated', escalation_level = 2 WHERE andon_id = ? AND status = 'Raised'").run(a.andon_id);
        if (!upd.changes) continue;
        // an event is stamped at the due time, or at the sweep time when the due time lay outside a scheduled shift
        const stamp = inScheduledShift(dueMs, planAt(dueMs, shiftPlans())) ? dueMs : nowMs;
        andonEscalationEvent(a, 'AndonSLAMissed', new Date(stamp).toISOString(), nowMs, `Andon ${a.andon_id} [${a.priority}] had no response within ${slaMin} min; escalated to level 2 (supervisor).`);
        cur = { ...a, status: 'Escalated', escalation_level: 2 };
        logAudit('andons', a.andon_id, 'ESCALATE', 'SYSTEM', a, cur);
      }
      // level 3: still unanswered after the further period counted from the level-2 time
      const due3 = Number(a.no_tech_on_shift) ? start + slaMs : start + slaMs + l3Ms; // v2.5.0 (MS-02): no technician on shift = level 2 at the raise, level 3 at the SLA time
      if (nowMs - due3 > 0) {
        const upd3 = db.prepare("UPDATE andons SET escalation_level = 3 WHERE andon_id = ? AND status = 'Escalated' AND COALESCE(escalation_level, 2) < 3").run(a.andon_id);
        if (!upd3.changes) continue;
        const stamp3 = inScheduledShift(due3, planAt(due3, shiftPlans())) ? due3 : nowMs;
        andonEscalationEvent(a, 'AndonEscalatedL3', new Date(stamp3).toISOString(), nowMs, `Andon ${a.andon_id} [${a.priority}] still without response ${Math.round(l3Ms / 60000)} min after level 2; escalated to level 3 (plant manager).`);
        logAudit('andons', a.andon_id, 'ESCALATE', 'SYSTEM', cur, { ...cur, status: 'Escalated', escalation_level: 3 });
      }
    }
  } catch (e) { console.error('sweepAndonSla', e.message); }
}
// v2.4.45 (AQ rulings 10 and 11): the role of the user who raised an andon, from the user record ('' when unknown, e.g. a
// deleted account or an API client). A supervisor-raised andon is accepted or rejected by that supervisor only; every
// other andon by any operator whose assignment covers its plant and line.
function andonRaiserRole(a) {
  try {
    const r = a && a.operator_id ? masterDb.prepare('SELECT role FROM users WHERE username = ?').get(a.operator_id) : null;
    return r && r.role ? String(r.role) : '';
  } catch (e) { return ''; }
}
function andonSiteOk(user, andon) {
  if (!user || user.via_apikey) return true;
  if (['Plant Manager', 'Admin', 'System Administrator', 'Continuous Improvement Lead'].includes(user.role)) return true;
  const allowed = new Set([user.site].concat(Array.isArray(user.plants) ? user.plants : []).filter(Boolean));
  return allowed.size === 0 || allowed.has(andon.site);
}

// v2.4.7 helpers
const ANDON_PRIORITY_MAX = 40;
function andonCategoriesConfigured() {
  try { return db.prepare("SELECT DISTINCT value FROM andon_dropdown_configs WHERE active = 1 AND config_type = 'category'").all().map(r => String(r.value)); } catch (e) { return []; }
}
function lineKnown(name) {
  try {
    const n = db.prepare('SELECT COUNT(*) AS c FROM master_lines WHERE active = 1').get().c;
    if (!n) return true;
    return !!db.prepare('SELECT 1 FROM master_lines WHERE active = 1 AND name = ?').get(String(name).trim());
  } catch (e) { return true; }
}
const badTs = v => v !== undefined && v !== null && v !== '' && !(typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) && !isNaN(Date.parse(v)));
// v2.4.67 (tests 228, 233): a body date is a real calendar date YYYY-MM-DD (an ISO date-time keeps its date part).
// Returns the YYYY-MM-DD text, or null when the value is not one (text, number, 5000 characters, 2026-02-30).
function calendarDateOf(v) {
  if (typeof v !== 'string' || v.length > 40) return null;
  const t = v.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(T[0-9:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.exec(t);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return null;
  if (m[4] && isNaN(Date.parse(t))) return null;
  return t.slice(0, 10);
}
const givenVal = v => v !== undefined && v !== null && v !== '';
// v2.4.20 andon life cycle (ruling a, supersedes G02): the technician acknowledges, assigns an engineer (In Progress)
// and resolves (note and cause code required); the operator accepts or rejects; a reject raises it again one priority higher.
const ANDON_TECH_ROLES = ['Maintenance Technician', 'Admin'];
// v2.4.46 (AR Q6): the admin authors configuration and does not act on the floor, so no admin role (Admin, System
// Administrator) accepts or rejects an andon resolution: 403 for them, also through a role API key.
const ANDON_OPERATOR_ROLES = ['Machine Operator'];
const ANDON_DECIDER_ROLES = ANDON_OPERATOR_ROLES.concat(['Supervisor']); // v2.4.45: a supervisor decides on the andons he raised
const ANDON_ADMIN_ROLES = ['Admin', 'System Administrator'];
// v2.4.46 (AR Q1): one uniform refusal for an andon id that does not exist or is outside the caller's scope (every role,
// same status and text), so the answer never reveals which ids exist.
const ANDON_NOT_YOURS = 'Forbidden: this andon does not exist or is outside your assignment, or you may not decide on it.'
const ANDON_REASON_MAX = 500; // v2.4.44: reject reason limit (same as the UI input maxLength)

// fix-2460 (MS ruling 4, user 2026-10-26 ~14:05; tests 490/8, 505/4): the supervisor gets a read-only "Seen" receipt on
// an escalated andon of his scope. It records only that he has seen it: it is NOT a response (no status, acknowledge,
// MTTA, SLA or escalation change; the red ring of a view still clears only when he clicks that view). Stored once per
// supervisor and raise cycle (a re-raised andon is a new cycle); a second press returns the stored receipt.
function andonSeenMap() {
  const m = new Map();
  try {
    for (const r of db.prepare('SELECT andon_id, username, cycle, seen_at FROM andon_seen_receipts ORDER BY seen_at ASC').all()) {
      const k = r.andon_id + '|' + (Number(r.cycle) || 0);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push({ username: r.username, seen_at: r.seen_at });
    }
  } catch (e) { /* table missing: no receipts */ }
  return m;
}
const andonIsEscalated = a => !!a && (a.status === 'Escalated' || (Number(a.escalation_level) > 1 && ['Raised', 'Acknowledged', 'In Progress'].includes(a.status)));
// fix-2460 (483/4): who acknowledged an andon (the user of the latest Raised/Escalated -> Acknowledged/In Progress
// change in the audit trail, i.e. the current raise cycle), with the name from the user record.
function andonAcknowledger(andonId) {
  try {
    const rows = db.prepare("SELECT changed_by, previous_state, new_state, timestamp FROM audit_trail WHERE table_name = 'andons' AND record_id = ? AND action = 'UPDATE' ORDER BY id DESC").all(String(andonId));
    for (const r of rows) {
      let pv = {}, nw = {};
      try { pv = JSON.parse(r.previous_state || '{}') || {}; nw = JSON.parse(r.new_state || '{}') || {}; } catch (e) { continue; }
      if (['Raised', 'Escalated'].includes(pv.status) && ['Acknowledged', 'In Progress'].includes(nw.status)) {
        let name = '';
        try { const u = masterDb.prepare('SELECT name FROM users WHERE username = ?').get(r.changed_by); name = u && u.name ? String(u.name) : ''; } catch (e) { name = ''; }
        return { username: r.changed_by, name, at: nw.acknowledged_at || nw.first_acknowledged_at || r.timestamp };
      }
    }
  } catch (e) { /* no audit */ }
  return null;
}

function register(app) {

  app.get('/api/andons', requireAuth, forbidSystemAdmin, (req, res) => {
    const SD = scopedDb(req, res); if (!SD) return; // v2.4.19: in-scope rows only
    sweepAndonSla();
    const { site, line, status } = req.query;
    let sql = 'SELECT * FROM andons WHERE 1=1';
    const params = [];

    // v2.4.19: plant/line scope comes from the scoped reader (selection inside the assignment)
    if (status) { sql += ' AND status = ?'; params.push(status); }
    if (ms.truthy(req.query.line_stop)) sql += ' AND line_stopped = 1'; // v2.5.0 (MS-03): the 'line stop' filter
  
    // Single quotes for SQLite literals (Addresses B3)
    // v2.4.62 (bug-178): P1 first, then P2, in every stored form (P1-Critical / bare P1 / legacy word), then the rest
    sql += " ORDER BY CASE WHEN priority LIKE 'P1-%' OR priority = 'P1' OR LOWER(priority) = 'critical' THEN 1 WHEN priority LIKE 'P2-%' OR priority = 'P2' OR LOWER(priority) = 'high' THEN 2 ELSE 3 END, raised_at DESC";
  
    const roles = new Map(); // v2.4.45: who raised it decides on its resolution (raised_by_role)
    const seen = andonSeenMap(); // fix-2460: the supervisors' read-only Seen receipts of the current raise cycle
    const me = req.user && req.user.username;
    const l3Min = andonL3Minutes();
    const rows = SD.prepare(sql).all(...params).map(a => {
      const slaMin = Number(a.sla_minutes) > 0 ? Number(a.sla_minutes) : andonSlaForPriority(a.priority);
      if (!roles.has(a.operator_id)) roles.set(a.operator_id, andonRaiserRole(a));
      const rc = (seen.get(a.andon_id + '|' + (Number(a.reopened_count) || 0)) || []);
      const mine = rc.find(x => x.username === me);
      const startMs = andonClockStartMs(a);
      const ackMs = Date.parse(a.first_acknowledged_at || a.acknowledged_at || '');
      const dueMs = startMs + slaMin * 60000;
      return { ...a, sla_due_at: new Date(dueMs).toISOString(), level3_due_at: new Date(dueMs + l3Min * 60000).toISOString(),
        response_late: Number.isFinite(ackMs) ? ackMs > dueMs : null, response_minutes: Number.isFinite(ackMs) ? Math.round((ackMs - startMs) / 600) / 100 : null, raised_by_role: roles.get(a.operator_id) || null,
        seen_receipts: rc.map(x => ({ username: x.username, seen_at: x.seen_at })), seen_by_me_at: mine ? mine.seen_at : null };
    });
    res.json(rows);
  });

  app.post('/api/andons', requireAuth, forbidSystemAdmin, (req, res) => {
    if (!inAssignment(req.user, { site: req.body && req.body.site, line: req.body && req.body.line })) return res.status(403).json({ error: 'Forbidden: this site, line or product is outside your assignment.' }); // v2.4.19
    // v2.4.20 (rulings 6 and a): the operator and the supervisor raise andons within their own plant, line and product
    if (req.user && !req.user.via_apikey && !['Machine Operator', 'Supervisor', 'Admin'].includes(req.user.role)) {
      return res.status(403).json({ error: `Forbidden: ${req.user.role} cannot raise an andon (operators and supervisors raise andons).` });
    }
    const { site, line, workstation, category, priority, notes, anomaly } = req.body;
    if (!ms.validBool(req.body.line_stopped)) return res.status(400).json({ error: 'Validation Error: line_stopped must be true or false.' }); // v2.5.0 (MS-03)
    if (!line || !category) {
      return res.status(400).json({ error: 'Missing required fields: line and category are required.' });
    }
    if (typeof line !== 'string' || !lineKnown(line)) return res.status(400).json({ error: 'Unknown line.' });
    // v2.4.67 (platform test 231): the priority label is capped (P1-<5000 letters> was stored)
    if (priority !== undefined && priority !== '' && !(typeof priority === 'string' && priority.length <= ANDON_PRIORITY_MAX && /^P[1-4](-[A-Za-z ]+)?$/.test(priority))) {
      return res.status(400).json({ error: `Invalid priority. Use P1, P2, P3 or P4 (optionally with a label, up to ${ANDON_PRIORITY_MAX} characters).` });
    }
    if (badText(line, 100) || badText(category, 100) || badText(workstation, 100) || badText(notes, 2000) || badText(anomaly, 200)) {
      return res.status(400).json({ error: 'Validation Error: text fields exceed the allowed length.' });
    }
    // v2.4.67 (platform test 231, DS-D06): the category is one of the admin's configured andon categories (Andon dropdown
    // configuration, type 'category'); an unknown or SQL-like text is refused. No category configured = any text (as before).
    const cats = andonCategoriesConfigured();
    if (cats.length && !cats.some(c => c.toLowerCase() === String(category).trim().toLowerCase())) {
      return res.status(400).json({ error: 'Validation Error: unknown andon category; use one of the configured categories.', allowed: cats });
    }

    const andonId = `ANDON-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const raisedAt = new Date().toISOString();
    const operatorId = req.user ? req.user.username : 'OP-DESK';
    // v2.4.19: the selected plant when it is in the assignment, else the user's home plant
    const andonSite = (site && typeof site === 'string' && inAssignment(req.user, { site })) ? site : ((req.user && req.user.site) ? req.user.site : (site || 'Plant A - Detroit'));

    const slaForRaise = andonSlaForPriority(priority || 'P2-High');
    const stmt = db.prepare(`
    INSERT INTO andons (andon_id, site, line, workstation, category, priority, initial_priority, status, raised_at, operator_id, notes, anomaly, reopened_count, sla_minutes)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'Raised', ?, ?, ?, ?, 0, ?)
  `);
    // v2.6.30 (test 499): initial_priority keeps the level the andon was first raised at; a reject raises `priority` only
    stmt.run(andonId, andonSite, line, workstation || 'General', category, priority || 'P2-High', priority || 'P2-High', raisedAt, operatorId, notes || '', anomaly || null, slaForRaise);

    // Log into Sheet 8 Master Event Store
    const evtId = `EVT-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    db.prepare(`
    INSERT OR IGNORE INTO events (event_id, event_type, event_timestamp, server_received_at, operator_id, device_id, site, line, workstation, reason_code, source, sync_status, verification_status, notes)
    VALUES (?, 'AndonRaised', ?, ?, ?, 'ShopfloorApp', ?, ?, ?, ?, 'WebClient', 'Synced', 'Recorded', ?)
  `).run(evtId, raisedAt, raisedAt, operatorId, andonSite, line, workstation || 'General', category, anomaly ? `[${anomaly}] ${notes || ''}` : (notes || ''));

    logAudit('andons', andonId, 'CREATE', operatorId, null, { andon_id: andonId, line, category, priority, anomaly });
    // v2.5.0 (MS-02, MS-03): line-stop flag with its linked downtime record; a line without a technician on shift escalates at once
    const msOut = ms.onAndonRaised(db.prepare('SELECT * FROM andons WHERE andon_id = ?').get(andonId), { line_stopped: ms.truthy(req.body.line_stopped) });
    res.status(201).json({ success: true, andon_id: andonId, status: msOut.no_technician ? 'Escalated' : 'Raised', escalation_level: msOut.no_technician ? 2 : 1, line_stopped: msOut.line_stopped, downtime_id: msOut.downtime_id || null, no_technician_on_shift: msOut.no_technician, message: msOut.no_technician ? 'No technician on shift - supervisor informed' : undefined, sla_minutes: slaForRaise, sla_due_at: new Date(Date.parse(raisedAt) + slaForRaise * 60000).toISOString() });
  });
  app.patch('/api/andons/:id/status', requireAuth, forbidSystemAdmin, (req, res, next) => {
    if (req.user && !req.user.via_apikey && !ANDON_TECH_ROLES.includes(req.user.role)) return res.status(403).json({ error: `Forbidden: only the maintenance technician acknowledges, assigns and resolves an andon; your role ${req.user.role} cannot.` });
    next();
  }, (req, res) => {
    const { id } = req.params;
    const { status, assigned_tech, resolution_notes, cause_code } = req.body;
    if (!status) return res.status(400).json({ error: 'Missing required field: status' });
    if (!['Acknowledged', 'In Progress', 'Resolved'].includes(status)) return res.status(400).json({ error: 'Invalid status. The technician sets Acknowledged, In Progress (engineer assigned) or Resolved; the operator closes or reopens through the operator response.' });

    sweepAndonSla();
    const current = db.prepare('SELECT * FROM andons WHERE andon_id = ?').get(id);
    if (!current) return res.status(404).json({ error: 'Andon call not found' });
    if (!andonSiteOk(req.user, current) || !inAssignment(req.user, { site: current.site, line: current.line })) return res.status(403).json({ error: 'Forbidden: this andon belongs to another site.' });
    // QN-P2-ANDON (ruling MS 5: no plant-wide fallback): an andon raised with no technician on shift may be worked only by a
    // Maintenance Technician who is on shift for its line NOW (same rule as his alert); Admin and API-key calls unchanged
    if (Number(current.no_tech_on_shift) && req.user && !req.user.via_apikey && req.user.role === 'Maintenance Technician'
      && !ms.techsOnShift(current.site, current.line, Date.now()).some(t => t.username === req.user.username)) {
      return res.status(403).json({ error: 'Forbidden: this andon was raised with no technician on shift; only a technician on shift for its line may act on it.' });
    }

    const now = new Date().toISOString();
    const changedBy = req.user ? req.user.username : 'MaintenanceTech';
    if (current.status === 'Closed') return res.status(409).json({ error: 'This andon is Closed; it cannot change status. Raise a new andon.' });
    const open = ['Raised', 'Escalated'].includes(current.status);
    let engineer = (typeof assigned_tech === 'string' && assigned_tech.trim()) ? assigned_tech.trim() : null;
    if (assigned_tech !== undefined && assigned_tech !== null && typeof assigned_tech !== 'string') return res.status(400).json({ error: 'Validation Error: assigned_tech must be text.' });
    // v2.6.4 (test 384 step 4362): an engineer who is not on the active technician roster is refused (400), status unchanged;
    // the roster's own spelling is stored
    if (engineer && status === 'In Progress') {
      const onRoster = db.prepare('SELECT name FROM technician_roster WHERE active = 1 AND LOWER(name) = LOWER(?)').get(engineer);
      if (!onRoster) return res.status(400).json({ error: `Validation Error: '${engineer.slice(0, 80)}' is not on the technician roster. Choose an engineer from the roster.` });
      engineer = onRoster.name;
    }
    if (status === 'Acknowledged' && !open) return res.status(409).json({ error: `Only a Raised or Escalated andon can be acknowledged; this one is ${current.status}.` });
    if (status === 'In Progress') {
      if (!(open || current.status === 'Acknowledged' || current.status === 'In Progress')) return res.status(409).json({ error: `An engineer can be assigned only to an open or acknowledged andon; this one is ${current.status}.` });
      if (!engineer && !current.assigned_tech) return res.status(400).json({ error: 'Assign an engineer (assigned_tech) to start the work.' });
    }
    if (status === 'Resolved') {
      if (current.status !== 'In Progress' || !current.assigned_tech) return res.status(409).json({ error: `Resolve needs an acknowledged andon with an assigned engineer (status In Progress); this one is ${current.status}.` });
      const missing = [];
      if (badText(resolution_notes, 2000) || !String(resolution_notes || '').trim()) missing.push('resolution note');
      if (badText(cause_code, 100) || !String(cause_code || '').trim()) missing.push('cause code');
      if (missing.length) return res.status(400).json({ error: 'Validation Error: a ' + missing.join(' and a ') + (missing.length > 1 ? ' are' : ' is') + ' required to resolve an andon.', missing });
    }

    let sql = 'UPDATE andons SET status = ?';
    const params = [status];
    if ((status === 'In Progress' || status === 'Acknowledged') && !current.acknowledged_at) {
      sql += ', acknowledged_at = ?';
      params.push(now);
    }
    if ((status === 'In Progress' || status === 'Acknowledged') && !current.acknowledged_by) {
      sql += ', acknowledged_by = ?';
      params.push(changedBy);
    }
    if ((status === 'In Progress' || status === 'Acknowledged') && !current.first_acknowledged_at) {
      sql += ', first_acknowledged_at = ?';
      params.push(current.acknowledged_at || now);
    }
    if (status === 'Resolved') {
      sql += ', resolved_at = ?, cause_code = ?';
      params.push(now, String(cause_code).trim());
    }
    if (status === 'In Progress' && engineer) {
      sql += ', assigned_tech = ?';
      params.push(engineer);
    }
    if (resolution_notes && status === 'Resolved') {
      sql += ', resolution_notes = ?';
      params.push(resolution_notes);
    }
    sql += ' WHERE andon_id = ?';
    params.push(id);

    db.prepare(sql).run(...params);
    const updated = db.prepare('SELECT * FROM andons WHERE andon_id = ?').get(id);
    if (status === 'Resolved') ms.onAndonResolved(updated, now); // v2.5.0 (MS-03): closes the linked downtime
    logAudit('andons', id, 'UPDATE', changedBy, current, updated);

    res.json({ success: true, andon: updated });
  });

  app.patch('/api/andons/:id/operator-response', requireAuth, forbidSystemAdmin, (req, res, next) => {
    if (req.user && ANDON_ADMIN_ROLES.includes(req.user.role)) return res.status(403).json({ error: 'Forbidden: the admin authors configuration and does not accept or reject andon resolutions; the operator (or the supervisor who raised the andon) decides.' });
    if (req.user && !req.user.via_apikey && !ANDON_DECIDER_ROLES.includes(req.user.role)) return res.status(403).json({ error: `Forbidden: only the operator (or the supervisor who raised the andon) accepts or rejects a resolution; your role ${req.user.role} cannot.` });
    next();
  }, (req, res) => {
    const { id } = req.params;
    const { action, notes } = req.body || {}; // 'accept' or 'issue_persists'
    // v2.4.46 (AR Q1, order 401 -> 403 -> 400 -> 409): the existence, scope and decider checks come first and all give the
    // same 403; the body is validated (400) only for an andon the caller may decide on; the state check (409) comes last.
    sweepAndonSla();
    const andon = db.prepare('SELECT * FROM andons WHERE andon_id = ?').get(id);
    const isSup = !!(req.user && !req.user.via_apikey && req.user.role === 'Supervisor');
    if (!andon || !andonSiteOk(req.user, andon) || !inAssignment(req.user, { site: andon.site, line: andon.line })) return res.status(403).json({ error: ANDON_NOT_YOURS });
    // v2.4.45 (AQ rulings 10 and 11): any in-scope operator decides on an operator-raised andon; a supervisor-raised
    // andon is decided by the supervisor who raised it (other supervisors and the operators get 403)
    if (req.user && !req.user.via_apikey) {
      const raisedBySup = andonRaiserRole(andon) === 'Supervisor';
      if (raisedBySup && req.user.username !== andon.operator_id) return res.status(403).json({ error: `Forbidden: this andon was raised by supervisor ${andon.operator_id}; only he accepts or rejects its resolution.` });
      if (!raisedBySup && isSup) return res.status(403).json({ error: 'Forbidden: a supervisor accepts or rejects only the andons he raised; this one is decided by an operator of its line.' });
    }
    if (!action || (action !== 'accept' && action !== 'issue_persists')) {
      return res.status(400).json({ error: 'Valid action (accept or issue_persists) is required.' });
    }
    // v2.4.44 (AQ-07 step 6): the reject reason / acceptance note is a traceability field of at most 500 characters; a
    // longer one is refused with 400 before any other check (never truncated, never stored).
    // v2.4.45 (AK ruling 6): an empty or blank reason is allowed (no 400); only the 500-character limit is checked, for the
    // reject reason and the accept note alike.
    if (notes !== undefined && notes !== null && (typeof notes !== 'string' || notes.length > ANDON_REASON_MAX)) {
      return res.status(400).json({ error: `Validation Error: the ${action === 'accept' ? 'note' : 'reject reason'} must be text of at most ${ANDON_REASON_MAX} characters (got ${typeof notes === 'string' ? notes.length + ' characters' : typeof notes}).`, max_length: ANDON_REASON_MAX });
    }
    const noteText = typeof notes === 'string' ? notes.trim() : '';

    if (andon.status !== 'Resolved') return res.status(409).json({ error: `Only a Resolved andon can be accepted or rejected; this one is ${andon.status}.` });

    const now = new Date().toISOString();
    const changedBy = req.user ? req.user.username : 'Operator';
    const deciderWord = isSup ? 'Supervisor' : 'Operator';

    if (action === 'accept') {
      db.prepare(`UPDATE andons SET status = 'Closed', closed_at = ?, resolution_notes = COALESCE(resolution_notes, ?) WHERE andon_id = ?`)
        .run(now, noteText || `${deciderWord} verified resolution: normal line operation confirmed.`, id);
    
      // Sheet 8 event
      const evtId = `EVT-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      db.prepare(`
      INSERT INTO events (event_id, event_type, event_timestamp, server_received_at, operator_id, device_id, site, line, workstation, reason_code, source, sync_status, verification_status, notes)
      VALUES (?, 'AndonClosed', ?, ?, ?, 'ShopfloorApp', ?, ?, ?, ?, 'WebClient', 'Synced', 'Verified', ?)
    `).run(evtId, now, now, changedBy, andon.site, andon.line, andon.workstation, andon.category, `${deciderWord} accepted resolution. Line reopened.${noteText ? ' Note: ' + noteText : ''}`);

      logAudit('andons', id, 'CLOSE', changedBy, andon, { ...andon, status: 'Closed' });
    } else if (action === 'issue_persists') {
      const newReopened = (andon.reopened_count || 0) + 1;
      const persistNote = `[REOPENED #${newReopened} by ${changedBy} at ${now}]: ${noteText || 'Issue persists after maintenance resolution attempt (no reason given)'}`;
      // v2.4.20 (ruling a): raised again one priority level higher (P3 -> P2, P2 -> P1, P1 stays P1); SLA restarts from the reject
      // v2.4.62 (bug-178): the level is read by the shared rule, so a legacy 'High' re-raises as P1-Critical (not as P1 of an unknown level)
      const curLvl = priorityLevel(andon.priority || 'P2');
      const lvl = Math.max(1, (curLvl || 2) - 1);
      const newPriority = priorityHasLabel(andon.priority) ? `P${lvl}-${PRIORITY_LABELS[lvl]}` : `P${lvl}`;
      db.prepare(`UPDATE andons SET status = 'Raised', priority = ?, initial_priority = COALESCE(initial_priority, ?), resolved_at = null, acknowledged_at = null, assigned_tech = null, escalation_level = 1, reopened_count = ?, sla_minutes = ?, notes = ? WHERE andon_id = ?`)
        .run(newPriority, andon.priority, newReopened, andonSlaForPriority(newPriority), `${andon.notes || ''} | ${persistNote}`, id);

      // Sheet 8 event
      const evtId = `EVT-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      db.prepare(`
      INSERT INTO events (event_id, event_type, event_timestamp, server_received_at, operator_id, device_id, site, line, workstation, reason_code, source, sync_status, verification_status, notes)
      VALUES (?, 'AndonReopened', ?, ?, ?, 'ShopfloorApp', ?, ?, ?, ?, 'WebClient', 'Synced', 'Recorded', ?)
    `).run(evtId, now, now, changedBy, andon.site, andon.line, andon.workstation, andon.category, persistNote);

      // v2.6.48 (tests 503/523): the audit row holds the state after the reject (new priority, reason note, cleared fields)
      logAudit('andons', id, 'REOPEN', changedBy, andon, { ...andon, status: 'Raised', priority: newPriority, initial_priority: andon.initial_priority || andon.priority, reopened_count: newReopened, resolved_at: null, acknowledged_at: null, assigned_tech: null, notes: `${andon.notes || ''} | ${persistNote}`, reject_reason: noteText || '(no reason given)' });
      ms.onAndonReopened(andon); // v2.5.0 (MS-03): one stop, one downtime record
    }

    const updated = db.prepare('SELECT * FROM andons WHERE andon_id = ?').get(id);
    res.json({ success: true, andon: updated, status: updated.status, reopened_count: updated.reopened_count });
  });
  app.post('/api/andons/:id/seen', requireAuth, forbidSystemAdmin, (req, res) => {
    if (!req.user || req.user.role !== 'Supervisor') return res.status(403).json({ error: `Forbidden: only the supervisor gives a Seen receipt on an escalated andon; your role ${req.user ? req.user.role : 'unknown'} cannot.` });
    sweepAndonSla();
    const { id } = req.params;
    const andon = db.prepare('SELECT * FROM andons WHERE andon_id = ?').get(id);
    // same uniform 403 for an id that does not exist or is outside the scope (AR Q1: no existence leak)
    if (!andon || !andonSiteOk(req.user, andon) || !inAssignment(req.user, { site: andon.site, line: andon.line })) return res.status(403).json({ error: ANDON_NOT_YOURS });
    const cycle = Number(andon.reopened_count) || 0;
    const prev = db.prepare('SELECT andon_id, username, cycle, escalation_level, seen_at FROM andon_seen_receipts WHERE andon_id = ? AND username = ? AND cycle = ?').get(id, req.user.username, cycle);
    if (prev) return res.json({ success: true, already: true, receipt: prev, response: false, andon_status: andon.status });
    if (!andonIsEscalated(andon)) return res.status(409).json({ error: `Only an escalated andon gets a Seen receipt; this one is ${andon.status}.` });
    const now = new Date().toISOString();
    db.prepare('INSERT OR IGNORE INTO andon_seen_receipts (andon_id, username, cycle, escalation_level, seen_at) VALUES (?, ?, ?, ?, ?)').run(id, req.user.username, cycle, Number(andon.escalation_level) || 2, now);
    const receipt = db.prepare('SELECT andon_id, username, cycle, escalation_level, seen_at FROM andon_seen_receipts WHERE andon_id = ? AND username = ? AND cycle = ?').get(id, req.user.username, cycle);
    logAudit('andon_seen_receipts', id, 'SEEN', req.user.username, null, receipt);
    res.json({ success: true, already: false, receipt, response: false, andon_status: andon.status });
  });

  app.get('/api/config/andon-dropdowns', requireAuth, (req, res) => {
    const rows = db.prepare('SELECT * FROM andon_dropdown_configs WHERE active = 1 ORDER BY config_type, display_order ASC').all();
    res.json(rows);
  });

  app.post('/api/config/andon-dropdowns', requireAuth, requireRole(SETTINGS_ADMIN_ROLES), (req, res) => {
    const { config_type, parent_value, value, display_order } = req.body || {};
    if (refuseNotText(res, req.body, ['config_type', 'parent_value']) || refuseNotText(res, req.body, ['display_order'], true)) return;
    if (!config_type || !value) {
      return res.status(400).json({ error: 'config_type and value are required.' });
    }
    if (typeof value !== 'string' || !value.trim()) return res.status(400).json({ error: 'value must be text.' });
    if (db.prepare('SELECT 1 FROM andon_dropdown_configs WHERE active = 1 AND config_type = ? AND COALESCE(parent_value, \'\') = ? AND lower(value) = lower(?)').get(config_type, parent_value || '', value.trim())) {
      return res.status(409).json({ error: `This dropdown value already exists: '${value.trim()}'.` }); // v2.6.33 (test 519): names the duplicate value
    }
    const stmt = db.prepare(`
    INSERT INTO andon_dropdown_configs (config_type, parent_value, value, display_order, active)
    VALUES (?, ?, ?, ?, 1)
  `);
    const result = stmt.run(config_type, parent_value || null, value, display_order || 1);
    logAudit('andon_dropdown_configs', result.lastInsertRowid, 'CREATE', req.user.username, null, req.body);
    res.status(201).json({ success: true, id: result.lastInsertRowid });
  });

  app.delete('/api/config/andon-dropdowns/:id', requireAuth, requireRole(SETTINGS_ADMIN_ROLES), (req, res) => {
    const ddBefore = db.prepare('SELECT * FROM andon_dropdown_configs WHERE id = ? AND active = 1').get(req.params.id); // v2.4.64: deleted content kept in the audit
    const dd = db.prepare('UPDATE andon_dropdown_configs SET active = 0 WHERE id = ? AND active = 1').run(req.params.id);
    if (!dd.changes) return res.status(404).json({ error: 'Dropdown value not found.' });
    logAudit('andon_dropdown_configs', req.params.id, 'DELETE', req.user.username, auditSnapshot(ddBefore), { deleted_id: req.params.id, active: 0 });
    res.json({ success: true });
  });

  app.get('/api/config/technicians', requireAuth, (req, res) => {
    const rows = db.prepare('SELECT * FROM technician_roster WHERE active = 1 ORDER BY name ASC').all();
    res.json(rows);
  });

  app.post('/api/config/technicians', requireAuth, requireRole(SETTINGS_ADMIN_ROLES), (req, res) => {
    const { name, role_title, specialty, phone_radio } = req.body || {};
    if (refuseNotText(res, req.body, ['name', 'role_title', 'specialty']) || refuseNotText(res, req.body, ['phone_radio'], true)) return;
    if (!name || !specialty) {
      return res.status(400).json({ error: 'name and specialty are required.' });
    }
    const stmt = db.prepare(`
    INSERT INTO technician_roster (name, role_title, specialty, phone_radio, active)
    VALUES (?, ?, ?, ?, 1)
  `);
    const result = stmt.run(name, role_title || 'Maintenance Technician', specialty, phone_radio || null);
    logAudit('technician_roster', result.lastInsertRowid, 'CREATE', req.user.username, null, req.body);
    res.status(201).json({ success: true, id: result.lastInsertRowid });
  });

  app.delete('/api/config/technicians/:id', requireAuth, requireRole(SETTINGS_ADMIN_ROLES), (req, res) => {
    const techBefore = db.prepare('SELECT * FROM technician_roster WHERE id = ?').get(req.params.id); // v2.4.64: deleted content kept in the audit
    db.prepare('UPDATE technician_roster SET active = 0 WHERE id = ?').run(req.params.id);
    logAudit('technician_roster', req.params.id, 'DELETE', req.user.username, auditSnapshot(techBefore), { deleted_id: req.params.id, active: 0 });
    res.json({ success: true });
  });
}

module.exports = { register, ANDON_L3_DEFAULT_MIN, ANDON_L3_KEY, ANDON_NOT_YOURS, ANDON_SLA_KEYS, andonAcknowledger, andonClockStartMs, andonEscalationEvent, andonRaiserRole, andonSeenMap, andonSlaForPriority, andonSlaStats, badTs, calendarDateOf, givenVal, settingNum, sweepAndonSla };
