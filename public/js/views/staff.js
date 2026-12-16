import { state, labels } from "../state.js";
import { api, el, escapeHtml, toast, updateMetric } from "../api.js";
import { appointmentChip, onClick, renderRail, slotChip } from "../ui.js";

export function renderSlotDoctorOptions() {
  el("slotDoctor").innerHTML = state.doctors.length
    ? state.doctors
        .map(
          (doctor) =>
            `<option value="${escapeHtml(doctor.id)}">${escapeHtml(doctor.name)} · ${escapeHtml(doctor.specialization)}</option>`,
        )
        .join("")
    : '<option value="">Chưa có bác sĩ</option>';
}

export async function loadStaffAppointments() {
  if (state.user.role !== "staff") return;

  const date = el("staffDate").value;
  const appointments = await api(
    `/api/appointments${date ? `?date=${encodeURIComponent(date)}` : ""}`,
  );
  updateMetric("staffAppointmentMetric", appointments.length);

  const list = el("staffAppointments");
  renderRail(list, appointments, {
    emptyText: "Không có lịch hẹn nào trong ngày đã chọn.",
    row: (item) => ({
      state:
        item.status === "cancelled"
          ? "is-off"
          : item.status === "confirmed"
            ? "is-done"
            : "is-pending",
      body: `
        <span class="rail-main">
          <span class="rail-title">${escapeHtml(item.patientName)} · ${escapeHtml(item.doctorName)}</span>
          <span class="rail-meta">
            <span class="mono">${escapeHtml(item.patientPhone)}</span>
            · Phòng ${escapeHtml(item.room)} · ${escapeHtml(labels[item.type])}
          </span>
        </span>
        <span class="rail-actions">
          ${appointmentChip(item.status)}
          ${
            item.status === "booked"
              ? `<button class="btn btn--primary btn--sm" data-confirm="${escapeHtml(item.id)}">Xác nhận</button>`
              : ""
          }
          ${
            item.status === "cancelled"
              ? ""
              : `<button class="btn btn--danger btn--sm" data-cancel="${escapeHtml(item.id)}">Hủy</button>`
          }
        </span>
      `,
    }),
  });

  onClick(list, "[data-confirm]", (button) => confirmAppointment(Number(button.dataset.confirm)));
  onClick(list, "[data-cancel]", (button) => cancelAppointment(Number(button.dataset.cancel)));
}

export async function confirmAppointment(id) {
  await api(`/api/appointments/${id}/confirm`, { method: "POST", body: "{}" });
  toast("Đã xác nhận lịch hẹn");
  window.dispatchEvent(new CustomEvent("medbook:reload"));
}

export async function cancelAppointment(id) {
  await api(`/api/appointments/${id}/cancel`, { method: "POST", body: "{}" });
  toast("Đã hủy lịch hẹn");
  window.dispatchEvent(new CustomEvent("medbook:reload"));
}

export async function loadManageSlots() {
  if (state.user.role !== "staff") return;

  const date = el("staffDate").value;
  const slots = await api(`/api/slots${date ? `?date=${encodeURIComponent(date)}` : ""}`);
  updateMetric(
    "availableSlotMetric",
    slots.filter((slot) => slot.status === "available").length,
  );

  const list = el("manageSlots");
  renderRail(list, slots, {
    emptyText: "Chưa có khung giờ nào cho ngày này. Thêm một khung giờ ở trên.",
    row: (slot) => ({
      state: slot.status === "available" ? "is-open" : "is-taken",
      body: `
        <span class="rail-main">
          <span class="rail-title">${escapeHtml(slot.doctorName)}</span>
          <span class="rail-meta">Phòng ${escapeHtml(slot.room)} · ${escapeHtml(slot.specialization)}</span>
        </span>
        <span class="rail-actions">
          ${slotChip(slot.status)}
          <button
            class="btn btn--quiet btn--sm"
            data-toggle-slot="${escapeHtml(slot.id)}"
            data-status="${slot.status === "available" ? "booked" : "available"}"
          >
            ${slot.status === "available" ? "Chặn giờ" : "Mở lại"}
          </button>
        </span>
      `,
    }),
  });

  onClick(list, "[data-toggle-slot]", (button) =>
    updateSlot(Number(button.dataset.toggleSlot), { status: button.dataset.status }),
  );
}

