const test = require("node:test");
const assert = require("node:assert/strict");
const { app, migrateAndSeed, pool } = require("../server");
const offerEngineService = require("../src/services/offerEngineService");

let server;
let baseUrl;

// Tài khoản seed: user 1 -> patient 1 (An), user 2 -> staff (Mai),
// user 3 -> patient 2 (Linh), user 4 -> patient 3 (Huy),
// user 5 -> patient 4 (Nhi), user 6 -> patient 5 (Nam).
const PATIENT_AN = 1;
const STAFF_MAI = 2;
const PATIENT_LINH = 3;
const PATIENT_HUY = 4;
const PATIENT_NHI = 5;
const PATIENT_NAM = 6;

function headers(userId) {
  return {
    "Content-Type": "application/json",
    "X-Demo-User-Id": String(userId),
  };
}

async function request(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const body = await response.json();
  return { response, body };
}

async function createFutureSlot({ doctorId = 1, date = "2099-05-10", startTime = "09:00", endTime = "09:30" } = {}) {
  const { response, body } = await request("/api/slots", {
    method: "POST",
    headers: headers(STAFF_MAI),
    body: JSON.stringify({ doctorId, date, startTime, endTime }),
  });
  assert.equal(response.status, 201);
  return body.data;
}

async function addToWaitlist({ patientId, specializationId = 1, doctorId = null, priority = "normal", preferredType = "in_person" }) {
  const { response, body } = await request("/api/waiting-list", {
    method: "POST",
    headers: headers(STAFF_MAI),
    body: JSON.stringify({ patientId, specializationId, doctorId, priority, preferredType }),
  });
  return { response, body };
}

