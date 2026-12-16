const { pool } = require("./pool");

async function migrate() {
  await pool.query(`
    create table if not exists patients (
      id serial primary key,
      name varchar(150) not null,
      phone varchar(30) not null
    );

    create table if not exists users (
      id serial primary key,
      name varchar(150) not null,
      email varchar(150) unique not null,
      demo_password varchar(80) not null default 'demo123',
      role varchar(20) not null check (role in ('patient', 'staff')),
      patient_id integer references patients(id)
    );

    alter table users add column if not exists demo_password varchar(80) not null default 'demo123';

    create table if not exists specializations (
      id serial primary key,
      name varchar(120) unique not null
    );

    create table if not exists doctors (
      id serial primary key,
      name varchar(150) not null,
      title varchar(150) not null,
      room varchar(50) not null,
      specialization_id integer not null references specializations(id)
    );

    create table if not exists slots (
      id serial primary key,
      doctor_id integer not null references doctors(id),
      date date not null,
      start_time time not null,
      end_time time not null,
      status varchar(20) not null default 'available' check (status in ('available', 'booked'))
    );

    create table if not exists appointments (
      id serial primary key,
      patient_id integer not null references patients(id),
      slot_id integer not null references slots(id),
      status varchar(20) not null default 'booked' check (status in ('booked', 'confirmed', 'cancelled')),
      type varchar(20) not null default 'in_person' check (type in ('in_person', 'online')),
      created_at timestamptz not null default now()
    );

    create unique index if not exists one_active_appointment_per_slot
      on appointments(slot_id)
      where status in ('booked', 'confirmed');

    create table if not exists waiting_list_entries (
      id serial primary key,
      patient_id integer not null references patients(id),
      specialization_id integer not null references specializations(id),
      doctor_id integer references doctors(id),
      priority varchar(20) not null default 'normal'
        check (priority in ('urgent', 'high', 'normal')),
      preferred_type varchar(20) not null default 'in_person'
        check (preferred_type in ('in_person', 'online')),
      status varchar(20) not null default 'waiting'
        check (status in ('waiting', 'fulfilled', 'cancelled')),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );

    create unique index if not exists one_active_waitlist_per_patient_spec
      on waiting_list_entries(patient_id, specialization_id)
      where status = 'waiting';

    create index if not exists idx_waitlist_matching
      on waiting_list_entries(specialization_id, status, created_at, id)
      where status = 'waiting';

    create table if not exists appointment_offers (
      id serial primary key,
      waitlist_entry_id integer not null references waiting_list_entries(id),
      patient_id integer not null references patients(id),
      slot_id integer not null references slots(id),
      status varchar(20) not null default 'pending'
        check (status in ('pending', 'accepted', 'declined', 'expired', 'cancelled')),
      created_at timestamptz not null default now(),
      expires_at timestamptz not null,
      responded_at timestamptz
    );

    create unique index if not exists one_pending_offer_per_slot
      on appointment_offers(slot_id)
      where status = 'pending';

    create index if not exists idx_offers_patient_status
      on appointment_offers(patient_id, status, created_at desc);

    create index if not exists idx_offers_slot_patient_status
      on appointment_offers(slot_id, patient_id, status);

    create index if not exists idx_offers_pending_expiry
      on appointment_offers(expires_at)
      where status = 'pending';

    create index if not exists idx_appointments_patient_active
      on appointments(patient_id)
      where status in ('booked', 'confirmed');

    create index if not exists idx_slots_doctor_date
      on slots(doctor_id, date);

  `);
}

if (require.main === module) {
  migrate()
    .then(() => pool.end())
    .catch((error) => {
      console.error(error);
      pool.end().finally(() => process.exit(1));
    });
}

module.exports = { migrate };