export async function createSlot(event) {
  event.preventDefault();
  await api("/api/slots", {
    method: "POST",
    body: JSON.stringify({
      doctorId: Number(el("slotDoctor").value),
      date: el("newSlotDate").value,
      startTime: el("newSlotStart").value,
      endTime: el("newSlotEnd").value,
    }),
  });
  toast("Đã thêm khung giờ");
  await loadManageSlots();
}

export async function updateSlot(id, changes) {
  await api(`/api/slots/${id}`, { method: "PUT", body: JSON.stringify(changes) });
  toast(changes.status === "available" ? "Đã mở lại khung giờ" : "Đã chặn khung giờ");
  await Promise.all([loadManageSlots(), loadWaitlist()]);
}

export function renderWaitlistDoctorOptions() {
  const selectedSpecId = Number(el("waitlistSpec").value);
  const matchingDoctors = state.doctors.filter(
    (doctor) => !selectedSpecId || Number(doctor.specializationId) === selectedSpecId,
  );
  el("waitlistDoctor").innerHTML = [
    '<option value="">Bất kỳ bác sĩ cùng chuyên khoa</option>',
    ...matchingDoctors.map(
      (doctor) =>
        `<option value="${escapeHtml(doctor.id)}">${escapeHtml(doctor.name)} · Phòng ${escapeHtml(doctor.room)}</option>`,
    ),
  ].join("");
}

export function renderWaitlistFormOptions() {
  const patients = state.users.filter((user) => user.role === "patient" && user.patientId);
  el("waitlistPatient").innerHTML = patients
    .map(
      (user) =>
        `<option value="${escapeHtml(user.patientId)}">${escapeHtml(user.name)} (${escapeHtml(user.email)})</option>`,
    )
    .join("");

  el("waitlistSpec").innerHTML = state.specializations
    .map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)}</option>`)
    .join("");

  renderWaitlistDoctorOptions();
}

export async function loadWaitlist() {
  if (!state.user || state.user.role !== "staff") return;

  const entries = await api("/api/waiting-list");
  const list = el("waitlistList");
  list.innerHTML = entries.length
    ? entries
        .map((entry) => {
          const doctorNote = entry.doctorName ? ` · ${escapeHtml(entry.doctorName)}` : " · Bất kỳ bác sĩ";
          const offerNote = entry.pendingOfferId ? ` · Đang có đề xuất #${escapeHtml(entry.pendingOfferId)}` : "";
          return `
            <article class="doctor">
              <div class="doctor-main">
                <span class="doctor-name">${escapeHtml(entry.patientName)} (${escapeHtml(labels[entry.priority] || entry.priority)})</span>
                <p class="doctor-meta">
                  ${escapeHtml(entry.specializationName)}${doctorNote} · ${escapeHtml(labels[entry.preferredType] || entry.preferredType)}${offerNote}
                </p>
              </div>
              <span class="rail-actions">
                <span class="chip">${escapeHtml(labels[entry.status] || entry.status)}</span>
                ${
                  entry.status === "waiting"
                    ? `<button class="btn btn--danger btn--sm" data-cancel-waitlist="${escapeHtml(entry.id)}">Hủy chờ</button>`
                    : ""
                }
              </span>
            </article>
          `;
        })
        .join("")
    : '<p class="empty">Chưa có bệnh nhân nào trong danh sách chờ.</p>';

  onClick(list, "[data-cancel-waitlist]", (button) =>
    cancelWaitlistEntry(Number(button.dataset.cancelWaitlist)),
  );
}

export async function createWaitlistEntry(event) {
  event.preventDefault();
  const doctorVal = el("waitlistDoctor").value;
  await api("/api/waiting-list", {
    method: "POST",
    body: JSON.stringify({
      patientId: Number(el("waitlistPatient").value),
      specializationId: Number(el("waitlistSpec").value),
      doctorId: doctorVal ? Number(doctorVal) : null,
      priority: el("waitlistPriority").value,
      preferredType: el("waitlistType").value,
    }),
  });
  toast("Đã thêm bệnh nhân vào danh sách chờ");
  await loadWaitlist();
}

export async function cancelWaitlistEntry(id) {
  await api(`/api/waiting-list/${id}/cancel`, { method: "POST", body: "{}" });
  toast("Đã hủy mục trong danh sách chờ");
  await loadWaitlist();
}