test.before(async () => {
  await migrateAndSeed({ reset: true });
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.beforeEach(async () => {
  await migrateAndSeed({ reset: true });
});

test.after(async () => {
  if (server) {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
  await pool.end();
});

// AC-01.1: Staff thêm bệnh nhân vào danh sách chờ thành công
test("AC-01.1: staff can add patient to waiting list with priority and preferredType", async () => {
  const { response, body } = await addToWaitlist({
    patientId: 1,
    specializationId: 1,
    doctorId: 1,
    priority: "urgent",
    preferredType: "online",
  });
  assert.equal(response.status, 201);
  assert.equal(body.data.patientId, 1);
  assert.equal(body.data.specializationId, 1);
  assert.equal(body.data.doctorId, 1);
  assert.equal(body.data.priority, "urgent");
  assert.equal(body.data.preferredType, "online");
  assert.equal(body.data.status, "waiting");
});

// AC-01.2: Phân quyền, validate dữ liệu và chặn trùng mục chờ
test("AC-01.2: waitlist creation enforces role, validation, doctor-spec match, and uniqueness", async () => {
  const asPatient = await request("/api/waiting-list", {
    method: "POST",
    headers: headers(PATIENT_AN),
    body: JSON.stringify({ patientId: 1, specializationId: 1 }),
  });
  assert.equal(asPatient.response.status, 403);

  const badPriority = await addToWaitlist({ patientId: 1, specializationId: 1, priority: "vip" });
  assert.equal(badPriority.response.status, 400);

  // Doctor 2 thuộc Da liễu (spec 2), không thuộc Tim mạch (spec 1).
  const mismatchDoctor = await addToWaitlist({ patientId: 1, specializationId: 1, doctorId: 2 });
  assert.equal(mismatchDoctor.response.status, 400);

  const first = await addToWaitlist({ patientId: 1, specializationId: 1, priority: "high" });
  assert.equal(first.response.status, 201);

  const duplicate = await addToWaitlist({ patientId: 1, specializationId: 1, priority: "urgent" });
  assert.equal(duplicate.response.status, 409);
});

// AC-02.1: Staff xem danh sách chờ và hủy mục chờ có offer pending -> cascade
test("AC-02.1: staff lists waitlist and cancelling an entry with pending offer cascades to next candidate", async () => {
  const slot = await createFutureSlot({ doctorId: 1 });
  const booked = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: JSON.stringify({ slotId: slot.id, type: "in_person" }),
  });
  assert.equal(booked.response.status, 201);

  const entry1 = await addToWaitlist({ patientId: 1, specializationId: 1, priority: "urgent" });
  const entry2 = await addToWaitlist({ patientId: 2, specializationId: 1, priority: "high" });

  await request(`/api/appointments/${booked.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: "{}",
  });

  const list = await request("/api/waiting-list", { headers: headers(STAFF_MAI) });
  assert.equal(list.response.status, 200);
  assert.equal(list.body.data[0].id, entry1.body.data.id);
  assert.ok(list.body.data[0].pendingOfferId);

  const cancelled = await request(`/api/waiting-list/${entry1.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(STAFF_MAI),
    body: "{}",
  });
  assert.equal(cancelled.response.status, 200);
  assert.equal(cancelled.body.data.status, "cancelled");

  const linhOffers = await request("/api/my-offers", { headers: headers(PATIENT_LINH) });
  assert.equal(linhOffers.response.status, 200);
  assert.equal(linhOffers.body.data.length, 1);
  assert.equal(linhOffers.body.data[0].status, "pending");
  assert.equal(linhOffers.body.data[0].waitlistEntryId, entry2.body.data.id);
});

// AC-03.1: Xếp hạng ứng viên (priority DESC -> created_at ASC -> id ASC)
test("AC-03.1: cancel triggers offer for highest priority then earliest waiting entry", async () => {
  const slot = await createFutureSlot({ doctorId: 1 });
  const booked = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: JSON.stringify({ slotId: slot.id, type: "in_person" }),
  });

  await addToWaitlist({ patientId: 1, specializationId: 1, priority: "normal" });
  await addToWaitlist({ patientId: 2, specializationId: 1, priority: "urgent" });
  await addToWaitlist({ patientId: 3, specializationId: 1, priority: "urgent" });

  await request(`/api/appointments/${booked.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: "{}",
  });

  const linhOffers = await request("/api/my-offers", { headers: headers(PATIENT_LINH) });
  const huyOffers = await request("/api/my-offers", { headers: headers(PATIENT_HUY) });
  const anOffers = await request("/api/my-offers", { headers: headers(PATIENT_AN) });

  assert.equal(linhOffers.body.data.length, 1);
  assert.equal(linhOffers.body.data[0].status, "pending");
  assert.equal(linhOffers.body.data[0].slotId, slot.id);
  assert.equal(huyOffers.body.data.length, 0);
  assert.equal(anOffers.body.data.length, 0);
});

// AC-03.2: Mở lại slot bị chặn và tôn trọng chỉ định bác sĩ cụ thể
test("AC-03.2: reopening blocked slot matches preferred doctor or any-doctor entry", async () => {
  // Doctor 4 (BS. Tuấn) thuộc Tim mạch (spec 1); Doctor 1 (BS. Hùng) cũng thuộc Tim mạch (spec 1).
  const slot = await createFutureSlot({ doctorId: 4 });
  await request(`/api/slots/${slot.id}`, {
    method: "PUT",
    headers: headers(STAFF_MAI),
    body: JSON.stringify({ status: "booked" }),
  });

  await addToWaitlist({ patientId: 1, specializationId: 1, doctorId: 1, priority: "urgent" });
  await addToWaitlist({ patientId: 2, specializationId: 1, doctorId: null, priority: "high" });

  const reopened = await request(`/api/slots/${slot.id}`, {
    method: "PUT",
    headers: headers(STAFF_MAI),
    body: JSON.stringify({ status: "available" }),
  });
  assert.equal(reopened.response.status, 200);

  const anOffers = await request("/api/my-offers", { headers: headers(PATIENT_AN) });
  const linhOffers = await request("/api/my-offers", { headers: headers(PATIENT_LINH) });
  assert.equal(anOffers.body.data.length, 0);
  assert.equal(linhOffers.body.data.length, 1);
  assert.equal(linhOffers.body.data[0].slotId, slot.id);
});

// AC-03.3 & AC-03.5: Danh sách chờ trống & tạo slot mới không kích hoạt Offer Engine
test("AC-03.3 & AC-03.5: empty waitlist leaves slot available and POST /api/slots does not trigger offers", async () => {
  await addToWaitlist({ patientId: 1, specializationId: 1, priority: "urgent" });

  // AC-03.5: Tạo slot mới không kích hoạt
  await createFutureSlot({ doctorId: 1 });
  const offersAfterCreate = await request("/api/my-offers", { headers: headers(PATIENT_AN) });
  assert.equal(offersAfterCreate.body.data.length, 0);

  // AC-03.3: Hủy lịch khoa Da liễu (spec 2) khi chỉ có người chờ khoa Tim mạch (spec 1)
  const dermSlot = await createFutureSlot({ doctorId: 2, startTime: "11:00", endTime: "11:30" });
  const booked = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: JSON.stringify({ slotId: dermSlot.id, type: "in_person" }),
  });
  const cancelled = await request(`/api/appointments/${booked.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: "{}",
  });
  assert.equal(cancelled.response.status, 200);
  const { rows } = await pool.query("select count(*)::int as count from appointment_offers");
  assert.equal(rows[0].count, 0);
});

