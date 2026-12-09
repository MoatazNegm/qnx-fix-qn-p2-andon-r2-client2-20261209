# Fix task QN-P2-ANDON r2: only a technician on shift for the line may act on an andon raised with no technician on shift

This is the SECOND offer of this bug. The first fix (plantTechMayAct never grants rights) was right but not complete: its
boundary held `msAndon.js` only, so the status-change guard of the PATCH route could not be changed. A release validator
then found the case below still open, and the first fix was reverted. This slice has the wider boundary.

## Bug
An andon raised on a line with no technician on shift gets `no_tech_on_shift = 1` (status Escalated, level 2). On QN Lean:
1. A Maintenance Technician assigned to ALL lines of the plant (`lines: ["All"]`) but NOT on shift now can still acknowledge
   it: `PATCH /api/andons/:id/status {"status":"Acknowledged"}` answers 200 (expected 403).
2. A technician of ANOTHER line (Line 1 on a Line 3 andon) can act on it as well, through `plantTechMayAct` (any technician
   of the plant), and his alert list shows it as an active "raise" alert instead of "information only".

## Evidence
- Release validator, own API scenarios on the merged branch: "all-lines technician, off shift, PATCH Acknowledged" = 200 with
  the first fix and without it. Line 1 technician on the Line 3 no-technician andon = 200 without the first fix.
- `features/andon/server/index.js`, PATCH `/api/andons/:id/status`, the guard at about line 315:
  `inAssignment(req.user, {site, line}) || ms.plantTechMayAct(req.user, current)`. `inAssignment` is true for any technician
  assigned to the line (or to All), whatever his shift; `plantTechMayAct` is true for any technician of the plant.
- `features/andon/server/msAndon.js`: `plantTechMayAct` (about lines 61-65) and the technician alert in `register`
  (about line 162: `on = techsOnShift(...).some(me) || plantTechMayAct(u, a)`).

## Expected behaviour (user ruling MS 5, 2026-10-26: "No technician on shift: nobody else may fix it (no plant-wide fallback)")
- For an andon with `no_tech_on_shift = 1`, a Maintenance Technician may change its status (Acknowledged, In Progress,
  Resolved) ONLY when he is on shift for that andon's line NOW: `techsOnShift(andon.site, andon.line, now)` contains his
  username (`ms.techsOnShift` is already exported through `server/msFeatures`). Everyone else of that role gets 403 and the
  andon is not changed: a technician of another line, a technician assigned to All lines who is off shift, a technician of
  another plant.
- Screen and API must agree: the technician's alert (`GET /api/andons/alerts`) is an active alert (kind `raise`, or
  `acknowledged` once worked) exactly when the PATCH would be allowed for him; otherwise it is kind `info`, `read_only: true`.
  So `plantTechMayAct` must never grant rights (return false; keep the export and its signature, `server/msFeatures`
  re-exports it).
- Unchanged (neighbour behaviour, must keep working): an andon WITHOUT the flag keeps today's rule (a technician assigned to
  the line may act, on shift or not); other roles keep today's refusals (supervisor, operator: 403 by role); the Admin role
  and API-key calls keep today's behaviour (not part of this bug); the other routes of index.js are not touched; the status
  rules after the guard (409/400 answers) are not touched.

## Boundary (change ONLY these parts)
- `features/andon/server/index.js`: ONLY the route `PATCH /api/andons/:id/status` (about lines 303-316: the role check and
  the site/line guard). Nothing else in this file.
- `features/andon/server/msAndon.js`: `plantTechMayAct` (about lines 61-65) and, if needed, the technician alert decision in
  `register` (about lines 161-170). Nothing else.

Everything else in the slice is a STUB (fixed answers, same names) or a test: `server/*`, `server/platform/*`,
`features/storage/server/index.js`, `features/downtime/server/msDowntime.js`, `features/site-time/server/msTime.js`,
`tests/harness.js`. Do not change the stubs; the master drops them when merging. The stubs use one shared fake DB
(`server/msContext.js` `.db`, also behind `server/db.js`); the shift stub puts every moment in a scheduled shift of 8 h
from 06:00, so `shiftNoAt(now)` is 1, 2 or 3.

## Module test
`node --test tests/*.test.js` (Node 20+, no install; also `npm test`). Before the fix the tests marked BUG fail. After the
fix all tests pass. Add at least 5 test cases of your own in `tests/` (normal, edge, refusal, neighbour regression, role
variant), and >= 5 test sheets (QN Lean sheet format: md + json with `step_number`, `title`; every step runnable by a
tester on the app through the API or the screen, with role, input and expected answer; no step may call an internal
function or read source code).

## Return
Publish your fixed slice as a NEW public repo and send its name back as the result of this task (client app `result --repo`).
