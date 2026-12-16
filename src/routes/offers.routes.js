const express = require("express");
const offerService = require("../services/offerService");
const { triggerOfferSafely } = require("./triggerOfferSafely");
const { demoAuth } = require("../middleware/demoAuth");
const { requireRole } = require("../middleware/requireRole");

const router = express.Router();

router.get("/my-offers", demoAuth, requireRole("patient"), async (req, res, next) => {
  try {
    res.json({ data: await offerService.listMyOffers(req.user) });
  } catch (error) {
    next(error);
  }
});

router.post("/offers/:id/accept", demoAuth, requireRole("patient"), async (req, res, next) => {
  try {
    const { offer, appointment, releasedSlotIds } = await offerService.acceptOffer({
      offerId: req.params.id,
      user: req.user,
    });
    for (const slotId of releasedSlotIds) {
      await triggerOfferSafely(slotId, "offers.routes");
    }
    res.json({ data: { offer, appointment } });
  } catch (error) {
    if (error.cascadeSlotId) {
      await triggerOfferSafely(error.cascadeSlotId, "offers.routes");
    }
    next(error);
  }
});

router.post("/offers/:id/decline", demoAuth, requireRole("patient"), async (req, res, next) => {
  try {
    const { offer, slotId } = await offerService.declineOffer({
      offerId: req.params.id,
      user: req.user,
    });
    await triggerOfferSafely(slotId, "offers.routes");
    res.json({ data: offer });
  } catch (error) {
    if (error.cascadeSlotId) {
      await triggerOfferSafely(error.cascadeSlotId, "offers.routes");
    }
    next(error);
  }
});

module.exports = router;
