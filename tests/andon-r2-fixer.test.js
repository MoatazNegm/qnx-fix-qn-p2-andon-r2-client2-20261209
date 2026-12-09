// Fixer (client 2) module tests for QN-P2-ANDON r2: the PATCH status guard and the technician alert must agree on an andon
// raised with no technician on shift (ruling MS 5: only a technician on shift for the line may act; no plant-wide fallback).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const ctx = require('../server/msContext');
const { fakeApp, fakeDb } = require('./harness');
const ms = require('../features/andon/server/msAndon');
const route = require('../features/andon/server/index');

const app = fakeApp();
route.register(app);
ms.register(app);

const cur = ms.shiftNoAt(Date.now());
const other = (cur % 3) + 1;
const U = (username, lines) => ({ username, name: username, site: 'Plant A', lines: JSON.stringify(lines), plants: JSON.stringify(['Plant A']), products: '[]' });
const techRows = [U('tech.l1', ['Line 1']), U('tech.l3', ['Line 3']), U('tech.all', ['All'])];
const user = (username, lines, role = 'Maintenance Technician', site = 'Plant A', extra = {}) => ({ username, role, site, plants: [site], lines, products: [], ...extra });
const TECH_L1 = user('tech.l1', ['Line 1']);
const TECH_L3 = user('tech.l3', ['Line 3']);
const TECH_ALL = user('tech.all', ['All']);

function setDb(andon, onShift = []) {
  const shiftRows = [
    { username: 'tech.l1', site: 'Plant A', line: 'Line 1', shift_no: cur },
    { username: 'tech.l3', site: 'Plant A', line: 'Line 3', shift_no: onShift.includes('tech.l3') ? cur : other },
    { username: 'tech.all', site: 'Plant A', line: '', shift_no: onShift.includes('tech.all') ? cur : other },
  ];
  ctx.db = fakeDb([
    [/FROM users WHERE role = 'Maintenance Technician'/, { all: () => techRows }],
    [/FROM tech_shift_assignments/, { all: () => shiftRows }],
    [/SELECT \* FROM andons WHERE andon_id = \?/, { get: () => andon }],
    [/FROM andons WHERE status IN/, { all: () => [andon] }],
    [/andon_alert_deliveries/, { get: () => undefined }],
  ]);
  return ctx.db;
}
const noTechL3 = (over = {}) => ({ andon_id: 'A-3', site: 'Plant A', line: 'Line 3', priority: 'P2 - High', status: 'Escalated', escalation_level: 2, no_tech_on_shift: 1, raised_at: new Date().toISOString(), ...over });
const patch = (u, body, id = 'A-3') => app.call('PATCH', '/api/andons/:id/status', { user: u, params: { id }, body });
const alertOf = async (u) => { const r = await app.call('GET', '/api/andons/alerts', { user: u }); return (r.body.alerts || r.body || []).find(x => x && x.andon_id); };
const andonWrites = (db) => db.log.filter(([k, sql]) => k === 'run' && /UPDATE\s+andons/i.test(sql)).length;

