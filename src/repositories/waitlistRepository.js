const { query } = require("../db/pool");

function waitlistSelect(where = "") {
  return `
    select
      w.id,
      w.patient_id as "patientId",
      p.name as "patientName",
      p.phone as "patientPhone",
      w.specialization_id as "specializationId",
      sp.name as "specializationName",
      w.doctor_id as "doctorId",
      d.name as "doctorName",
      w.priority,
      w.preferred_type as "preferredType",
      w.status,
      po.id as "pendingOfferId",
      po.expires_at as "pendingOfferExpiresAt",
      w.created_at as "createdAt",
      w.updated_at as "updatedAt"
    from waiting_list_entries w
    join patients p on p.id = w.patient_id
    join specializations sp on sp.id = w.specialization_id
    left join doctors d on d.id = w.doctor_id
    left join lateral (
      select id, expires_at
      from appointment_offers
      where waitlist_entry_id = w.id
        and status = 'pending'
        and expires_at > now()
      order by expires_at asc, id asc
      limit 1
    ) po on true
    ${where}
    order by
      case w.status when 'waiting' then 1 when 'fulfilled' then 2 else 3 end asc,
      case w.priority when 'urgent' then 3 when 'high' then 2 else 1 end desc,
      w.created_at asc,
      w.id asc
  `;
}

async function findDetailedById(id) {
  const rows = await query(waitlistSelect("where w.id = $1"), [id]);
  return rows[0] || null;
}

async function listEntries({ status, specializationId } = {}) {
  const params = [];
  const filters = [];
  if (status) {
    params.push(status);
    filters.push(`w.status = $${params.length}`);
  }
  if (specializationId) {
    params.push(specializationId);
    filters.push(`w.specialization_id = $${params.length}`);
  }
  const where = filters.length ? `where ${filters.join(" and ")}` : "";
  return query(waitlistSelect(where), params);
}

async function findPatientById(patientId) {
  const rows = await query("select id, name from patients where id = $1", [patientId]);
  return rows[0] || null;
}

async function findSpecializationById(specializationId) {
  const rows = await query("select id, name from specializations where id = $1", [specializationId]);
  return rows[0] || null;
}

async function findDoctorById(doctorId) {
  const rows = await query(
    "select id, name, specialization_id as \"specializationId\" from doctors where id = $1",
    [doctorId],
  );
  return rows[0] || null;
}

async function createEntry({ patientId, specializationId, doctorId, priority, preferredType }) {
  const rows = await query(
    `insert into waiting_list_entries
       (patient_id, specialization_id, doctor_id, priority, preferred_type, status)
     values ($1, $2, $3, $4, $5, 'waiting')
     returning id`,
    [patientId, specializationId, doctorId, priority, preferredType],
  );
  return findDetailedById(rows[0].id);
}

async function findForUpdate(client, id) {
  const result = await client.query(
    `select id, patient_id as "patientId", preferred_type as "preferredType", status
     from waiting_list_entries
     where id = $1
     for update`,
    [id],
  );
  return result.rows[0] || null;
}

async function updateStatus(client, id, status) {
  await client.query(
    "update waiting_list_entries set status = $2, updated_at = now() where id = $1",
    [id, status],
  );
}

module.exports = {
  findDetailedById,
  listEntries,
  findPatientById,
  findSpecializationById,
  findDoctorById,
  createEntry,
  findForUpdate,
  updateStatus,
};
