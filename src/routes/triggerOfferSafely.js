const offerEngineService = require("../services/offerEngineService");

async function triggerOfferSafely(slotId, source) {
  try {
    return await offerEngineService.tryCreateOfferForSlot(slotId);
  } catch (error) {
    console.error(`[${source}] Lỗi Offer Engine cho slot ${slotId}:`, error);
    return null;
  }
}

module.exports = { triggerOfferSafely };
