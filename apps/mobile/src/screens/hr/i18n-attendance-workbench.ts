// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese and English copy for Stage 45 S45-4 (issue #12892):
// Mobile Manager Time & OT Exceptions Card, 1-tap triage, safe Batch Approve Clean,
// pre-payroll blocker & timesheet freeze banner, Global pack suppression, and Ly 4 deterministic
// checks + click-only metered brief. Zero em/en dashes, #1210 Vy-only compliant, exact parity.

const vi = {
  'hr.attendanceWorkbench.card.title': 'Xử lý ngoại lệ chấm công & OT',
  'hr.attendanceWorkbench.card.subtitle':
    'Theo dõi 5 nhóm ngoại lệ, chặn trước chốt lương, duyệt nhanh đơn sạch và 4 kiểm tra từ Ly.',
  'hr.attendanceWorkbench.card.refresh': 'Làm mới',
  'hr.attendanceWorkbench.card.loading': 'Đang tải bảng xử lý ngoại lệ chấm công & OT...',
  'hr.attendanceWorkbench.card.offlineBanner':
    'Đang ngoại tuyến: tạm dừng tải dữ liệu ngoại lệ và thao tác duyệt (0 yêu cầu mạng).',
  'hr.attendanceWorkbench.card.prevMonthA11y': 'Tháng trước',
  'hr.attendanceWorkbench.card.nextMonthA11y': 'Tháng sau',
  'hr.attendanceWorkbench.card.monthLabel': 'Tháng {month}',
  'hr.attendanceWorkbench.card.timezoneBadge': 'Múi giờ: {tz}',
  'hr.attendanceWorkbench.card.globalPackNotice':
    'Chế độ quốc tế: sử dụng múi giờ tổ chức ({tz}) và ẩn cảnh báo trần làm thêm Điều 107 Việt Nam.',
  'hr.attendanceWorkbench.card.bucketFilterA11y': 'Lọc theo nhóm ngoại lệ chấm công và OT',
  'hr.attendanceWorkbench.card.buckets.all': 'Tất cả ({count})',
  'hr.attendanceWorkbench.card.buckets.missing_checkout': 'Thiếu checkout ({count})',
  'hr.attendanceWorkbench.card.buckets.geofence_kiosk_anomaly': 'Bất thường vị trí / Kiosk ({count})',
  'hr.attendanceWorkbench.card.buckets.attendance_correction': 'Giải trình công ({count})',
  'hr.attendanceWorkbench.card.buckets.pending_overtime': 'OT chờ duyệt ({count})',
  'hr.attendanceWorkbench.card.buckets.timesheet_dispute': 'Khiếu nại bảng công ({count})',
  'hr.attendanceWorkbench.card.bucketBadge.missing_checkout': 'Thiếu checkout',
  'hr.attendanceWorkbench.card.bucketBadge.geofence_kiosk_anomaly': 'Vị trí / Kiosk',
  'hr.attendanceWorkbench.card.bucketBadge.attendance_correction': 'Giải trình công',
  'hr.attendanceWorkbench.card.bucketBadge.pending_overtime': 'OT chờ duyệt',
  'hr.attendanceWorkbench.card.bucketBadge.timesheet_dispute': 'Khiếu nại bảng công',

  'hr.attendanceWorkbench.card.readiness.heading': 'Sẵn sàng chốt bảng công trước tính lương',
  'hr.attendanceWorkbench.card.readiness.blockersBadge': '{count} mục chặn chốt lương',
  'hr.attendanceWorkbench.card.readiness.clearBadge': '0 mục chặn chốt lương',
  'hr.attendanceWorkbench.card.readiness.freezeFocusHint':
    'Đang tập trung vào trạng thái khóa bảng công cho kỳ {month}. Rà soát các mục chặn trước khi khóa trên web.',
  'hr.attendanceWorkbench.card.readiness.timesheetStatus.not_published': 'Bảng công: Chưa phát hành',
  'hr.attendanceWorkbench.card.readiness.timesheetStatus.draft': 'Bảng công: Bản nháp',
  'hr.attendanceWorkbench.card.readiness.timesheetStatus.published': 'Bảng công: Đã phát hành',
  'hr.attendanceWorkbench.card.readiness.timesheetStatus.locked': 'Bảng công: Đã khóa',
  'hr.attendanceWorkbench.card.readiness.payrollStatus.none': 'Kỳ lương: Chưa tạo',
  'hr.attendanceWorkbench.card.readiness.payrollStatus.draft': 'Kỳ lương: Bản nháp',
  'hr.attendanceWorkbench.card.readiness.payrollStatus.calculated': 'Kỳ lương: Đã tính',
  'hr.attendanceWorkbench.card.readiness.payrollStatus.approved': 'Kỳ lương: Đã duyệt',
  'hr.attendanceWorkbench.card.readiness.payrollStatus.paid': 'Kỳ lương: Đã chi trả',
  'hr.attendanceWorkbench.card.readiness.payrollStatus.closed': 'Kỳ lương: Đã khóa sổ',
  'hr.attendanceWorkbench.card.readiness.unconfirmedLine':
    'Còn {count} nhân sự chưa xác nhận bảng công.',
  'hr.attendanceWorkbench.card.readiness.canLockReady':
    'Đã đủ điều kiện khóa bảng công cho kỳ này trên Ludy web.',
  'hr.attendanceWorkbench.card.readiness.lockedNote':
    'Bảng công hoặc kỳ lương tháng này đã khóa; các thao tác duyệt được tạm khóa.',

  'hr.attendanceWorkbench.card.batchCleanBtn': 'Duyệt nhanh {count} đơn sạch',
  'hr.attendanceWorkbench.card.batchCleanConfirmTitle':
    'Xác nhận duyệt nhanh {count} đơn chấm công & OT sạch?',
  'hr.attendanceWorkbench.card.batchCleanConfirmBody':
    'Chỉ duyệt các đơn giải trình công và OT hợp lệ, không tự duyệt và không vượt trần an toàn.',
  'hr.attendanceWorkbench.card.batchCleanLimitNotice':
    'Mỗi lần duyệt tối đa {max} đơn; còn {remaining} đơn sạch sẽ chờ lượt tiếp theo.',
  'hr.attendanceWorkbench.card.batchCleanNoteLabel': 'Ghi chú duyệt hàng loạt (tùy chọn)',
  'hr.attendanceWorkbench.card.batchCleanNotePlaceholder': 'Nhập ghi chú ngắn...',
  'hr.attendanceWorkbench.card.batchCleanConfirmBtn': 'Xác nhận duyệt {count} đơn',
  'hr.attendanceWorkbench.card.batchCleanCancel': 'Hủy',
  'hr.attendanceWorkbench.card.batchCleanWorking': 'Đang duyệt hàng loạt...',
  'hr.attendanceWorkbench.card.batchCleanSuccess':
    'Đã duyệt {approved} đơn sạch ({corrections} giải trình, {overtimes} OT; bỏ qua {skipped}).',

  'hr.attendanceWorkbench.card.itemsHeading': 'Danh sách ngoại lệ ({count})',
  'hr.attendanceWorkbench.card.itemsEmpty':
    'Không có ngoại lệ chấm công hoặc OT nào trong phạm vi đang xem.',
  'hr.attendanceWorkbench.card.hoursLine': '{hours} giờ OT',
  'hr.attendanceWorkbench.card.timePairLine': 'Vào {checkIn} · Ra {checkOut}',
  'hr.attendanceWorkbench.card.checkInOnly': 'Vào {checkIn} · Chưa checkout',
  'hr.attendanceWorkbench.card.checkOutOnly': 'Ra {checkOut}',
  'hr.attendanceWorkbench.card.missingCountLine': 'Thiếu {count} lượt checkout',
  'hr.attendanceWorkbench.card.selfBadge': 'Của tôi',
  'hr.attendanceWorkbench.card.cleanBadge': 'Đủ điều kiện duyệt nhanh',
  'hr.attendanceWorkbench.card.capRiskBadge': 'Vượt trần OT Điều 107',
  'hr.attendanceWorkbench.card.capNearRiskBadge': 'Gần chạm trần OT Điều 107',
  'hr.attendanceWorkbench.card.capDetailLine':
    'Ngày: {daily}g · Tháng: {monthly}g/40g · Năm: {annual}g/{cap}g',
  'hr.attendanceWorkbench.card.anomaly.geofence_outside': 'Ngoài vùng chấm công',
  'hr.attendanceWorkbench.card.anomaly.kiosk_offline_pending': 'Kiosk ngoại tuyến chờ duyệt',
  'hr.attendanceWorkbench.card.anomaly.attendance_exception_pending': 'Ngoại lệ công chờ xử lý',
  'hr.attendanceWorkbench.card.selfBlocked':
    'Không thể tự duyệt đơn của chính mình (nguyên tắc bốn mắt).',
  'hr.attendanceWorkbench.card.nonInlineHint':
    'Mục này cần xử lý chi tiết ở bảng công web hoặc mục Kiosk ngoại tuyến.',
  'hr.attendanceWorkbench.card.reviewAction': 'Duyệt / Từ chối',
  'hr.attendanceWorkbench.card.closeReview': 'Đóng bảng duyệt',
  'hr.attendanceWorkbench.card.approveOneTap': 'Duyệt',
  'hr.attendanceWorkbench.card.approveL1OneTap': 'Duyệt cấp 1',
  'hr.attendanceWorkbench.card.approveFinalOneTap': 'Duyệt chốt',
  'hr.attendanceWorkbench.card.approving': 'Đang duyệt...',
  'hr.attendanceWorkbench.card.rejectOneTap': 'Từ chối',
  'hr.attendanceWorkbench.card.rejecting': 'Đang từ chối...',
  'hr.attendanceWorkbench.card.noteLabel': 'Ghi chú duyệt hoặc lý do từ chối (tùy chọn)',
  'hr.attendanceWorkbench.card.notePlaceholder': 'Nhập ghi chú ngắn...',
  'hr.attendanceWorkbench.card.approvedSuccess': 'Đã duyệt yêu cầu của {name}.',
  'hr.attendanceWorkbench.card.rejectedSuccess': 'Đã từ chối yêu cầu của {name}.',

  'hr.attendanceWorkbench.ly.heading': '4 kiểm tra rủi ro công & OT (Ly)',
  'hr.attendanceWorkbench.ly.zeroCostBadge': '0đ AI · Kiểm tra chuẩn xác',
  'hr.attendanceWorkbench.ly.humanApprovalNote':
    'Ly là đồng nghiệp AI vận hành cung cấp 4 kiểm tra chuẩn xác và tóm tắt rủi ro công để tham khảo; quản lý hoặc HR luôn quyết định phê duyệt và khóa bảng công.',
  'hr.attendanceWorkbench.ly.check.attendance_missing_checkout_unclosed':
    'Lượt thiếu checkout chưa đóng',
  'hr.attendanceWorkbench.ly.check.attendance_kiosk_geofence_anomaly_pending':
    'Bất thường vị trí & Kiosk chờ duyệt',
  'hr.attendanceWorkbench.ly.check.attendance_ot_pending_or_cap_risk':
    'OT chờ duyệt hoặc rủi ro trần giờ',
  'hr.attendanceWorkbench.ly.check.attendance_timesheet_dispute_blocking_payroll':
    'Khiếu nại bảng công chặn tính lương',
  'hr.attendanceWorkbench.ly.severity.info': 'Ổn định',
  'hr.attendanceWorkbench.ly.severity.warn': 'Cảnh báo',
  'hr.attendanceWorkbench.ly.severity.block': 'Chặn lương',
  'hr.attendanceWorkbench.ly.briefButton': 'Tạo tóm tắt rủi ro công & OT (Ly)',
  'hr.attendanceWorkbench.ly.briefRunning': 'Ly đang tổng hợp tóm tắt...',
  'hr.attendanceWorkbench.ly.aiOffBadge': 'AI đang tắt (4 kiểm tra chuẩn xác vẫn chạy)',
  'hr.attendanceWorkbench.ly.aiBudgetBadge':
    'Hết ngân sách AI (dùng bản tóm tắt chuẩn xác)',
  'hr.attendanceWorkbench.ly.taintedBadge': 'Nội dung AI tham khảo (cần người duyệt)',
  'hr.attendanceWorkbench.ly.mode.used': 'Tóm tắt bởi Ly',
  'hr.attendanceWorkbench.ly.mode.off': 'Bản chuẩn xác (AI tắt)',
  'hr.attendanceWorkbench.ly.mode.over_budget': 'Bản chuẩn xác (hết ngân sách AI)',
  'hr.attendanceWorkbench.ly.mode.rate_limited': 'Bản chuẩn xác (giới hạn tần suất)',
  'hr.attendanceWorkbench.ly.mode.refused': 'Bản chuẩn xác (kiểm soát an toàn)',
  'hr.attendanceWorkbench.ly.mode.unavailable': 'Bản chuẩn xác (AI tạm gián đoạn)',
  'hr.attendanceWorkbench.ly.mode.not_requested': '4 kiểm tra chuẩn xác (0đ AI)',
  'hr.attendanceWorkbench.ly.highlightsHeading': 'Điểm cần lưu ý',
  'hr.attendanceWorkbench.ly.nextActionsHeading': 'Hành động gợi ý',

  'hr.attendanceWorkbench.error.invalidMonth':
    'Tháng bảng công không hợp lệ (định dạng YYYY-MM).',
  'hr.attendanceWorkbench.error.rateLimited':
    'Thao tác quá nhanh. Hãy thử lại sau ít giây.',
  'hr.attendanceWorkbench.error.noteInvalid':
    'Ghi chú vượt quá độ dài cho phép hoặc chứa ký tự không hợp lệ.',
  'hr.attendanceWorkbench.error.periodLocked':
    'Bảng công hoặc kỳ lương tháng này đã khóa nên không thể thay đổi.',
  'hr.attendanceWorkbench.error.emptyBatch':
    'Không có đơn sạch nào đủ điều kiện duyệt hàng loạt.',
  'hr.attendanceWorkbench.error.conflict':
    'Trạng thái đơn đã thay đổi. Đang tải lại dữ liệu mới nhất.',
  'hr.attendanceWorkbench.error.generic':
    'Chưa tải được dữ liệu ngoại lệ chấm công & OT. Hãy thử lại.',
} as const;

