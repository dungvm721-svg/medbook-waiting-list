const { getClient } = require("../db/pool");
const offerRepository = require("../repositories/offerRepository");
const waitlistRepository = require("../repositories/waitlistRepository");
const slotRepository = require("../repositories/slotRepository");
const appointmentRepository = require("../repositories/appointmentRepository");
const { toPositiveInt } = require("../utils/validate");
const { httpError } = require("../errors");

function assertOfferOwnership(offer, user) {
  if (!offer) throw httpError(404, "Không tìm thấy đề xuất");
  if (!user || user.role !== "patient" || offer.patientId !== user.patientId) {
    throw httpError(403, "Không đủ quyền");
  }
}

function createCascadeConflictError(message, cascadeSlotId) {
  const error = httpError(409, message);
  error.cascadeSlotId = cascadeSlotId;
  return error;
}

async function resolveAcceptInTransaction(client, { offerId, slotId, user }) {
  // Thứ tự khóa toàn cục: slots -> appointment_offers -> waiting_list_entries (chống deadlock).
  const slot = await slotRepository.findForUpdate(client, slotId);
  const offer = await offerRepository.findForUpdate(client, offerId);
  assertOfferOwnership(offer, user);

  if (offer.status === "expired" || (offer.status === "pending" && offer.isExpired)) {
    if (offer.status === "pending") {
      await offerRepository.updateStatus(client, offerId, "expired");
    }
    return { commit: true, error: createCascadeConflictError("Đề xuất đã hết hạn", offer.slotId) };
  }

  if (offer.status !== "pending") {
    return { commit: false, error: httpError(409, "Đề xuất không còn ở trạng thái chờ phản hồi") };
  }

  if (!slot || slot.status !== "available") {
    await offerRepository.updateStatus(client, offerId, "cancelled");
    return { commit: true, error: httpError(409, "Khung giờ không còn khả dụng") };
  }

  const hasOverlap = await appointmentRepository.hasOverlappingActiveAppointment(client, {
    patientId: offer.patientId,
    slotId: offer.slotId,
  });
  if (hasOverlap) {
    await offerRepository.updateStatus(client, offerId, "cancelled");
    return {
      commit: true,
      error: createCascadeConflictError("Bạn đã có lịch khám trùng khung giờ này", offer.slotId),
    };
  }

  await offerRepository.lockPendingByWaitlistEntry(client, offer.waitlistEntryId);
  const entry = await waitlistRepository.findForUpdate(client, offer.waitlistEntryId);
  if (!entry || entry.status !== "waiting") {
    await offerRepository.updateStatus(client, offerId, "cancelled");
    return {
      commit: true,
      error: createCascadeConflictError("Mục danh sách chờ không còn hiệu lực", offer.slotId),
    };
  }

  await slotRepository.updateStatus(client, offer.slotId, "booked");
  const created = await appointmentRepository.create(client, {
    patientId: offer.patientId,
    slotId: offer.slotId,
    type: entry.preferredType,
  });
  await offerRepository.updateStatus(client, offerId, "accepted");
  const cancelledSiblings = await offerRepository.cancelPendingByWaitlistEntry(
    client,
    entry.id,
    offerId,
  );
  await waitlistRepository.updateStatus(client, entry.id, "fulfilled");

  return {
    commit: true,
    appointmentId: created.id,
    releasedSlotIds: [...new Set(cancelledSiblings.map((item) => item.slotId))],
  };
}

async function listMyOffers(user) {
  if (!user || user.role !== "patient" || !user.patientId) {
    throw httpError(403, "Không đủ quyền");
  }
  return offerRepository.listByPatient(user.patientId);
}

async function acceptOffer({ offerId, user }) {
  const id = toPositiveInt(offerId);
  if (!id) throw httpError(404, "Không tìm thấy đề xuất");

  const preview = await offerRepository.findBasicById(id);
  assertOfferOwnership(preview, user);

  const client = await getClient();
  let outcome;
  try {
    await client.query("begin");
    outcome = await resolveAcceptInTransaction(client, {
      offerId: id,
      slotId: preview.slotId,
      user,
    });
    await client.query(outcome.commit ? "commit" : "rollback");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    if (error.code === "23505") {
      throw httpError(409, "Khung giờ không còn khả dụng");
    }
    throw error;
  } finally {
    client.release();
  }

  if (outcome.error) throw outcome.error;

  const [offer, appointment] = await Promise.all([
    offerRepository.findDetailedById(id),
    appointmentRepository.findDetailedById(outcome.appointmentId),
  ]);
  return { offer, appointment, releasedSlotIds: outcome.releasedSlotIds || [] };
}

async function declineOffer({ offerId, user }) {
  const id = toPositiveInt(offerId);
  if (!id) throw httpError(404, "Không tìm thấy đề xuất");

  const existing = await offerRepository.findBasicById(id);
  assertOfferOwnership(existing, user);

  if (existing.status === "expired" || (existing.status === "pending" && existing.isExpired)) {
    const expired = await offerRepository.expireIfOverdue(id);
    throw createCascadeConflictError("Đề xuất đã hết hạn", expired ? expired.slotId : existing.slotId);
  }

  const updated = await offerRepository.declinePendingIfValid(id);
  if (!updated) {
    throw httpError(409, "Đề xuất không còn ở trạng thái chờ phản hồi");
  }

  const offer = await offerRepository.findDetailedById(id);
  return { offer, slotId: updated.slotId };
}

module.exports = {
  listMyOffers,
  acceptOffer,
  declineOffer,
};
