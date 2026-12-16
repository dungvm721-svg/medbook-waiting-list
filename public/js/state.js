export const state = {
  user: null,
  users: [],
  specializations: [],
  doctors: [],
  selectedDoctorId: null,
};

export const labels = {
  patient: "Bệnh nhân",
  staff: "Nhân viên",
  booked: "Chờ xác nhận",
  confirmed: "Đã xác nhận",
  cancelled: "Đã hủy",
  in_person: "Khám trực tiếp",
  online: "Tư vấn online",
  available: "Còn trống",
  urgent: "Khẩn cấp",
  high: "Ưu tiên cao",
  normal: "Thông thường",
  waiting: "Đang chờ",
  fulfilled: "Đã nhận lịch",
  pending: "Chờ phản hồi",
  accepted: "Đã chấp nhận",
  declined: "Đã từ chối",
  expired: "Đã hết hạn",
};
