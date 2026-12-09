// STUB of server/msContext (shared MS context; tests set .db). Fixed answers: every moment is in a scheduled shift of 8 h from 06:00.
const pass = (req, res, next) => next();
const ctx = { db: null, shiftPlans: () => [], planAt: () => ({ startH: 6, startM: 0, durMs: 8 * 3600000 }),
  inScheduledShift: () => true, shiftLabelAtWall: () => 'Shift 1', logAudit: () => {}, ANDON: {}, andonClockStartMs: () => 0,
  andonEscalationEvent: () => null, andonSeenMap: () => new Map(), andonSlaForPriority: () => 15, andonSlaStats: () => ({}),
  sweepAndonSla: () => {}, requireAuth: pass, forbidSystemAdmin: pass, scopedDb: () => ctx.db };
module.exports = ctx;