test('fixer normal: the Line 3 technician on shift sets a no-technician andon In Progress (200) and the andon is written', async () => {
  const db = setDb(noTechL3({ status: 'Acknowledged', assigned_tech: 'eng.a', acknowledged_by: 'tech.l3', acknowledged_at: new Date().toISOString() }), ['tech.l3']);
  const r = await patch(TECH_L3, { status: 'In Progress' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.ok(andonWrites(db) >= 1, 'the andon row is updated');
});

test('fixer edge: the flag stored as the text "1" and an andon already Acknowledged still refuse the off-shift all-lines technician (403)', async () => {
  const a = noTechL3({ no_tech_on_shift: '1', status: 'Acknowledged', acknowledged_by: 'tech.l3', acknowledged_at: new Date().toISOString() });
  const db = setDb(a);
  const r = await patch(TECH_ALL, { status: 'In Progress', assigned_tech: 'eng.a' });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(andonWrites(db), 0, 'the andon is not changed');
  // screen: a worked andon is an active 'acknowledged' alert only for a technician who may act on it
  setDb(a); const al = await alertOf(TECH_ALL);
  assert.ok(!al || al.kind !== 'acknowledged', 'no active alert for the off-shift all-lines technician');
  setDb(a, ['tech.all']); assert.strictEqual((await alertOf(TECH_ALL)).kind, 'acknowledged');
});

test('fixer refusal: off-shift all-lines and Line 1 technicians get 403, nothing is written, and the message names the rule', async () => {
  let db = setDb(noTechL3());
  const r1 = await patch(TECH_ALL, { status: 'Acknowledged' });
  assert.strictEqual(r1.status, 403); assert.match(r1.body.error, /no technician on shift/);
  assert.strictEqual(andonWrites(db), 0);
  db = setDb(noTechL3(), ['tech.all']); // the all-lines technician is on shift, the Line 1 technician still may not act on Line 3
  const r2 = await patch(TECH_L1, { status: 'Resolved', resolution_notes: 'x', cause_code: 'Mechanical' });
  assert.strictEqual(r2.status, 403); assert.strictEqual(andonWrites(db), 0);
  setDb(noTechL3()); const al = await alertOf(TECH_L1);
  assert.strictEqual(al.kind, 'info'); assert.strictEqual(al.read_only, true);
});

test('fixer neighbour regression: status rules after the guard are unchanged for the on-shift technician (Resolve without note = 400, Closed = 409)', async () => {
  setDb(noTechL3({ status: 'In Progress', assigned_tech: 'eng.a', acknowledged_by: 'tech.l3', acknowledged_at: new Date().toISOString() }), ['tech.l3']);
  const r1 = await patch(TECH_L3, { status: 'Resolved' });
  assert.strictEqual(r1.status, 400);
  setDb(noTechL3({ status: 'Closed' }), ['tech.l3']);
  const r2 = await patch(TECH_L3, { status: 'Acknowledged' });
  assert.strictEqual(r2.status, 409);
  setDb(noTechL3(), ['tech.l3']);
  const r3 = await patch(TECH_L3, { status: 'Bogus' });
  assert.strictEqual(r3.status, 400);
});

test('fixer neighbour regression: a normal (flag 0) andon keeps the profile rule: off-shift Line 3 technician 200, alert info as before', async () => {
  const a = noTechL3({ andon_id: 'A-4', status: 'Raised', escalation_level: 1, no_tech_on_shift: 0 });
  setDb(a); const r = await patch(TECH_L3, { status: 'Acknowledged' }, 'A-4');
  assert.strictEqual(r.status, 200);
  setDb(a); assert.strictEqual((await alertOf(TECH_L3)).kind, 'info');
  setDb(a, ['tech.l3']); assert.strictEqual((await alertOf(TECH_L3)).kind, 'raise');
});

test('fixer role variant: Admin and API-key calls keep today\'s behaviour on a no-technician andon; operator refused by role', async () => {
  setDb(noTechL3());
  const rAdmin = await patch(user('admin.a', ['All'], 'Admin'), { status: 'Acknowledged' });
  assert.strictEqual(rAdmin.status, 200, JSON.stringify(rAdmin.body));
  setDb(noTechL3());
  const rKey = await patch(user('key.tech', ['All'], 'Maintenance Technician', 'Plant A', { via_apikey: true }), { status: 'Acknowledged' });
  assert.strictEqual(rKey.status, 200, JSON.stringify(rKey.body));
  setDb(noTechL3());
  const rOp = await patch(user('op.a', ['Line 3'], 'Machine Operator'), { status: 'Acknowledged' });
  assert.strictEqual(rOp.status, 403); assert.match(rOp.body.error, /only the maintenance technician/);
});

test('fixer screen = API: for each technician the no-technician alert is active exactly when PATCH Acknowledged answers 200', async () => {
  for (const onShift of [[], ['tech.l3'], ['tech.all'], ['tech.l3', 'tech.all']]) {
    for (const u of [TECH_L1, TECH_L3, TECH_ALL]) {
      setDb(noTechL3(), onShift); const al = await alertOf(u);
      setDb(noTechL3(), onShift); const r = await patch(u, { status: 'Acknowledged' });
      assert.strictEqual(al.kind === 'raise', r.status === 200, `${u.username} on=${onShift.join(',')} alert=${al.kind} patch=${r.status}`);
    }
  }
});