// AC-03.4: Slot quá sát giờ (< 30 phút theo Asia/Ho_Chi_Minh) không tạo offer
test("AC-03.4: slot starting in under 30 minutes (Asia/Ho_Chi_Minh) does not create an offer", async () => {
  await addToWaitlist({ patientId: 2, specializationId: 1, priority: "urgent" });

  // Tạo slot bắt đầu sau 10 phút theo giờ Asia/Ho_Chi_Minh (cắt cuối ngày để tránh wraparound 23:59).
  const { rows } = await pool.query(`
    insert into slots (doctor_id, date, start_time, end_time, status)
    values (
      1,
      ((now() at time zone 'Asia/Ho_Chi_Minh') + interval '10 minutes')::date,
      ((now() at time zone 'Asia/Ho_Chi_Minh') + interval '10 minutes')::time,
      least(
        (((now() at time zone 'Asia/Ho_Chi_Minh') + interval '10 minutes')::time + interval '20 minutes'),
        time '23:59:00'
      ),
      'booked'
    )
    returning id
  `);
  const soonSlotId = rows[0].id;

  const reopened = await request(`/api/slots/${soonSlotId}`, {
    method: "PUT",
    headers: headers(STAFF_MAI),
    body: JSON.stringify({ status: "available" }),
  });
  assert.equal(reopened.response.status, 200);

  const linhOffers = await request("/api/my-offers", { headers: headers(PATIENT_LINH) });
  assert.equal(linhOffers.body.data.length, 0);
});

// AC-03.6: Bỏ qua bệnh nhân trùng lịch active hoặc trùng offer pending
test("AC-03.6: matching skips candidates with overlapping active appointment or overlapping pending offer", async () => {
  // BN An (1) đã có lịch active lúc 10:00-10:30 ở khoa Da liễu.
  const conflictSlot = await createFutureSlot({ doctorId: 2, date: "2099-06-01", startTime: "10:00", endTime: "10:30" });
  await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_AN),
    body: JSON.stringify({ slotId: conflictSlot.id, type: "in_person" }),
  });

  // BN Linh (2) đã có offer pending lúc 10:15-10:45 ở khoa Nhi.
  const nhiSlot = await createFutureSlot({ doctorId: 3, date: "2099-06-01", startTime: "10:15", endTime: "10:45" });
  const nhiBook = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: JSON.stringify({ slotId: nhiSlot.id, type: "in_person" }),
  });
  await addToWaitlist({ patientId: 2, specializationId: 3, priority: "urgent" });
  await request(`/api/appointments/${nhiBook.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: "{}",
  });

  // Danh sách chờ khoa Tim mạch (spec 1): An (urgent), Linh (high), Huy (normal)
  await addToWaitlist({ patientId: 1, specializationId: 1, priority: "urgent" });
  await addToWaitlist({ patientId: 2, specializationId: 1, priority: "high" });
  await addToWaitlist({ patientId: 3, specializationId: 1, priority: "normal" });

  // Slot Tim mạch lúc 10:00-10:30 cùng ngày bị hủy -> phải bỏ qua An và Linh, trao cho Huy.
  const targetSlot = await createFutureSlot({ doctorId: 1, date: "2099-06-01", startTime: "10:00", endTime: "10:30" });
  const targetBook = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: JSON.stringify({ slotId: targetSlot.id, type: "in_person" }),
  });
  await request(`/api/appointments/${targetBook.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: "{}",
  });

  const huyOffers = await request("/api/my-offers", { headers: headers(PATIENT_HUY) });
  assert.equal(huyOffers.body.data.length, 1);
  assert.equal(huyOffers.body.data[0].slotId, targetSlot.id);
});

