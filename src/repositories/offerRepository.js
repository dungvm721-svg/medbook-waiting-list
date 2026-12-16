const { query } = require("../db/pool");

function offerSelect(where = "") {
  return `
    select
      o.id,
      o.waitlist_entry_id as "waitlistEntryId",
      o.patient_id as "patientId",
      o.slot_id as "slotId",
      s.doctor_id as "doctorId",
      d.name as "doctorName",
      d.room as "doctorRoom",
      sp.name as "specializationName",
      to_char(s.date, 'YYYY-MM-DD') as date,
      to_char(s.start_time, 'HH24:MI') as "startTime",
      to_char(s.end_time, 'HH24:MI') as "endTime",
      w.preferred_type as "preferredType",
      o.status,
      (o.status = 'pending' and o.expires_at <= now()) as "isExpired",
      o.created_at as "createdAt",
      o.expires_at as "expiresAt",
      o.responded_at as "respondedAt"
    from appointment_offers o
    join waiting_list_entries w on w.id = o.waitlist_entry_id
    join slots s on s.id = o.slot_id
    join doctors d on d.id = s.doctor_id
    join specializations sp on sp.id = d.specialization_id
    ${where}
    order by
      case when o.status = 'pending' then 0 else 1 end asc,
      o.created_at desc,
      o.id desc
  `;
}

async function findDetailedById(id) {
  const rows = await query(offerSelect("where o.id = $1"), [id]);
  return rows[0] || null;
}

async function listByPatient(patientId) {
  return query(offerSelect("where o.patient_id = $1"), [patientId]);
}

async function findBasicById(id) {
  const rows = await query(
    `select id, waitlist_entry_id as "waitlistEntryId", patient_id as "patientId",
            slot_id as "slotId", status, (expires_at <= now()) as "isExpired"
     from appointment_offers
     where id = $1`,
    [id],
  );
  return rows[0] || null;
}

async function findForUpdate(client, id) {
  const result = await client.query(
    `select id, waitlist_entry_id as "waitlistEntryId", patient_id as "patientId",
            slot_id as "slotId", status, expires_at as "expiresAt",
            (expires_at <= now()) as "isExpired"
     from appointment_offers
     where id = $1
     for update`,
    [id],
  );
  return result.rows[0] || null;
}

async function lockPendingByWaitlistEntry(client, waitlistEntryId) {
  const result = await client.query(
    `select id, slot_id as "slotId"
     from appointment_offers
     where waitlist_entry_id = $1 and status = 'pending'
     order by id asc
     for update`,
    [waitlistEntryId],
  );
  return result.rows;
}

async function lockOfferableSlot(client, slotId, { clinicTimezone, minLeadMinutes }) {
  const result = await client.query(
    `select
       s.id,
       s.doctor_id as "doctorId",
       d.specialization_id as "specializationId",
       to_char(s.date, 'YYYY-MM-DD') as date,
       to_char(s.start_time, 'HH24:MI:SS') as "startTime",
       to_char(s.end_time, 'HH24:MI:SS') as "endTime"
     from slots s
     join doctors d on d.id = s.doctor_id
     where s.id = $1
       and s.status = 'available'
       and not exists (
         select 1 from appointments a
         where a.slot_id = s.id and a.status in ('booked', 'confirmed')
       )
       and not exists (
         select 1 from appointment_offers o
         where o.slot_id = s.id and o.status = 'pending'
       )
       and ((s.date + s.start_time) at time zone $2) >= (now() + ($3 * interval '1 minute'))
     for update of s`,
    [slotId, clinicTimezone, minLeadMinutes],
  );
  return result.rows[0] || null;
}

