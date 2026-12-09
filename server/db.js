// STUB of server/db: every call goes to the one fake DB the tests put in server/msContext (.db).
const ctx = require('./msContext');
const db = { prepare: sql => ctx.db.prepare(sql) };
module.exports = db;
module.exports.masterDb = { prepare: sql => ctx.db.prepare(sql) };