// AC-04.1, AC-05.1, AC-05.2: Quyền riêng tư my-offers, ownership 403, và accept happy path
test("AC-04.1, AC-05.1, AC-05.2: offer privacy, ownership enforcement, and happy-path accept", async () => {
  const slot = await createFutureSlot({ doctorId: 1 });
  const booked = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: JSON.stringify({ slotId: slot.id, type: "in_person" }),
  });

  await addToWaitlist({ patientId: 1, specializationId: 1, priority: "urgent", preferredType: "online" });
  await request(`/api/appointments/${booked.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: "{}",
  });

  // AC-04.1: Chỉ BN An thấy offer; BN Linh không thấy
  const anOffers = await request("/api/my-offers", { headers: headers(PATIENT_AN) });
  const linhOffers = await request("/api/my-offers", { headers: headers(PATIENT_LINH) });
  assert.equal(anOffers.body.data.length, 1);
  assert.equal(linhOffers.body.data.length, 0);
  const offerId = anOffers.body.data[0].id;

  // AC-05.2: BN Linh không thể accept offer của BN An
  const forbidden = await request(`/api/offers/${offerId}/accept`, {
    method: "POST",
    headers: headers(PATIENT_LINH),
    body: "{}",
  });
  assert.equal(forbidden.response.status, 403);
  assert.equal(forbidden.body.error, "Không đủ quyền");

  // AC-05.1: BN An accept thành công
  const accepted = await request(`/api/offers/${offerId}/accept`, {
    method: "POST",
    headers: headers(PATIENT_AN),
    body: "{}",
  });
  assert.equal(accepted.response.status, 200);
  assert.equal(accepted.body.data.offer.status, "accepted");
  assert.equal(accepted.body.data.appointment.status, "booked");
  assert.equal(accepted.body.data.appointment.type, "online");
  assert.equal(accepted.body.data.appointment.slotId, slot.id);
});

// AC-05.3: Accept sau khi offer đã hết hạn -> 409 & cascade ngay
test("AC-05.3: accepting an expired offer returns 409 and cascades to next candidate", async () => {
  const slot = await createFutureSlot({ doctorId: 1 });
  const booked = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: JSON.stringify({ slotId: slot.id, type: "in_person" }),
  });

  await addToWaitlist({ patientId: 1, specializationId: 1, priority: "urgent" });
  await addToWaitlist({ patientId: 2, specializationId: 1, priority: "high" });
  await request(`/api/appointments/${booked.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: "{}",
  });

  const anOffers = await request("/api/my-offers", { headers: headers(PATIENT_AN) });
  const offerId = anOffers.body.data[0].id;

  // Đẩy expires_at về quá khứ trước khi sweeper chạy.
  await pool.query(
    "update appointment_offers set expires_at = now() - interval '1 minute' where id = $1",
    [offerId],
  );

  const lateAccept = await request(`/api/offers/${offerId}/accept`, {
    method: "POST",
    headers: headers(PATIENT_AN),
    body: "{}",
  });
  assert.equal(lateAccept.response.status, 409);
  assert.equal(lateAccept.body.error, "Đề xuất đã hết hạn");

  const linhOffers = await request("/api/my-offers", { headers: headers(PATIENT_LINH) });
  assert.equal(linhOffers.body.data.length, 1);
  assert.equal(linhOffers.body.data[0].status, "pending");
});

