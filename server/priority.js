// STUB of server/priority
module.exports = { PRIORITY_LABELS: ['P1 - Critical', 'P2 - High', 'P3 - Medium', 'P4 - Low'], priorityHasLabel: () => true,
  priorityLevel: p => Number(String(p || '').replace(/[^0-9]/g, '')) || 4 };
