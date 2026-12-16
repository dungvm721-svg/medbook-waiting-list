const { getClient } = require("../db/pool");
const slotRepository = require("../repositories/slotRepository");
const appointmentRepository = require("../repositories/appointmentRepository");
const { toInt, required } = require("../utils/validate");
const { httpError } = require("../errors");

function normalizeStatus(status) {
  if (!status) return undefined;
  if (!["available", "booked"].includes(status)) {
    throw httpError(400, "Trạng thái slot không hợp lệ");
  }
  return status;
}

async function listManageableSlots({ date }) {
  return slotRepository.listAllUpcoming({ date });
}

async function createSlot({ doctorId, date, startTime, endTime }) {
  return slotRepository.createSlot({
    doctorId: toInt(required(doctorId, "doctorId")),
    date: required(date, "date"),
    startTime: required(startTime, "startTime"),
    endTime: required(endTime, "endTime"),
    status: "available",
  });
}

async function updateSlotWithOutcome({ id, startTime, endTime, status }) {
  const slotId = toInt(id);
  const normalizedStatus = normalizeStatus(status);

  const client = await getClient();
  let reopened = false;
  try {
    await client.query("begin");
    const current = await slotRepository.findForUpdate(client, slotId);
    if (!current) throw httpError(404, "Không tìm thấy khung giờ");

    if (normalizedStatus === "available") {
      const active = await appointmentRepository.countActiveBySlot(slotId, client);
      if (active > 0) {
        throw httpError(409, "Không thể mở lại khung giờ đang có lịch hẹn");
      }
    }

    await slotRepository.updateSlotInTransaction(client, {
      id: slotId,
      startTime,
      endTime,
      status: normalizedStatus,
    });
    reopened = current.status === "booked" && normalizedStatus === "available";
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  const slot = await slotRepository.findDetailedById(slotId);
  return { slot, reopened };
}

async function updateSlot(params) {
  const { slot } = await updateSlotWithOutcome(params);
  return slot;
}

module.exports = { listManageableSlots, createSlot, updateSlot, updateSlotWithOutcome };