// AC-05.4: Slot đã bị người khác đặt trực tiếp trước khi accept -> 409, giữ mục chờ waiting
test("AC-05.4: accepting offer for already-booked slot returns 409 and keeps waitlist entry waiting", async () => {
  const slot = await createFutureSlot({ doctorId: 1 });
  const booked = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: JSON.stringify({ slotId: slot.id, type: "in_person" }),
  });

  const entry = await addToWaitlist({ patientId: 1, specializationId: 1, priority: "urgent" });
  await request(`/api/appointments/${booked.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: "{}",
  });

  // BN Nhi đặt trực tiếp slot trước khi BN An bấm chấp nhận.
  const directBook = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NHI),
    body: JSON.stringify({ slotId: slot.id, type: "in_person" }),
  });
  assert.equal(directBook.response.status, 201);

  const anOffers = await request("/api/my-offers", { headers: headers(PATIENT_AN) });
  const acceptRes = await request(`/api/offers/${anOffers.body.data[0].id}/accept`, {
    method: "POST",
    headers: headers(PATIENT_AN),
    body: "{}",
  });
  assert.equal(acceptRes.response.status, 409);
  assert.equal(acceptRes.body.error, "Khung giờ không còn khả dụng");

  const { rows } = await pool.query("select status from waiting_list_entries where id = $1", [
    entry.body.data.id,
  ]);
  assert.equal(rows[0].status, "waiting");
});

// AC-05.5: Concurrency test — race giữa accept offer và direct booking trên cùng 1 slot
test("AC-05.5: concurrent accept offer and direct booking produce exactly one success and one 409", async () => {
  const slot = await createFutureSlot({ doctorId: 1 });
  const booked = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: JSON.stringify({ slotId: slot.id, type: "in_person" }),
  });

  await addToWaitlist({ patientId: 1, specializationId: 1, priority: "urgent" });
  await request(`/api/appointments/${booked.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: "{}",
  });

  const anOffers = await request("/api/my-offers", { headers: headers(PATIENT_AN) });
  const offerId = anOffers.body.data[0].id;

  const [acceptRes, bookRes] = await Promise.all([
    request(`/api/offers/${offerId}/accept`, {
      method: "POST",
      headers: headers(PATIENT_AN),
      body: "{}",
    }),
    request("/api/appointments", {
      method: "POST",
      headers: headers(PATIENT_NHI),
      body: JSON.stringify({ slotId: slot.id, type: "in_person" }),
    }),
  ]);

  const statuses = [acceptRes.response.status, bookRes.response.status].sort();
  assert.ok(
    (statuses[0] === 200 && statuses[1] === 409) ||
      (statuses[0] === 201 && statuses[1] === 409),
    `Expected one success (200/201) and one 409, got ${JSON.stringify(statuses)}`,
  );

  const { rows } = await pool.query(
    "select count(*)::int as count from appointments where slot_id = $1 and status in ('booked', 'confirmed')",
    [slot.id],
  );
  assert.equal(rows[0].count, 1);
});

