// Module test of the andon technician rights on a no-technician andon (slice only, master). BUG tests fail before the fix
// and pass after it. The route and the alert list are the real QN Lean code of the boundary; everything else is a stub.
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

const cur = ms.shiftNoAt(Date.now());          // shift running now (1..3 by the stub plan)
const other = (cur % 3) + 1;                    // another shift
const U = (username, lines, extra = {}) => ({ username, name: username, site: 'Plant A', lines: JSON.stringify(lines), plants: JSON.stringify(['Plant A']), products: '[]', ...extra });
const techRows = [U('tech.l1', ['Line 1']), U('tech.l3', ['Line 3']), U('tech.all', ['All'])];
const user = (username, lines, role = 'Maintenance Technician', site = 'Plant A') => ({ username, role, site, plants: [site], lines, products: [] });
const TECH_L1 = user('tech.l1', ['Line 1']);
const TECH_L3 = user('tech.l3', ['Line 3']);
const TECH_ALL = user('tech.all', ['All']);

// shifts: tech.l3 and tech.all are assigned to ANOTHER shift (off shift now) unless onShift lists them
function setDb(andon, onShift = []) {
  const shiftRows = [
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
}
const noTechL3 = () => ({ andon_id: 'A-3', site: 'Plant A', line: 'Line 3', priority: 'P2 - High', status: 'Escalated', escalation_level: 2, no_tech_on_shift: 1, raised_at: new Date().toISOString() });
const normalL3 = () => ({ ...noTechL3(), andon_id: 'A-4', status: 'Raised', escalation_level: 1, no_tech_on_shift: 0 });
const ack = (u) => app.call('PATCH', '/api/andons/:id/status', { user: u, params: { id: 'A-3' }, body: { status: 'Acknowledged' } });
const alertKind = async (u) => { const r = await app.call('GET', '/api/andons/alerts', { user: u }); const a = (r.body.alerts || r.body || []).find(x => x && x.andon_id); return a && a.kind; };

test('BUG (G1): a technician of ALL lines who is off shift may NOT acknowledge a no-technician andon (403)', async () => {
  setDb(noTechL3()); const r = await ack(TECH_ALL); assert.strictEqual(r.status, 403);
});
test('BUG: a Line 1 technician may NOT acknowledge a Line 3 no-technician andon (403)', async () => {
  setDb(noTechL3()); const r = await ack(TECH_L1); assert.strictEqual(r.status, 403);
});
test('BUG (screen = API): the off-shift all-lines technician sees the no-technician andon as information only', async () => {
  setDb(noTechL3()); assert.strictEqual(await alertKind(TECH_ALL), 'info');
});
test('normal: the Line 3 technician ON shift acknowledges the no-technician andon (200) and his alert is active', async () => {
  setDb(noTechL3(), ['tech.l3']); assert.strictEqual(await alertKind(TECH_L3), 'raise');
  setDb(noTechL3(), ['tech.l3']); const r = await ack(TECH_L3); assert.strictEqual(r.status, 200);
});
test('edge: the all-lines technician ON shift may act on the no-technician andon (200)', async () => {
  setDb(noTechL3(), ['tech.all']); const r = await ack(TECH_ALL); assert.strictEqual(r.status, 200);
});
test('neighbour: an andon WITHOUT the flag keeps today\'s rule (Line 3 technician, off shift, 200)', async () => {
  const a = normalL3(); setDb(a); const r = await app.call('PATCH', '/api/andons/:id/status', { user: TECH_L3, params: { id: 'A-4' }, body: { status: 'Acknowledged' } });
  assert.strictEqual(r.status, 200);
});
test('neighbour: a Line 1 technician on a normal Line 3 andon is still refused (403)', async () => {
  setDb(normalL3()); const r = await app.call('PATCH', '/api/andons/:id/status', { user: TECH_L1, params: { id: 'A-4' }, body: { status: 'Acknowledged' } });
  assert.strictEqual(r.status, 403);
});
test('role: a supervisor is refused by role (403)', async () => {
  setDb(noTechL3()); const r = await ack(user('sup.a', ['All'], 'Supervisor')); assert.strictEqual(r.status, 403);
});
test('refusal: a technician of another plant is refused (403)', async () => {
  setDb(noTechL3()); const r = await ack(user('tech.b', ['All'], 'Maintenance Technician', 'Plant B')); assert.strictEqual(r.status, 403);
});
test('BUG (export kept): plantTechMayAct still exists with the same signature and never grants rights', () => {
  setDb(noTechL3()); assert.strictEqual(typeof ms.plantTechMayAct, 'function'); assert.strictEqual(ms.plantTechMayAct(TECH_L1, noTechL3()), false);
});
