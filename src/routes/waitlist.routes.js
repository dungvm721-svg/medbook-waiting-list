const express = require("express");
const waitlistService = require("../services/waitlistService");
const { triggerOfferSafely } = require("./triggerOfferSafely");
const { demoAuth } = require("../middleware/demoAuth");
const { requireRole } = require("../middleware/requireRole");

const router = express.Router();

router.post("/waiting-list", demoAuth, requireRole("staff"), async (req, res, next) => {
  try {
    const entry = await waitlistService.createEntry({
      patientId: req.body.patientId,
      specializationId: req.body.specializationId,
      doctorId: req.body.doctorId,
      priority: req.body.priority,
      preferredType: req.body.preferredType,
    });
    res.status(201).json({ data: entry });
  } catch (error) {
    next(error);
  }
});

router.get("/waiting-list", demoAuth, requireRole("staff"), async (req, res, next) => {
  try {
    const entries = await waitlistService.listEntries({
      status: req.query.status,
      specializationId: req.query.specializationId,
    });
    res.json({ data: entries });
  } catch (error) {
    next(error);
  }
});

router.post("/waiting-list/:id/cancel", demoAuth, requireRole("staff"), async (req, res, next) => {
  try {
    const { entry, affectedSlotIds } = await waitlistService.cancelEntry(req.params.id);
    for (const slotId of affectedSlotIds) {
      await triggerOfferSafely(slotId, "waitlist.routes");
    }
    res.json({ data: entry });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