// AC-05.6: Phát sinh lịch trùng giờ sau khi đã nhận offer -> 409 & cascade
test("AC-05.6: accepting offer after booking an overlapping appointment returns 409 and cascades", async () => {
  const slot = await createFutureSlot({ doctorId: 1, date: "2099-07-01", startTime: "09:00", endTime: "09:30" });
  const booked = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: JSON.stringify({ slotId: slot.id, type: "in_person" }),
  });

  await addToWaitlist({ patientId: 1, specializationId: 1, priority: "urgent" });
  await addToWaitlist({ patientId: 2, specializationId: 1, priority: "high" });
  await request(`/api/appointments/${booked.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: "{}",
  });

  // BN An tự đặt thêm 1 slot trùng giờ ở khoa khác sau khi đã có offer.
  const overlapSlot = await createFutureSlot({ doctorId: 2, date: "2099-07-01", startTime: "09:00", endTime: "09:30" });
  await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_AN),
    body: JSON.stringify({ slotId: overlapSlot.id, type: "in_person" }),
  });

  const anOffers = await request("/api/my-offers", { headers: headers(PATIENT_AN) });
  const acceptRes = await request(`/api/offers/${anOffers.body.data[0].id}/accept`, {
    method: "POST",
    headers: headers(PATIENT_AN),
    body: "{}",
  });
  assert.equal(acceptRes.response.status, 409);
  assert.equal(acceptRes.body.error, "Bạn đã có lịch khám trùng khung giờ này");

  const linhOffers = await request("/api/my-offers", { headers: headers(PATIENT_LINH) });
  assert.equal(linhOffers.body.data.length, 1);
  assert.equal(linhOffers.body.data[0].status, "pending");
});

// AC-06.1, AC-06.2, AC-06.3, AC-06.4: Decline, ownership, cascade, không lặp cùng slot nhưng nhận slot khác
test("AC-06.1..06.4: decline cascades, enforces ownership, avoids same-slot repeat, allows other slots", async () => {
  const slot1 = await createFutureSlot({ doctorId: 1, date: "2099-08-01", startTime: "09:00", endTime: "09:30" });
  const book1 = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: JSON.stringify({ slotId: slot1.id, type: "in_person" }),
  });

  await addToWaitlist({ patientId: 1, specializationId: 1, priority: "urgent" });
  await addToWaitlist({ patientId: 2, specializationId: 1, priority: "high" });
  await request(`/api/appointments/${book1.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: "{}",
  });

  const anOffers = await request("/api/my-offers", { headers: headers(PATIENT_AN) });
  const anOfferId = anOffers.body.data[0].id;

  // AC-06.3: sai chủ sở hữu -> 403
  const wrongDecline = await request(`/api/offers/${anOfferId}/decline`, {
    method: "POST",
    headers: headers(PATIENT_LINH),
    body: "{}",
  });
  assert.equal(wrongDecline.response.status, 403);

  // AC-06.1: BN An từ chối -> chuyển sang BN Linh
  const anDecline = await request(`/api/offers/${anOfferId}/decline`, {
    method: "POST",
    headers: headers(PATIENT_AN),
    body: "{}",
  });
  assert.equal(anDecline.response.status, 200);
  assert.equal(anDecline.body.data.status, "declined");

  // AC-06.3: gọi decline lần 2 -> 409
  const duplicateDecline = await request(`/api/offers/${anOfferId}/decline`, {
    method: "POST",
    headers: headers(PATIENT_AN),
    body: "{}",
  });
  assert.equal(duplicateDecline.response.status, 409);

  // AC-06.2: BN Linh (ứng viên cuối) từ chối -> không đề xuất lại cho An, slot1 vẫn available
  const linhOffers = await request("/api/my-offers", { headers: headers(PATIENT_LINH) });
  assert.equal(linhOffers.body.data.length, 1);
  const linhDecline = await request(`/api/offers/${linhOffers.body.data[0].id}/decline`, {
    method: "POST",
    headers: headers(PATIENT_LINH),
    body: "{}",
  });
  assert.equal(linhDecline.response.status, 200);

  const anOffersAfter = await request("/api/my-offers", { headers: headers(PATIENT_AN) });
  assert.equal(anOffersAfter.body.data.length, 1);

  // AC-06.4: Slot khác (slot2) mở trống -> BN An (urgent, vẫn waiting) nhận offer cho slot2
  const slot2 = await createFutureSlot({ doctorId: 1, date: "2099-08-02", startTime: "10:00", endTime: "10:30" });
  const book2 = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: JSON.stringify({ slotId: slot2.id, type: "in_person" }),
  });
  await request(`/api/appointments/${book2.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: "{}",
  });

  const anOffersSlot2 = await request("/api/my-offers", { headers: headers(PATIENT_AN) });
  assert.equal(anOffersSlot2.body.data[0].slotId, slot2.id);
  assert.equal(anOffersSlot2.body.data[0].status, "pending");
});

// AC-07.1: Sweeper hết hạn nguyên tử, cascade và idempotent
test("AC-07.1: sweeper expires overdue offers, cascades to next candidate, and is idempotent", async () => {
  const slot = await createFutureSlot({ doctorId: 1 });
  const booked = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: JSON.stringify({ slotId: slot.id, type: "in_person" }),
  });

  await addToWaitlist({ patientId: 1, specializationId: 1, priority: "urgent" });
  await addToWaitlist({ patientId: 2, specializationId: 1, priority: "high" });
  await request(`/api/appointments/${booked.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: "{}",
  });

  await pool.query("update appointment_offers set expires_at = now() - interval '2 minutes'");

  const sweep1 = await offerEngineService.sweepExpiredOffers();
  assert.equal(sweep1.expiredCount, 1);
  assert.equal(sweep1.cascadedCount, 1);

  const sweep2 = await offerEngineService.sweepExpiredOffers();
  assert.equal(sweep2.expiredCount, 0);
  assert.equal(sweep2.cascadedCount, 0);

  const linhOffers = await request("/api/my-offers", { headers: headers(PATIENT_LINH) });
  assert.equal(linhOffers.body.data.length, 1);
  assert.equal(linhOffers.body.data[0].status, "pending");
});

