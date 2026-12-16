# AI-Ready Specification Package — Waiting List & Dynamic Offer Management (`MedBook`)

> **Tài liệu tự chứa (Self-Contained) — Đầu vào trực tiếp cho Assignment 3 / Day 3 (`WB-3`)**  
> **Kết tinh từ:** Assignment 1 (Requirement Engineering) + Assignment 2 (Architecture & System Design)  
> **Nguyên tắc ưu tiên (theo WB-3):** Khi tài liệu này mâu thuẫn với các mô tả thô trước đó, **tài liệu này là bản có hiệu lực cao nhất** (mọi quy tắc cho MVP đã được Human chốt).  
> **Trạng thái:** **FROZEN FOR IMPLEMENTATION** *(Ngày duyệt: 2026-12-16)*

---

## 1. Context & Scope

- **Hệ thống nền:** MedBook (Node.js 20 CommonJS, Express 4, PostgreSQL 16, `pg` SQL thuần, Vanilla JS ES Modules).
- **Đính chính so với mô tả đề bài (`HT-GAP-21`):** MedBook hiện **chưa có** Reschedule, Notification Service, Doctor/Admin login, background job hay luật chống đặt trùng giờ (`HT-GAP-03`). Hệ thống chỉ có 2 vai trò `patient` và `staff`.
- **In Scope (MVP — `US-01` → `US-07`):**
  - Staff thêm, xem, hủy mục trong danh sách chờ (`waiting_list_entries`) kèm ưu tiên y tế (`urgent > high > normal`).
  - Offer Engine in-process (stateless, DB source of truth) tự động chọn ứng viên và tạo offer (`appointment_offers`) khi hủy lịch hoặc staff mở lại slot.
  - Bệnh nhân xem đề xuất in-app (`GET /api/my-offers`), chấp nhận (an toàn đồng thời) hoặc từ chối (cascade).
  - Sweeper `setInterval` tự động hết hạn offer quá `OFFER_TTL_MINUTES` và cascade.
  - Giao diện tối thiểu cho Staff & Patient trên Vanilla JS hiện có.
- **Out of Scope:** SMS/Email (`US-08`), Báo cáo thống kê (`US-09`), trạng thái `slots.status = 'reserved'` (`OQ-01`), giới hạn số lần từ chối (`OQ-02`), Bulk Reschedule (`OQ-04`), đổi cơ chế demo auth (`ADR-002`).
- **Ràng buộc bất biến (`Constitution I–VIII`):** Giữ nguyên 16 endpoint & 14 test cũ; 0 runtime dependency mới ngoài `express`/`pg`; kiến trúc 3 tầng `Route → Service → Repository` (**service không gọi service**); SQL thuần tham số hóa; transaction + `FOR UPDATE` + partial unique index; lỗi tiếng Việt không lộ SQL; kiểm tra ownership ở tầng service.

---

## 2. Frozen Business Rules (`BR-01` → `BR-10`)

> AI Developer **không được tự ý sửa đổi** các quy tắc đã chốt dưới đây.

1. **`BR-01` (Quản lý danh sách chờ):** Chỉ `staff` được tạo/xem/hủy mục chờ. Bắt buộc `patientId`, `specializationId`; tùy chọn `doctorId` (phải thuộc `specializationId`), `priority` (`urgent` | `high` | `normal`, mặc định `normal`), `preferredType` (`in_person` | `online`, mặc định `in_person`). Tối đa **01 mục `waiting` cho mỗi `(patient_id, specialization_id)`** (DB unique index).
2. **`BR-02` (Sự kiện kích hoạt):** Chỉ kích hoạt Offer Engine sau commit khi: (a) hủy lịch `POST /api/appointments/:id/cancel` (cả `booked` & `confirmed`), hoặc (b) staff mở lại slot `PUT /api/slots/:id` chuyển từ `booked → available`. **Không** kích hoạt khi tạo slot mới (`POST /api/slots`) hay `seed`.
3. **`BR-03` (Lead time & Múi giờ):** Không tạo offer nếu slot đã qua giờ hoặc bắt đầu trong `< OFFER_MIN_LEAD_MINUTES` (mặc định `30` phút) tính theo `CLINIC_TIMEZONE` (mặc định `Asia/Ho_Chi_Minh`) bằng `((s.date + s.start_time) AT TIME ZONE $tz)`.
4. **`BR-04` (Khớp & Xếp hạng):** Ứng viên phải ở trạng thái `waiting`, cùng `specialization_id`, và khớp `doctor_id` nếu mục chờ có chỉ định. Thứ tự xếp hạng tuyệt đối: `priority DESC (urgent > high > normal) → created_at ASC → id ASC`.
5. **`BR-05` (Loại trừ trùng giờ & Chống lặp):** Bỏ qua (nhưng giữ `waiting`) nếu bệnh nhân: (a) đã có lịch active giao khoảng giờ cùng ngày; (b) đang có offer `pending` chưa hết hạn giao khoảng giờ cùng ngày; (c) đã từng `declined` hoặc `expired` cho đúng `slot_id` này.
6. **`BR-06` (Một offer `pending`/slot & TTL):** Mỗi `slot_id` chỉ có tối đa **01 offer `pending`** (DB unique index `one_pending_offer_per_slot`). `expires_at = created_at + OFFER_TTL_MINUTES` (mặc định `15` phút). Hết ứng viên → slot giữ `available`.
7. **`BR-07` (Accept & Concurrency):** Chỉ bệnh nhân chủ sở hữu (`offer.patient_id === user.patientId`, sai ⇒ `403`). Trong 1 transaction, khóa theo thứ tự `slots → appointment_offers → waiting_list_entries`; kiểm tra `pending`, `NOW() <= expires_at`, `slot = available`, không trùng giờ mới → đặt `slot = booked`, tạo `appointment` (`status = 'booked'`, `type = entry.preferred_type`), `offer = accepted`, `entry = fulfilled`. Race condition → đúng 1 thành công, còn lại `409`.
8. **`BR-08` (Decline & Cascade):** Chỉ chủ sở hữu (`403` nếu sai). Conditional `UPDATE ... WHERE status='pending' AND expires_at > now() RETURNING *`. Giữ mục chờ `waiting`, không đề xuất lại cùng `slot_id`, kích hoạt cascade sau commit.
9. **`BR-09` (Timeout & Sweeper):** Accept trễ bị chặn tức thời (`409`, cập nhật `expired` & cascade). Sweeper (`setInterval`, `OFFER_SWEEP_INTERVAL_MS` mặc định `30000`) chạy `UPDATE ... WHERE status='pending' AND expires_at <= now() RETURNING id, slot_id` và cascade từng slot.
10. **`BR-10` (Thông báo & Riêng tư):** In-app polling qua `GET /api/my-offers` (chỉ trả dữ liệu của `req.user.patientId`); staff xem qua `GET /api/waiting-list`. Lỗi tiếng Việt, không lộ SQL.

