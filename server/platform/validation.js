// STUB of server/platform/validation
const badText = (v, max) => v !== undefined && v !== null && (typeof v !== 'string' || v.length > max);
module.exports = { badText, refuseNotText: () => false };