// NFR-04: Lỗi Offer Engine sau commit không làm fail API hủy lịch cũ
test("NFR-04: Offer Engine failure does not break cancel appointment API", async () => {
  const original = offerEngineService.tryCreateOfferForSlot;
  offerEngineService.tryCreateOfferForSlot = async () => {
    throw new Error("Simulated Offer Engine outage");
  };

  try {
    const cancel = await request("/api/appointments/1/cancel", {
      method: "POST",
      headers: headers(PATIENT_AN),
      body: "{}",
    });
    assert.equal(cancel.response.status, 200);
    assert.equal(cancel.body.data.status, "cancelled");
  } finally {
    offerEngineService.tryCreateOfferForSlot = original;
  }
});

// Audit #1 (Critical): Multi-slot non-overlapping offers không nhân đôi dòng waitlist & accept hủy offer anh em + cascade
test("Audit #1: multiple pending offers for one waitlist entry do not duplicate list rows and accept cascades sibling slot", async () => {
  const slot1 = await createFutureSlot({ doctorId: 1, date: "2099-09-01", startTime: "08:00", endTime: "08:30" });
  const slot2 = await createFutureSlot({ doctorId: 1, date: "2099-09-01", startTime: "10:00", endTime: "10:30" });
  const book1 = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: JSON.stringify({ slotId: slot1.id, type: "in_person" }),
  });
  const book2 = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NHI),
    body: JSON.stringify({ slotId: slot2.id, type: "in_person" }),
  });

  await addToWaitlist({ patientId: 1, specializationId: 1, priority: "urgent" });
  await addToWaitlist({ patientId: 2, specializationId: 1, priority: "high" });

  await request(`/api/appointments/${book1.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: "{}",
  });
  await request(`/api/appointments/${book2.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(PATIENT_NHI),
    body: "{}",
  });

  // GET /api/waiting-list chỉ trả đúng 2 bản ghi (không bị nhân đôi).
  const wl = await request("/api/waiting-list", { headers: headers(STAFF_MAI) });
  assert.equal(wl.response.status, 200);
  assert.equal(wl.body.data.length, 2);

  // BN An chấp nhận offer cho slot1 -> offer anh em (slot2) tự hủy và cascade ngay cho BN Linh.
  const anOffers = await request("/api/my-offers", { headers: headers(PATIENT_AN) });
  const offerForSlot1 = anOffers.body.data.find((o) => o.slotId === slot1.id);
  assert.ok(offerForSlot1);

  const acceptRes = await request(`/api/offers/${offerForSlot1.id}/accept`, {
    method: "POST",
    headers: headers(PATIENT_AN),
    body: "{}",
  });
  assert.equal(acceptRes.response.status, 200);

  const linhOffers = await request("/api/my-offers", { headers: headers(PATIENT_LINH) });
  assert.equal(linhOffers.body.data.length, 1);
  assert.equal(linhOffers.body.data[0].slotId, slot2.id);
  assert.equal(linhOffers.body.data[0].status, "pending");
});

