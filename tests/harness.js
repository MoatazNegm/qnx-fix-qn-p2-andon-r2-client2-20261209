// Slice test harness (stubs only): a fake express app that records routes, a fake DB with fixed answers,
// and a fake ctx. Nothing here is QN Lean code; the master drops it at merge time.
'use strict';
function fakeApp() {
  const routes = [];
  const add = m => (path, ...h) => routes.push({ m, path, h });
  const app = { get: add('GET'), post: add('POST'), put: add('PUT'), patch: add('PATCH'), delete: add('DELETE'), use() {} };
  app.call = (m, path, { user = null, body = {}, query = {}, params = {} } = {}) => new Promise((resolve) => {
    const r = routes.find(x => x.m === m && x.path === path);
    if (!r) return resolve({ status: 404, body: { error: 'no route ' + m + ' ' + path } });
    const req = { user, body, query, params, headers: {} };
    let status = 200;
    const res = { status(s) { status = s; return res; }, json(b) { resolve({ status, body: b }); return res; },
      send(b) { resolve({ status, body: b }); return res; }, end() { resolve({ status, body: null }); return res; } };
    let i = 0;
    const next = () => { const f = r.h[i++]; if (f) { try { f(req, res, next); } catch (e) { resolve({ status: 500, body: { error: String(e && e.message) } }); } } };
    next();
  });
  return app;
}
// rules: [[RegExp, {all, get, run}]] first match wins; default all -> [], get -> undefined, run -> {changes: 1}
function fakeDb(rules = []) {
  const log = [];
  return { log, prepare(sql) {
    const hit = rules.find(([re]) => re.test(sql));
    const h = (hit && hit[1]) || {};
    return { all: (...a) => { log.push(['all', sql, a]); return h.all ? h.all(...a) : []; },
      get: (...a) => { log.push(['get', sql, a]); return h.get ? h.get(...a) : undefined; },
      run: (...a) => { log.push(['run', sql, a]); return h.run ? h.run(...a) : { changes: 1, lastInsertRowid: 1 }; } };
  } };
}
const pass = (req, res, next) => next();
module.exports = { fakeApp, fakeDb, pass };