type HrAttendanceWorkbenchMessageKey = keyof typeof vi;

const en: Record<HrAttendanceWorkbenchMessageKey, string> = {
  'hr.attendanceWorkbench.card.title': 'Time & OT Exceptions Workbench',
  'hr.attendanceWorkbench.card.subtitle':
    'Track all 5 exception buckets, pre-payroll blockers, safe batch approvals, and 4 deterministic checks from Ly.',
  'hr.attendanceWorkbench.card.refresh': 'Refresh',
  'hr.attendanceWorkbench.card.loading': 'Loading Time & OT exceptions workbench...',
  'hr.attendanceWorkbench.card.offlineBanner':
    'Offline: live exception reads and triage actions are paused (0 network calls).',
  'hr.attendanceWorkbench.card.prevMonthA11y': 'Previous month',
  'hr.attendanceWorkbench.card.nextMonthA11y': 'Next month',
  'hr.attendanceWorkbench.card.monthLabel': 'Month {month}',
  'hr.attendanceWorkbench.card.timezoneBadge': 'Timezone: {tz}',
  'hr.attendanceWorkbench.card.globalPackNotice':
    'Global mode: using organization timezone ({tz}) with Vietnam statutory OT cap alerts suppressed.',
  'hr.attendanceWorkbench.card.bucketFilterA11y': 'Filter attendance and OT exception buckets',
  'hr.attendanceWorkbench.card.buckets.all': 'All ({count})',
  'hr.attendanceWorkbench.card.buckets.missing_checkout': 'Missing checkout ({count})',
  'hr.attendanceWorkbench.card.buckets.geofence_kiosk_anomaly': 'Geofence / Kiosk ({count})',
  'hr.attendanceWorkbench.card.buckets.attendance_correction': 'Corrections ({count})',
  'hr.attendanceWorkbench.card.buckets.pending_overtime': 'Pending OT ({count})',
  'hr.attendanceWorkbench.card.buckets.timesheet_dispute': 'Disputes ({count})',
  'hr.attendanceWorkbench.card.bucketBadge.missing_checkout': 'Missing checkout',
  'hr.attendanceWorkbench.card.bucketBadge.geofence_kiosk_anomaly': 'Geofence / Kiosk',
  'hr.attendanceWorkbench.card.bucketBadge.attendance_correction': 'Correction',
  'hr.attendanceWorkbench.card.bucketBadge.pending_overtime': 'Pending OT',
  'hr.attendanceWorkbench.card.bucketBadge.timesheet_dispute': 'Timesheet dispute',

  'hr.attendanceWorkbench.card.readiness.heading': 'Pre-payroll timesheet readiness',
  'hr.attendanceWorkbench.card.readiness.blockersBadge': '{count} pre-payroll blocker(s)',
  'hr.attendanceWorkbench.card.readiness.clearBadge': '0 pre-payroll blockers',
  'hr.attendanceWorkbench.card.readiness.freezeFocusHint':
    'Focused on timesheet freeze status for {month}. Resolve remaining blockers before locking on web.',
  'hr.attendanceWorkbench.card.readiness.timesheetStatus.not_published': 'Timesheet: Not published',
  'hr.attendanceWorkbench.card.readiness.timesheetStatus.draft': 'Timesheet: Draft',
  'hr.attendanceWorkbench.card.readiness.timesheetStatus.published': 'Timesheet: Published',
  'hr.attendanceWorkbench.card.readiness.timesheetStatus.locked': 'Timesheet: Locked',
  'hr.attendanceWorkbench.card.readiness.payrollStatus.none': 'Payroll: Not created',
  'hr.attendanceWorkbench.card.readiness.payrollStatus.draft': 'Payroll: Draft',
  'hr.attendanceWorkbench.card.readiness.payrollStatus.calculated': 'Payroll: Calculated',
  'hr.attendanceWorkbench.card.readiness.payrollStatus.approved': 'Payroll: Approved',
  'hr.attendanceWorkbench.card.readiness.payrollStatus.paid': 'Payroll: Paid',
  'hr.attendanceWorkbench.card.readiness.payrollStatus.closed': 'Payroll: Closed',
  'hr.attendanceWorkbench.card.readiness.unconfirmedLine':
    '{count} employee(s) have not confirmed their timesheet yet.',
  'hr.attendanceWorkbench.card.readiness.canLockReady':
    'Ready to lock the timesheet period on Ludy web.',
  'hr.attendanceWorkbench.card.readiness.lockedNote':
    'This period or payroll run is locked; approval actions are disabled.',

  'hr.attendanceWorkbench.card.batchCleanBtn': 'Batch approve {count} clean',
  'hr.attendanceWorkbench.card.batchCleanConfirmTitle':
    'Confirm batch approval of {count} clean Time & OT request(s)?',
  'hr.attendanceWorkbench.card.batchCleanConfirmBody':
    'Approves only eligible attendance corrections and overtime requests with no self-approval or cap breach.',
  'hr.attendanceWorkbench.card.batchCleanLimitNotice':
    'Up to {max} items per batch; {remaining} remaining clean item(s) can be approved in the next pass.',
  'hr.attendanceWorkbench.card.batchCleanNoteLabel': 'Batch approval note (optional)',
  'hr.attendanceWorkbench.card.batchCleanNotePlaceholder': 'Enter a short note...',
  'hr.attendanceWorkbench.card.batchCleanConfirmBtn': 'Confirm approve ({count})',
  'hr.attendanceWorkbench.card.batchCleanCancel': 'Cancel',
  'hr.attendanceWorkbench.card.batchCleanWorking': 'Batch approving...',
  'hr.attendanceWorkbench.card.batchCleanSuccess':
    'Approved {approved} clean item(s) ({corrections} correction(s), {overtimes} OT; {skipped} skipped).',

  'hr.attendanceWorkbench.card.itemsHeading': 'Exception items ({count})',
  'hr.attendanceWorkbench.card.itemsEmpty':
    'No time or overtime exceptions in this scope.',
  'hr.attendanceWorkbench.card.hoursLine': '{hours}h OT',
  'hr.attendanceWorkbench.card.timePairLine': 'In {checkIn} · Out {checkOut}',
  'hr.attendanceWorkbench.card.checkInOnly': 'In {checkIn} · Missing checkout',
  'hr.attendanceWorkbench.card.checkOutOnly': 'Out {checkOut}',
  'hr.attendanceWorkbench.card.missingCountLine': '{count} missing checkout(s)',
  'hr.attendanceWorkbench.card.selfBadge': 'Mine',
  'hr.attendanceWorkbench.card.cleanBadge': 'Clean batch eligible',
  'hr.attendanceWorkbench.card.capRiskBadge': 'Art. 107 OT cap breach',
  'hr.attendanceWorkbench.card.capNearRiskBadge': 'Near Art. 107 OT cap',
  'hr.attendanceWorkbench.card.capDetailLine':
    'Day: {daily}h · Month: {monthly}h/40h · Year: {annual}h/{cap}h',
  'hr.attendanceWorkbench.card.anomaly.geofence_outside': 'Outside geofence',
  'hr.attendanceWorkbench.card.anomaly.kiosk_offline_pending': 'Offline kiosk punch pending',
  'hr.attendanceWorkbench.card.anomaly.attendance_exception_pending': 'Attendance exception pending',
  'hr.attendanceWorkbench.card.selfBlocked':
    'Self-approval is blocked (four-eyes rule).',
  'hr.attendanceWorkbench.card.nonInlineHint':
    'Review this item on Ludy web or in the Kiosk Offline queue.',
  'hr.attendanceWorkbench.card.reviewAction': 'Approve / Reject',
  'hr.attendanceWorkbench.card.closeReview': 'Close review',
  'hr.attendanceWorkbench.card.approveOneTap': 'Approve',
  'hr.attendanceWorkbench.card.approveL1OneTap': 'Approve L1',
  'hr.attendanceWorkbench.card.approveFinalOneTap': 'Final approve',
  'hr.attendanceWorkbench.card.approving': 'Approving...',
  'hr.attendanceWorkbench.card.rejectOneTap': 'Reject',
  'hr.attendanceWorkbench.card.rejecting': 'Rejecting...',
  'hr.attendanceWorkbench.card.noteLabel':
    'Approval note or rejection reason (optional)',
  'hr.attendanceWorkbench.card.notePlaceholder': 'Enter a short note...',
  'hr.attendanceWorkbench.card.approvedSuccess': 'Approved request for {name}.',
  'hr.attendanceWorkbench.card.rejectedSuccess': 'Rejected request for {name}.',

  'hr.attendanceWorkbench.ly.heading': '4 Time & OT risk checks (Ly)',
  'hr.attendanceWorkbench.ly.zeroCostBadge': '0 AI cost · Deterministic checks',
  'hr.attendanceWorkbench.ly.humanApprovalNote':
    'Ly is an operational AI coworker that surfaces 4 deterministic checks and advisory risk summaries; managers and HR always decide approvals and timesheet freezes.',
  'hr.attendanceWorkbench.ly.check.attendance_missing_checkout_unclosed':
    'Unclosed missing checkouts',
  'hr.attendanceWorkbench.ly.check.attendance_kiosk_geofence_anomaly_pending':
    'Pending geofence & kiosk anomalies',
  'hr.attendanceWorkbench.ly.check.attendance_ot_pending_or_cap_risk':
    'Pending OT or cap risk',
  'hr.attendanceWorkbench.ly.check.attendance_timesheet_dispute_blocking_payroll':
    'Timesheet disputes blocking payroll',
  'hr.attendanceWorkbench.ly.severity.info': 'OK',
  'hr.attendanceWorkbench.ly.severity.warn': 'Warning',
  'hr.attendanceWorkbench.ly.severity.block': 'Payroll blocker',
  'hr.attendanceWorkbench.ly.briefButton': 'Generate Ly Time & OT brief',
  'hr.attendanceWorkbench.ly.briefRunning': 'Ly is generating brief...',
  'hr.attendanceWorkbench.ly.aiOffBadge': 'AI off (4 deterministic checks active)',
  'hr.attendanceWorkbench.ly.aiBudgetBadge':
    'AI budget spent (deterministic fallback)',
  'hr.attendanceWorkbench.ly.taintedBadge':
    'AI advisory draft (human review required)',
  'hr.attendanceWorkbench.ly.mode.used': 'Summarized by Ly',
  'hr.attendanceWorkbench.ly.mode.off': 'Deterministic (AI off)',
  'hr.attendanceWorkbench.ly.mode.over_budget': 'Deterministic (AI budget spent)',
  'hr.attendanceWorkbench.ly.mode.rate_limited': 'Deterministic (rate limited)',
  'hr.attendanceWorkbench.ly.mode.refused': 'Deterministic (safety guard)',
  'hr.attendanceWorkbench.ly.mode.unavailable': 'Deterministic (AI unavailable)',
  'hr.attendanceWorkbench.ly.mode.not_requested': '4 deterministic checks (0 AI cost)',
  'hr.attendanceWorkbench.ly.highlightsHeading': 'Key highlights',
  'hr.attendanceWorkbench.ly.nextActionsHeading': 'Suggested next actions',

  'hr.attendanceWorkbench.error.invalidMonth':
    'Invalid workbench month (expected YYYY-MM).',
  'hr.attendanceWorkbench.error.rateLimited':
    'Too many requests right now. Please try again shortly.',
  'hr.attendanceWorkbench.error.noteInvalid':
    'Note exceeds maximum length or contains invalid characters.',
  'hr.attendanceWorkbench.error.periodLocked':
    'This timesheet period or payroll run is locked and cannot be modified.',
  'hr.attendanceWorkbench.error.emptyBatch':
    'No clean eligible requests are available for batch approval.',
  'hr.attendanceWorkbench.error.conflict':
    'Request state changed. Refreshing latest data.',
  'hr.attendanceWorkbench.error.generic':
    'Could not load Time & OT exceptions data. Please try again.',
};

export const HR_ATTENDANCE_WORKBENCH_MESSAGES = {
  vi,
  en,
} as const;
