// STUB of server/auth: the tests put the user on req.user themselves.
const pass = (req, res, next) => next();
module.exports = { requireAuth: pass, requireRole: () => pass };