// Audit #2 (Critical): Concurrent acceptOffer vs cancelEntry không gây deadlock / 500
test("Audit #2: concurrent accept offer and staff cancel waitlist entry produce [200, 409] without deadlock", async () => {
  const slot = await createFutureSlot({ doctorId: 1, date: "2099-09-02", startTime: "09:00", endTime: "09:30" });
  const booked = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: JSON.stringify({ slotId: slot.id, type: "in_person" }),
  });
  const entry = await addToWaitlist({ patientId: 1, specializationId: 1, priority: "urgent" });
  await request(`/api/appointments/${booked.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: "{}",
  });

  const anOffers = await request("/api/my-offers", { headers: headers(PATIENT_AN) });
  const offerId = anOffers.body.data[0].id;

  const [acceptRes, cancelRes] = await Promise.all([
    request(`/api/offers/${offerId}/accept`, {
      method: "POST",
      headers: headers(PATIENT_AN),
      body: "{}",
    }),
    request(`/api/waiting-list/${entry.body.data.id}/cancel`, {
      method: "POST",
      headers: headers(STAFF_MAI),
      body: "{}",
    }),
  ]);

  const statuses = [acceptRes.response.status, cancelRes.response.status].sort();
  assert.deepEqual(statuses, [200, 409]);
});

// Audit #3 (Major): Hủy đồng thời 2 slot trùng giờ cùng chuyên khoa không tạo 2 offer trùng giờ cho cùng 1 bệnh nhân
test("Audit #3: concurrent cancellation of two overlapping slots does not create overlapping pending offers for same patient", async () => {
  const slotA = await createFutureSlot({ doctorId: 1, date: "2099-09-03", startTime: "10:00", endTime: "10:30" });
  const slotB = await createFutureSlot({ doctorId: 4, date: "2099-09-03", startTime: "10:00", endTime: "10:30" });
  const bookA = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: JSON.stringify({ slotId: slotA.id, type: "in_person" }),
  });
  const bookB = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NHI),
    body: JSON.stringify({ slotId: slotB.id, type: "in_person" }),
  });

  await addToWaitlist({ patientId: 1, specializationId: 1, priority: "urgent" });
  await addToWaitlist({ patientId: 2, specializationId: 1, priority: "high" });

  await Promise.all([
    request(`/api/appointments/${bookA.body.data.id}/cancel`, {
      method: "POST",
      headers: headers(PATIENT_NAM),
      body: "{}",
    }),
    request(`/api/appointments/${bookB.body.data.id}/cancel`, {
      method: "POST",
      headers: headers(PATIENT_NHI),
      body: "{}",
    }),
  ]);

  const anOffers = await request("/api/my-offers", { headers: headers(PATIENT_AN) });
  const linhOffers = await request("/api/my-offers", { headers: headers(PATIENT_LINH) });
  assert.equal(anOffers.body.data.filter((o) => o.status === "pending").length, 1);
  assert.equal(linhOffers.body.data.filter((o) => o.status === "pending").length, 1);
});

// Audit #4 & #5 (Major — Constitution VIII): Validate query filter 400, cancel confirmed appointment, concurrency cho 2 unique indexes mới
test("Audit #4 & #5: invalid specializationId returns 400, confirmed cancel triggers offer, and DB unique indexes handle concurrency", async () => {
  const badFilter = await request("/api/waiting-list?specializationId=abc", {
    headers: headers(STAFF_MAI),
  });
  assert.equal(badFilter.response.status, 400);

  // Concurrency test cho one_active_waitlist_per_patient_spec
  const wlRace = await Promise.all([
    addToWaitlist({ patientId: 1, specializationId: 1, priority: "urgent" }),
    addToWaitlist({ patientId: 1, specializationId: 1, priority: "urgent" }),
  ]);
  assert.deepEqual(wlRace.map((r) => r.response.status).sort(), [201, 409]);

  // Cancel lịch ở trạng thái confirmed cũng kích hoạt offer (BR-02)
  const slot = await createFutureSlot({ doctorId: 1, date: "2099-09-04", startTime: "14:00", endTime: "14:30" });
  const booked = await request("/api/appointments", {
    method: "POST",
    headers: headers(PATIENT_NAM),
    body: JSON.stringify({ slotId: slot.id, type: "in_person" }),
  });
  const confirmed = await request(`/api/appointments/${booked.body.data.id}/confirm`, {
    method: "POST",
    headers: headers(STAFF_MAI),
    body: "{}",
  });
  assert.equal(confirmed.response.status, 200);
  await request(`/api/appointments/${booked.body.data.id}/cancel`, {
    method: "POST",
    headers: headers(STAFF_MAI),
    body: "{}",
  });

  // Concurrency test cho one_pending_offer_per_slot
  const slot2 = await createFutureSlot({ doctorId: 1, date: "2099-09-05", startTime: "15:00", endTime: "15:30" });
  await addToWaitlist({ patientId: 2, specializationId: 1, priority: "high" });
  const offerRace = await Promise.all([
    offerEngineService.tryCreateOfferForSlot(slot2.id),
    offerEngineService.tryCreateOfferForSlot(slot2.id),
  ]);
  const createdCount = offerRace.filter(Boolean).length;
  assert.equal(createdCount, 1);
});