async function findTopEligibleCandidate(client, slot) {
  const result = await client.query(
    `select
       w.id as "waitlistEntryId",
       w.patient_id as "patientId",
       w.priority,
       w.preferred_type as "preferredType"
     from waiting_list_entries w
     where w.status = 'waiting'
       and w.specialization_id = $1
       and (w.doctor_id is null or w.doctor_id = $2)
       and not exists (
         select 1 from appointment_offers o
         where o.slot_id = $3
           and o.patient_id = w.patient_id
           and o.status in ('declined', 'expired', 'pending')
       )
       and not exists (
         select 1
         from appointments a
         join slots s2 on s2.id = a.slot_id
         where a.patient_id = w.patient_id
           and a.status in ('booked', 'confirmed')
           and s2.date = $4::date
           and s2.start_time < $6::time
           and s2.end_time > $5::time
       )
       and not exists (
         select 1
         from appointment_offers o2
         join slots s3 on s3.id = o2.slot_id
         where o2.patient_id = w.patient_id
           and o2.status = 'pending'
           and o2.expires_at > now()
           and s3.date = $4::date
           and s3.start_time < $6::time
           and s3.end_time > $5::time
       )
     order by
       case w.priority when 'urgent' then 3 when 'high' then 2 else 1 end desc,
       w.created_at asc,
       w.id asc
     limit 1`,
    [
      slot.specializationId,
      slot.doctorId,
      slot.id,
      slot.date,
      slot.startTime,
      slot.endTime,
    ],
  );
  return result.rows[0] || null;
}

async function acquirePatientAdvisoryLock(client, patientId) {
  // Namespace khóa riêng (8001) cho offer matching để serialize 2 slot trùng giờ cho cùng 1 bệnh nhân.
  await client.query("select pg_advisory_xact_lock(8001, $1)", [patientId]);
}

async function hasOverlappingPendingOffer(client, { patientId, date, startTime, endTime }) {
  const result = await client.query(
    `select exists (
       select 1
       from appointment_offers o
       join slots s on s.id = o.slot_id
       where o.patient_id = $1
         and o.status = 'pending'
         and o.expires_at > now()
         and s.date = $2::date
         and s.start_time < $4::time
         and s.end_time > $3::time
     ) as "hasOverlap"`,
    [patientId, date, startTime, endTime],
  );
  return Boolean(result.rows[0]?.hasOverlap);
}

async function createPendingOfferInTransaction(client, { waitlistEntryId, patientId, slotId, ttlMinutes }) {
  const result = await client.query(
    `insert into appointment_offers
       (waitlist_entry_id, patient_id, slot_id, status, expires_at)
     values ($1, $2, $3, 'pending', now() + ($4 * interval '1 minute'))
     returning id`,
    [waitlistEntryId, patientId, slotId, ttlMinutes],
  );
  return result.rows[0];
}

async function updateStatus(client, id, status) {
  await client.query(
    "update appointment_offers set status = $2, responded_at = now() where id = $1",
    [id, status],
  );
}

async function declinePendingIfValid(id) {
  const rows = await query(
    `update appointment_offers
     set status = 'declined', responded_at = now()
     where id = $1 and status = 'pending' and expires_at > now()
     returning id, slot_id as "slotId"`,
    [id],
  );
  return rows[0] || null;
}

async function expireIfOverdue(id) {
  const rows = await query(
    `update appointment_offers
     set status = 'expired', responded_at = now()
     where id = $1 and status = 'pending' and expires_at <= now()
     returning id, slot_id as "slotId"`,
    [id],
  );
  return rows[0] || null;
}

async function cancelPendingByWaitlistEntry(client, waitlistEntryId, excludeOfferId = null) {
  const result = await client.query(
    `update appointment_offers
     set status = 'cancelled', responded_at = now()
     where waitlist_entry_id = $1
       and status = 'pending'
       and ($2::integer is null or id <> $2)
     returning id, slot_id as "slotId"`,
    [waitlistEntryId, excludeOfferId],
  );
  return result.rows;
}

async function expireOverduePendingOffers() {
  return query(
    `update appointment_offers
     set status = 'expired', responded_at = now()
     where status = 'pending' and expires_at <= now()
     returning id, slot_id as "slotId"`,
  );
}

module.exports = {
  findDetailedById,
  listByPatient,
  findBasicById,
  findForUpdate,
  lockPendingByWaitlistEntry,
  lockOfferableSlot,
  findTopEligibleCandidate,
  acquirePatientAdvisoryLock,
  hasOverlappingPendingOffer,
  createPendingOfferInTransaction,
  updateStatus,
  declinePendingIfValid,
  expireIfOverdue,
  cancelPendingByWaitlistEntry,
  expireOverduePendingOffers,
};
