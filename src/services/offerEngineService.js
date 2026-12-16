const { getClient } = require("../db/pool");
const offerRepository = require("../repositories/offerRepository");
const waitlistRepository = require("../repositories/waitlistRepository");
const appointmentRepository = require("../repositories/appointmentRepository");
const { toPositiveInt } = require("../utils/validate");

const DEFAULT_OFFER_TTL_MINUTES = 15;
const DEFAULT_MIN_LEAD_MINUTES = 30;
const DEFAULT_CLINIC_TIMEZONE = "Asia/Ho_Chi_Minh";
const MAX_CANDIDATE_RETRIES = 3;

function parseIntEnv(name, fallback, { min = 1 } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

function resolveOfferConfig() {
  return {
    ttlMinutes: parseIntEnv("OFFER_TTL_MINUTES", DEFAULT_OFFER_TTL_MINUTES, { min: 1 }),
    minLeadMinutes: parseIntEnv("OFFER_MIN_LEAD_MINUTES", DEFAULT_MIN_LEAD_MINUTES, { min: 0 }),
    clinicTimezone: (process.env.CLINIC_TIMEZONE || DEFAULT_CLINIC_TIMEZONE).trim(),
  };
}

async function selectAndLockEligibleCandidate(client, slot) {
  for (let attempt = 0; attempt < MAX_CANDIDATE_RETRIES; attempt += 1) {
    const candidate = await offerRepository.findTopEligibleCandidate(client, slot);
    if (!candidate) return null;

    await offerRepository.acquirePatientAdvisoryLock(client, candidate.patientId);
    const entry = await waitlistRepository.findForUpdate(client, candidate.waitlistEntryId);
    if (!entry || entry.status !== "waiting") continue;

    const [hasApptOverlap, hasOfferOverlap] = await Promise.all([
      appointmentRepository.hasOverlappingActiveAppointment(client, {
        patientId: candidate.patientId,
        slotId: slot.id,
      }),
      offerRepository.hasOverlappingPendingOffer(client, {
        patientId: candidate.patientId,
        date: slot.date,
        startTime: slot.startTime,
        endTime: slot.endTime,
      }),
    ]);

    if (!hasApptOverlap && !hasOfferOverlap) {
      return candidate;
    }
  }
  return null;
}

async function tryCreateOfferForSlot(slotId) {
  const normalizedSlotId = toPositiveInt(slotId);
  if (!normalizedSlotId) return null;

  const config = resolveOfferConfig();
  const client = await getClient();
  let createdOfferId = null;

  try {
    await client.query("begin");
    const slot = await offerRepository.lockOfferableSlot(client, normalizedSlotId, {
      clinicTimezone: config.clinicTimezone,
      minLeadMinutes: config.minLeadMinutes,
    });
    if (!slot) {
      await client.query("rollback");
      return null;
    }

    const candidate = await selectAndLockEligibleCandidate(client, slot);
    if (!candidate) {
      await client.query("rollback");
      return null;
    }

    const created = await offerRepository.createPendingOfferInTransaction(client, {
      waitlistEntryId: candidate.waitlistEntryId,
      patientId: candidate.patientId,
      slotId: slot.id,
      ttlMinutes: config.ttlMinutes,
    });
    await client.query("commit");
    createdOfferId = created.id;
  } catch (error) {
    await client.query("rollback").catch(() => {});
    if (error.code === "23505") return null;
    throw error;
  } finally {
    client.release();
  }

  return offerRepository.findDetailedById(createdOfferId);
}

async function sweepExpiredOffers() {
  const expiredOffers = await offerRepository.expireOverduePendingOffers();
  const uniqueSlotIds = [...new Set(expiredOffers.map((item) => item.slotId))];
  const createdOffers = [];

  for (const slotId of uniqueSlotIds) {
    try {
      const nextOffer = await tryCreateOfferForSlot(slotId);
      if (nextOffer) createdOffers.push(nextOffer);
    } catch (error) {
      console.error(`[offerSweeper] Lỗi cascade cho slot ${slotId}:`, error);
    }
  }

  return {
    expiredCount: expiredOffers.length,
    cascadedCount: createdOffers.length,
    createdOffers,
  };
}

module.exports = {
  resolveOfferConfig,
  tryCreateOfferForSlot,
  sweepExpiredOffers,
};
