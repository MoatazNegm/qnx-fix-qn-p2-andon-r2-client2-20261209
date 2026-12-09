// STUB of server/platform/msUtil (same names, simple fixed behaviour). The master drops it at merge time.
const R2 = n => Math.round(n * 100) / 100;
const pj = v => { if (Array.isArray(v)) return v; try { return v ? JSON.parse(v) : []; } catch (e) { return []; } };
const localDate = ms => new Date(ms).toISOString().slice(0, 10);
const localHHMM = ms => new Date(ms).toISOString().slice(11, 16);
const isoNow = () => new Date().toISOString();
const truthy = v => v === true || v === 1 || v === '1' || v === 'true';
const lineMatch = (a, b) => !!a && !!b && (a === 'All' || a === b || String(b).startsWith(String(a) + ' ') || String(a).startsWith(String(b) + ' '));
module.exports = { R2, pj, localDate, localHHMM, isoNow, truthy, lineMatch };