---

## 3. User Stories & Acceptance Criteria (Tóm tắt định danh)

Chi tiết đầy đủ bảng `Given–When–Then` nằm tại [UserStories.md](../../Assigmet1/output/UserStories.md) và [AcceptanceCriteria.md](../../Assigmet1/output/AcceptanceCriteria.md):
- **`US-01` (`AC-01.1`, `AC-01.2`):** Staff thêm mục chờ + validate + phân quyền + chặn trùng `409`.
- **`US-02` (`AC-02.1`):** Staff xem danh sách chờ + hủy mục chờ (hủy kèm offer `pending` + cascade).
- **`US-03` (`AC-03.1` → `AC-03.6`):** Matching xếp hạng, khớp bác sĩ, mở lại slot, hàng chờ trống, lead time `< 30p`, không kích hoạt khi tạo slot mới, lọc trùng giờ lịch & offer.
- **`US-04` (`AC-04.1`):** Bệnh nhân xem `GET /api/my-offers` cô lập dữ liệu theo chủ sở hữu.
- **`US-05` (`AC-05.1` → `AC-05.6`):** Accept happy path, sai chủ sở hữu `403`, accept sau hết hạn `409`, slot đã bị đặt `409`, race condition `Promise.all` (đúng 1 thắng), phát sinh trùng giờ mới `409`.
- **`US-06` (`AC-06.1` → `AC-06.4`):** Decline & cascade, hết hàng chờ, sai quyền/lặp decline, không lặp lại đúng `slot_id` nhưng vẫn nhận `slot_id` khác.
- **`US-07` (`AC-07.1`):** Sweeper hết hạn nguyên tử, idempotent và cascade.

---

## 4. Data Model (Migration SQL cho `src/db/migrate.js`)

Chi tiết ERD & query xem [07-data-model.md](./07-data-model.md). Khối DDL bổ sung vào `migrate.js`:
- Bảng `waiting_list_entries` + partial unique index `one_active_waitlist_per_patient_spec` + `idx_waitlist_matching`.
- Bảng `appointment_offers` + partial unique index `one_pending_offer_per_slot` + `idx_offers_patient_status`, `idx_offers_slot_patient_status`, `idx_offers_pending_expiry`.
- Secondary indexes cho bảng cũ: `idx_appointments_patient_active`, `idx_slots_doctor_date`.
- `src/db/seed.js`: chỉ bổ sung `appointment_offers, waiting_list_entries` vào khối `if (reset)` (`TRUNCATE ... RESTART IDENTITY CASCADE`).

---

## 5. API Contract (6 Endpoint Mới)

Chi tiết payload & error codes xem [06-api-event-catalogue.md](./06-api-event-catalogue.md):
- `POST /api/waiting-list` (`staff`) → `201` | `400/401/403/404/409`
- `GET /api/waiting-list?status=&specializationId=` (`staff`) → `200` | `400/401/403`
- `POST /api/waiting-list/:id/cancel` (`staff`) → `200` | `401/403/404/409`
- `GET /api/my-offers` (`patient`) → `200` | `401/403`
- `POST /api/offers/:id/accept` (`patient` chủ sở hữu) → `200` | `401/403/404/409`
- `POST /api/offers/:id/decline` (`patient` chủ sở hữu) → `200` | `401/403/404/409`

---

