const { getClient } = require("../db/pool");
const waitlistRepository = require("../repositories/waitlistRepository");
const offerRepository = require("../repositories/offerRepository");
const { toPositiveInt, required } = require("../utils/validate");
const { httpError } = require("../errors");

const VALID_PRIORITIES = new Set(["urgent", "high", "normal"]);
const VALID_TYPES = new Set(["in_person", "online"]);
const VALID_STATUSES = new Set(["waiting", "fulfilled", "cancelled"]);

function normalizePriority(priority) {
  if (priority === undefined || priority === null || priority === "") return "normal";
  if (!VALID_PRIORITIES.has(priority)) {
    throw httpError(400, "Mức độ ưu tiên không hợp lệ");
  }
  return priority;
}

function normalizePreferredType(preferredType) {
  if (preferredType === undefined || preferredType === null || preferredType === "") {
    return "in_person";
  }
  if (!VALID_TYPES.has(preferredType)) {
    throw httpError(400, "Hình thức khám không hợp lệ");
  }
  return preferredType;
}

function normalizeStatusFilter(status) {
  if (!status) return undefined;
  if (!VALID_STATUSES.has(status)) {
    throw httpError(400, "Trạng thái danh sách chờ không hợp lệ");
  }
  return status;
}

async function ensureReferencesExist({ patientId, specializationId, doctorId }) {
  const patient = await waitlistRepository.findPatientById(patientId);
  if (!patient) throw httpError(404, "Không tìm thấy bệnh nhân");

  const specialization = await waitlistRepository.findSpecializationById(specializationId);
  if (!specialization) throw httpError(404, "Không tìm thấy chuyên khoa");

  if (doctorId !== null) {
    const doctor = await waitlistRepository.findDoctorById(doctorId);
    if (!doctor) throw httpError(404, "Không tìm thấy bác sĩ");
    if (doctor.specializationId !== specializationId) {
      throw httpError(400, "Bác sĩ không thuộc chuyên khoa đã chọn");
    }
  }
}

async function createEntry({ patientId, specializationId, doctorId, priority, preferredType }) {
  const normalizedPatientId = toPositiveInt(required(patientId, "patientId"));
  const normalizedSpecId = toPositiveInt(required(specializationId, "specializationId"));
  if (!normalizedPatientId) throw httpError(400, "patientId không hợp lệ");
  if (!normalizedSpecId) throw httpError(400, "specializationId không hợp lệ");

  const hasDoctorId = doctorId !== undefined && doctorId !== null && doctorId !== "";
  const normalizedDoctorId = hasDoctorId ? toPositiveInt(doctorId) : null;
  if (hasDoctorId && !normalizedDoctorId) throw httpError(400, "doctorId không hợp lệ");

  const normalizedPriority = normalizePriority(priority);
  const normalizedType = normalizePreferredType(preferredType);

  await ensureReferencesExist({
    patientId: normalizedPatientId,
    specializationId: normalizedSpecId,
    doctorId: normalizedDoctorId,
  });

  try {
    return await waitlistRepository.createEntry({
      patientId: normalizedPatientId,
      specializationId: normalizedSpecId,
      doctorId: normalizedDoctorId,
      priority: normalizedPriority,
      preferredType: normalizedType,
    });
  } catch (error) {
    if (error.code === "23505") {
      throw httpError(409, "Bệnh nhân đã có trong danh sách chờ của chuyên khoa này");
    }
    throw error;
  }
}

async function listEntries({ status, specializationId } = {}) {
  const normalizedStatus = normalizeStatusFilter(status);
  let normalizedSpecId;
  if (specializationId !== undefined && specializationId !== null && specializationId !== "") {
    normalizedSpecId = toPositiveInt(specializationId);
    if (!normalizedSpecId) throw httpError(400, "specializationId không hợp lệ");
  }
  return waitlistRepository.listEntries({
    status: normalizedStatus,
    specializationId: normalizedSpecId,
  });
}

async function cancelEntry(id) {
  const entryId = toPositiveInt(id);
  if (!entryId) throw httpError(404, "Không tìm thấy mục trong danh sách chờ");

  const client = await getClient();
  let affectedSlotIds = [];
  try {
    await client.query("begin");
    // Thứ tự khóa toàn cục: appointment_offers -> waiting_list_entries (tránh AB-BA deadlock với acceptOffer).
    await offerRepository.lockPendingByWaitlistEntry(client, entryId);
    const entry = await waitlistRepository.findForUpdate(client, entryId);
    if (!entry) throw httpError(404, "Không tìm thấy mục trong danh sách chờ");
    if (entry.status !== "waiting") {
      throw httpError(409, "Chỉ hủy được mục đang ở trạng thái chờ");
    }

    const cancelledOffers = await offerRepository.cancelPendingByWaitlistEntry(client, entryId);
    await waitlistRepository.updateStatus(client, entryId, "cancelled");
    affectedSlotIds = [...new Set(cancelledOffers.map((item) => item.slotId))];
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  const entry = await waitlistRepository.findDetailedById(entryId);
  return { entry, affectedSlotIds };
}

module.exports = {
  createEntry,
  listEntries,
  cancelEntry,
};
