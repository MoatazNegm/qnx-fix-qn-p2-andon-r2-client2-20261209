// STUB of server/msFeatures (the MS hub): re-exports the andon MS functions of the real msAndon.js in this slice.
const andon = require('../features/andon/server/msAndon');
const { truthy } = require('./platform/msUtil');
module.exports = Object.assign(() => {}, { onAndonRaised: andon.onAndonRaised, onAndonResolved: andon.onAndonResolved,
  onAndonReopened: andon.onAndonReopened, plantTechMayAct: andon.plantTechMayAct, shiftNoAt: andon.shiftNoAt,
  techsOnShift: andon.techsOnShift, noTechOnShift: andon.noTechOnShift, runningProduct: andon.runningProduct, truthy });