## 6. Component → File Mapping & Coding Conventions

Chi tiết sơ đồ & vai trò xem [04-component-design.md](./04-component-design.md) và [08-state-transition.md](./08-state-transition.md):
- **New Backend Files:** `src/repositories/waitlistRepository.js`, `src/repositories/offerRepository.js`, `src/services/waitlistService.js`, `src/services/offerService.js`, `src/services/offerEngineService.js`, `src/routes/waitlist.routes.js`, `src/routes/offers.routes.js`, `src/jobs/offerSweeper.js`.
- **Extended Backend Files:** `src/db/migrate.js`, `src/db/seed.js` (chỉ `reset: true`), `src/repositories/appointmentRepository.js` (thêm `hasOverlappingActiveAppointment`), `src/services/slotService.js` (transaction + trả cờ `reopened`), `src/routes/appointments.routes.js` (post-commit hook), `src/routes/doctors.routes.js` (post-commit hook), `server.js` (mount routes + sweeper lifecycle).
- **Frontend Files:** `public/js/api.js`, `public/js/views/staff.js`, `public/js/views/patient.js`, `public/styles.css`.
- **Test File:** `tests/waitlist.test.js` (giữ nguyên 100% `tests/api.test.js`).
- **Quy ước bắt buộc:** CommonJS, ESLint `semi: always`, `Route → Service → Repository` (service không gọi service), post-commit trigger bọc `try/catch` ở route, thứ tự khóa `slots → appointment_offers → waiting_list_entries`, không spread `...req.body` sau `:id`, lỗi tiếng Việt.

---

## 7. Non-Functional Requirements (`NFR-01` → `NFR-07`)

- `NFR-01`: 16/16 API cũ không đổi contract; 14/14 test cũ pass.
- `NFR-02`: 0 double-booking; 0 lỗi `500` khi tranh chấp đồng thời; tối đa 1 offer `pending`/slot.
- `NFR-03`: Sweeper xử lý hết hạn trong ≤ 60s; accept trễ bị chặn tức thời (0s).
- `NFR-04`: Lỗi Offer Engine sau commit không làm fail API hủy lịch / mở lại slot.
- `NFR-05`: SQL tham số hóa 100%; ownership ở tầng service; escape HTML; lỗi tiếng Việt không lộ SQL.
- `NFR-06`: 0 runtime dependency mới (`package.json` chỉ có `express` và `pg`).
- `NFR-07`: So sánh thời gian slot luôn dùng `CLINIC_TIMEZONE` (mặc định `Asia/Ho_Chi_Minh`).

---

## 8. Open Questions (Cố ý Ngoài Phạm vi Implement MVP)

- `OQ-01`: Trạng thái `slots.status = 'reserved'` trong lúc chờ phản hồi.
- `OQ-02`: Giới hạn số lần từ chối/hết hạn trước khi tự động gỡ khỏi hàng chờ.
- `OQ-03`: Tích hợp thông báo SMS / Zalo / Email (`US-08`).
- `OQ-04`: Đổi lịch hàng loạt khi bác sĩ thay đổi cả ca làm việc.
- `OQ-05`: Cho phép 1 bệnh nhân đăng ký nhiều mục chờ trong cùng 1 chuyên khoa.

---

## 9. Handoff Checklist — 12 Tiêu chí AI-Ready (Bàn giao sang Day 3 / Assignment 3)

- [x] **1.** Bối cảnh & đính chính so với codebase thật (`HT-GAP-21`) đã rõ ràng.
- [x] **2.** Toàn bộ Business Rules MVP (`BR-01` → `BR-10`) đã đóng băng, có mã và nguồn quyết định.
- [x] **3.** Mọi User Stories MVP (`US-01` → `US-07`) có Acceptance Criteria `Given–When–Then` kiểm thử được.
- [x] **4.** Không còn `[CẦN XÁC NHẬN]` chặn đường triển khai; các điểm mở (`OQ-01..05`) được khoanh vùng ngoài scope.
- [x] **5.** Kiến trúc đã được chọn qua Trade-off Matrix + Phản biện độc lập và ghi nhận bằng MADR (`ADR-0008`, `ADR-0009`).
- [x] **6.** Mô hình dữ liệu có sẵn DDL SQL idempotent + partial unique indexes + secondary indexes.
- [x] **7.** Hợp đồng 6 API mới rõ method, path, role, payload, mã lỗi tiếng Việt và không sửa 16 API cũ.
- [x] **8.** Ánh xạ 1-1 từ Component sang đường dẫn file thật trong repo `medbook/`.
- [x] **9.** Quy tắc đồng thời, thứ tự khóa chống deadlock và tính idempotent đã đặc tả rõ.
- [x] **10.** Quy ước múi giờ (`CLINIC_TIMEZONE = Asia/Ho_Chi_Minh`) đã giải quyết triệt để `HT-GAP-23`.
- [x] **11.** Đã đánh giá Security & Reliability gồm 3 tình huống bắt buộc của WB-2.
- [x] **12.** 100% MVP Requirements truy vết được sang Design (0 Missing, 0 Unused) và tuân thủ `Constitution I–VIII`.
