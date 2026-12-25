// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese and English copy for Stage 44 S44-4 (issue #12706):
// Mobile 1-Tap Leave Smart Preview, Global BHXH suppression, Team OOO Calendar,
// inline approval sheet, and Ly 4 deterministic risk badges + optional brief.
// Zero em/en dashes, #1210 Vy-only compliant (operational coworker framing), exact key/placeholder parity.

const vi = {
  'hr.leaveCalendar.presets.heading': 'Chọn nhanh thời gian nghỉ',
  'hr.leaveCalendar.presets.halfDay': 'Nửa ngày (0.5)',
  'hr.leaveCalendar.presets.fullDay': 'Cả ngày (1)',
  'hr.leaveCalendar.presets.tomorrow': 'Ngày mai',
  'hr.leaveCalendar.presets.nextMonFri': 'T2-T6 tuần sau',
  'hr.leaveCalendar.presets.clampedMonthHint':
    'Đã giới hạn đến cuối tháng {month} để giữ đơn trong cùng một tháng.',

  'hr.leaveCalendar.kinds.global.sickness_bhxh': 'Nghỉ ốm',
  'hr.leaveCalendar.kinds.global.maternity_bhxh': 'Nghỉ thai sản / chăm con',
  'hr.leaveCalendar.globalPackNotice':
    'Chế độ quốc tế: ẩn trường chứng từ BHXH Việt Nam và áp dụng chính sách nghỉ của tổ chức.',

  'hr.leaveCalendar.preview.heading': 'Xem trước thông minh trước khi gửi',
  'hr.leaveCalendar.preview.loading': 'Đang tính ngày công, số dư phép và độ phủ nhóm...',
  'hr.leaveCalendar.preview.offlineHint':
    'Đang ngoại tuyến: tạm dừng xem trước trực tuyến (không gửi yêu cầu mạng).',
  'hr.leaveCalendar.preview.workdaysLine':
    '{workdays} ngày làm việc ({requested} ngày yêu cầu)',
  'hr.leaveCalendar.preview.holidaysExcluded': 'Đã trừ {count} ngày lễ',
  'hr.leaveCalendar.preview.compWorkdays': 'Gồm {count} ngày làm bù',
  'hr.leaveCalendar.preview.balanceLabel': 'Số dư phép năm',
  'hr.leaveCalendar.preview.balanceTransition': '{before} -> {after} ngày',
  'hr.leaveCalendar.preview.carryoverUsed': 'Dùng phép tồn Q1: {days} ngày',
  'hr.leaveCalendar.preview.compOffLabel': 'Số dư nghỉ bù',
  'hr.leaveCalendar.preview.compOffTransition': '{before}g -> {after}g',
  'hr.leaveCalendar.preview.exceedsBalance':
    'Cảnh báo: số ngày xin nghỉ vượt quá số dư phép khả dụng.',
  'hr.leaveCalendar.preview.coverageLabel': 'Độ phủ bộ phận ({dept})',
  'hr.leaveCalendar.preview.coverageNoDept': 'Độ phủ bộ phận',
  'hr.leaveCalendar.preview.coverageTransition':
    '{before}% -> {after}% ({overlapping}/{headcount} người nghỉ trùng)',
  'hr.leaveCalendar.preview.risk.normal': 'Ổn định',
  'hr.leaveCalendar.preview.risk.watch': 'Cần chú ý',
  'hr.leaveCalendar.preview.risk.risk': 'Nguy cơ thiếu người',
  'hr.leaveCalendar.preview.overlapPeers': 'Đồng nghiệp nghỉ trùng: {names}',
  'hr.leaveCalendar.preview.payrollHeading': 'Ảnh hưởng bảng lương',
  'hr.leaveCalendar.preview.payroll.paid_leave_no_deduction':
    'Nghỉ hưởng lương: không trừ lương trong kỳ này.',
  'hr.leaveCalendar.preview.payroll.unpaid_prorata_estimated':
    'Nghỉ không lương: ước tính khấu trừ {amount} (cơ sở ngày công {dailyRate}).',
  'hr.leaveCalendar.preview.payroll.unpaid_no_prior_payslip':
    'Nghỉ không lương: sẽ tính giảm trừ theo ngày công khi chốt lương (chưa có kỳ lương trước để ước tính).',
  'hr.leaveCalendar.preview.payroll.vn_bhxh_social_insurance_fund':
    'Chế độ BHXH Việt Nam: doanh nghiệp không trả lương những ngày nghỉ này; quyền lợi chi trả qua quỹ BHXH khi đủ hồ sơ.',
  'hr.leaveCalendar.preview.payroll.global_statutory_or_unpaid_policy':
    'Áp dụng quy định nghỉ ốm hoặc chăm con theo luật địa phương hoặc chính sách tổ chức.',
  'hr.leaveCalendar.preview.attendanceBonusAtRisk':
    'Lưu ý: nghỉ không lương có thể ảnh hưởng phụ cấp chuyên cần tháng này.',

  'hr.leaveCalendar.card.title': 'Lịch nghỉ phép & công tác nhóm',
  'hr.leaveCalendar.card.subtitlePeer':
    'Xem đồng nghiệp vắng mặt và ngày lễ (ẩn loại nghỉ và lý do riêng tư).',
  'hr.leaveCalendar.card.subtitleManager':
    'Theo dõi độ phủ hằng ngày, đơn chờ duyệt và 4 kiểm tra rủi ro từ Ly.',
  'hr.leaveCalendar.card.refresh': 'Làm mới',
  'hr.leaveCalendar.card.loading': 'Đang tải lịch nghỉ nhóm...',
  'hr.leaveCalendar.card.offlineBanner':
    'Đang ngoại tuyến: không thể tải lịch nghỉ trực tuyến hoặc gửi quyết định duyệt.',
  'hr.leaveCalendar.card.viewTwoWeek': '2 tuần',
  'hr.leaveCalendar.card.viewMonth': '1 tháng',
  'hr.leaveCalendar.card.prevPeriodA11y': 'Kỳ lịch trước',
  'hr.leaveCalendar.card.nextPeriodA11y': 'Kỳ lịch tiếp theo',
  'hr.leaveCalendar.card.periodRange': '{start} -> {end}',
  'hr.leaveCalendar.card.deptAll': 'Tất cả bộ phận',
  'hr.leaveCalendar.card.branchAll': 'Tất cả chi nhánh',
  'hr.leaveCalendar.card.showPending': 'Hiện đơn chờ duyệt',
  'hr.leaveCalendar.card.hidePending': 'Chỉ xem đã duyệt',
  'hr.leaveCalendar.card.outTodayHeading': 'Vắng mặt hôm nay ({count})',
  'hr.leaveCalendar.card.outTodayEmpty':
    'Hôm nay chưa có ai nghỉ phép hoặc đi công tác.',
  'hr.leaveCalendar.card.outTodayRow': '{name} · {source} ({start} -> {end})',
  'hr.leaveCalendar.card.outTodaySingle': '{name} · {source} ({date})',
  'hr.leaveCalendar.card.stripHeading': 'Độ phủ 14 ngày tới',
  'hr.leaveCalendar.card.stripCoverage': 'Độ phủ {pct}%',
  'hr.leaveCalendar.card.stripProjected': 'Nếu duyệt: {pct}%',
  'hr.leaveCalendar.card.stripCounts': '{approved} duyệt · {pending} chờ',
  'hr.leaveCalendar.card.holidayBadge': 'Nghỉ lễ',
  'hr.leaveCalendar.card.compWorkdayBadge': 'Làm bù',
  'hr.leaveCalendar.card.holidaysHeading': 'Ngày lễ trong kỳ ({count})',
  'hr.leaveCalendar.card.entriesHeading': 'Lịch vắng mặt trong kỳ ({count})',
  'hr.leaveCalendar.card.entriesEmpty':
    'Không có lịch nghỉ phép hoặc công tác trong giai đoạn này.',
  'hr.leaveCalendar.card.sourceLeave': 'Vắng mặt (OOO)',
  'hr.leaveCalendar.card.sourceTrip': 'Đi công tác',
  'hr.leaveCalendar.card.selfBadge': 'Của tôi',
  'hr.leaveCalendar.card.pendingBadge': 'Chờ duyệt',
  'hr.leaveCalendar.card.approvedBadge': 'Đã duyệt',
  'hr.leaveCalendar.card.coverageDelta': 'Độ phủ bộ phận: {before}% -> {after}%',
  'hr.leaveCalendar.card.overlapCount': 'Trùng lịch với {count} đồng nghiệp',
  'hr.leaveCalendar.card.selfBlocked':
    'Không thể tự duyệt đơn của chính mình (nguyên tắc bốn mắt).',
  'hr.leaveCalendar.card.cancelOwn': 'Hủy đơn của tôi',
  'hr.leaveCalendar.card.cancelling': 'Đang hủy...',
  'hr.leaveCalendar.card.cancelledSuccess': 'Đã hủy đơn xin nghỉ phép của bạn.',
  'hr.leaveCalendar.card.reviewAction': 'Duyệt / Từ chối',
  'hr.leaveCalendar.card.closeReview': 'Đóng bảng duyệt',
  'hr.leaveCalendar.card.approveOneTap': 'Duyệt đơn',
  'hr.leaveCalendar.card.approving': 'Đang duyệt...',
  'hr.leaveCalendar.card.rejectOneTap': 'Từ chối',
  'hr.leaveCalendar.card.rejecting': 'Đang từ chối...',
  'hr.leaveCalendar.card.noteLabel': 'Ghi chú duyệt hoặc lý do từ chối (tùy chọn)',
  'hr.leaveCalendar.card.notePlaceholder': 'Nhập ghi chú ngắn...',
  'hr.leaveCalendar.card.approvedSuccess': 'Đã duyệt đơn nghỉ phép của {name}.',
  'hr.leaveCalendar.card.rejectedSuccess': 'Đã từ chối đơn nghỉ phép của {name}.',
  'hr.leaveCalendar.card.batchCleanBtn': 'Duyệt nhanh {count} đơn sạch',
  'hr.leaveCalendar.card.batchCleanConfirmTitle':
    'Xác nhận duyệt nhanh {count} đơn nghỉ sạch?',
  'hr.leaveCalendar.card.batchCleanConfirmBody':
    'Chỉ duyệt các đơn không trùng lịch đồng nghiệp, không tự duyệt và vẫn giữ độ phủ an toàn.',
  'hr.leaveCalendar.card.batchCleanConfirmBtn': 'Xác nhận duyệt {count} đơn',
  'hr.leaveCalendar.card.batchCleanCancel': 'Hủy',
  'hr.leaveCalendar.card.batchCleanWorking': 'Đang duyệt hàng loạt...',
  'hr.leaveCalendar.card.batchCleanSuccess':
    'Đã duyệt {approved} đơn sạch (bỏ qua {skipped}).',

  'hr.leaveCalendar.ly.heading': 'Kiểm tra rủi ro lịch nghỉ (Ly)',
  'hr.leaveCalendar.ly.zeroCostBadge': '0đ AI · Kiểm tra chuẩn xác',
  'hr.leaveCalendar.ly.humanApprovalNote':
    'Ly là đồng nghiệp AI vận hành cung cấp kiểm tra rủi ro và tóm tắt để tham khảo; quản lý hoặc HR luôn quyết định phê duyệt.',
  'hr.leaveCalendar.ly.check.leave_department_coverage_drop':
    'Rủi ro giảm độ phủ bộ phận',
  'hr.leaveCalendar.ly.check.leave_pending_sla_overdue':
    'Đơn nghỉ chờ duyệt quá hạn SLA',
  'hr.leaveCalendar.ly.check.leave_balance_or_carryover_risk':
    'Rủi ro số dư phép hoặc phép tồn Q1',
  'hr.leaveCalendar.ly.check.leave_vn_global_pack_guard':
    'Kiểm tra phân tách gói VN / Toàn cầu',
  'hr.leaveCalendar.ly.severity.info': 'Ổn định',
  'hr.leaveCalendar.ly.severity.warn': 'Cảnh báo',
  'hr.leaveCalendar.ly.severity.block': 'Cần xử lý gấp',
  'hr.leaveCalendar.ly.briefButton': 'Tạo tóm tắt lịch nghỉ (Ly)',
  'hr.leaveCalendar.ly.briefRunning': 'Ly đang tổng hợp tóm tắt...',
  'hr.leaveCalendar.ly.aiOffBadge': 'AI đang tắt (vẫn chạy kiểm tra chuẩn xác)',
  'hr.leaveCalendar.ly.aiBudgetBadge':
    'Hết ngân sách AI (dùng tóm tắt chuẩn xác)',
  'hr.leaveCalendar.ly.taintedBadge': 'Nội dung AI tham khảo (cần người duyệt)',
  'hr.leaveCalendar.ly.mode.used': 'Tóm tắt bởi Ly',
  'hr.leaveCalendar.ly.mode.off': 'Bản chuẩn xác (AI tắt)',
  'hr.leaveCalendar.ly.mode.over_budget': 'Bản chuẩn xác (hết ngân sách AI)',
  'hr.leaveCalendar.ly.mode.rate_limited': 'Bản chuẩn xác (giới hạn tần suất)',
  'hr.leaveCalendar.ly.mode.refused': 'Bản chuẩn xác (kiểm soát an toàn)',
  'hr.leaveCalendar.ly.mode.unavailable': 'Bản chuẩn xác (AI tạm gián đoạn)',
  'hr.leaveCalendar.ly.mode.not_requested': '4 kiểm tra chuẩn xác (0đ AI)',
  'hr.leaveCalendar.ly.highlightsHeading': 'Điểm cần lưu ý',
  'hr.leaveCalendar.ly.nextActionsHeading': 'Hành động gợi ý',

  'hr.leaveCalendar.error.invalidRange':
    'Khoảng ngày lịch nghỉ không hợp lệ (tối đa 93 ngày).',
  'hr.leaveCalendar.error.rateLimited':
    'Thao tác quá nhanh. Hãy thử lại sau ít giây.',
  'hr.leaveCalendar.error.generic':
    'Chưa tải được dữ liệu lịch nghỉ. Hãy thử lại.',
} as const;

type HrLeaveCalendarMessageKey = keyof typeof vi;

const en: Record<HrLeaveCalendarMessageKey, string> = {
  'hr.leaveCalendar.presets.heading': 'Quick duration presets',
  'hr.leaveCalendar.presets.halfDay': 'Half day (0.5)',
  'hr.leaveCalendar.presets.fullDay': 'Full day (1)',
  'hr.leaveCalendar.presets.tomorrow': 'Tomorrow',
  'hr.leaveCalendar.presets.nextMonFri': 'Next Mon-Fri',
  'hr.leaveCalendar.presets.clampedMonthHint':
    'Clamped to the end of {month} to keep the request within one calendar month.',

  'hr.leaveCalendar.kinds.global.sickness_bhxh': 'Sick Leave',
  'hr.leaveCalendar.kinds.global.maternity_bhxh': 'Parental Leave',
  'hr.leaveCalendar.globalPackNotice':
    'Global mode: Vietnam SI certificate fields are hidden and organization leave policy applies.',

  'hr.leaveCalendar.preview.heading': 'Smart leave preview',
  'hr.leaveCalendar.preview.loading':
    'Calculating workdays, leave balance, and team coverage...',
  'hr.leaveCalendar.preview.offlineHint':
    'Offline: live smart preview is paused with zero network calls.',
  'hr.leaveCalendar.preview.workdaysLine':
    '{workdays} workday(s) ({requested} requested day(s))',
  'hr.leaveCalendar.preview.holidaysExcluded': 'Excluded {count} holiday(s)',
  'hr.leaveCalendar.preview.compWorkdays':
    'Includes {count} compensatory workday(s)',
  'hr.leaveCalendar.preview.balanceLabel': 'Annual leave balance',
  'hr.leaveCalendar.preview.balanceTransition': '{before} -> {after} day(s)',
  'hr.leaveCalendar.preview.carryoverUsed': 'Q1 carryover used: {days} day(s)',
  'hr.leaveCalendar.preview.compOffLabel': 'Comp-off balance',
  'hr.leaveCalendar.preview.compOffTransition': '{before}h -> {after}h',
  'hr.leaveCalendar.preview.exceedsBalance':
    'Warning: requested days exceed your available leave balance.',
  'hr.leaveCalendar.preview.coverageLabel': 'Department coverage ({dept})',
  'hr.leaveCalendar.preview.coverageNoDept': 'Department coverage',
  'hr.leaveCalendar.preview.coverageTransition':
    '{before}% -> {after}% ({overlapping}/{headcount} overlapping)',
  'hr.leaveCalendar.preview.risk.normal': 'Normal',
  'hr.leaveCalendar.preview.risk.watch': 'Watch',
  'hr.leaveCalendar.preview.risk.risk': 'Coverage risk',
  'hr.leaveCalendar.preview.overlapPeers': 'Overlapping teammates: {names}',
  'hr.leaveCalendar.preview.payrollHeading': 'Payroll impact',
  'hr.leaveCalendar.preview.payroll.paid_leave_no_deduction':
    'Paid leave: no payroll deduction for this period.',
  'hr.leaveCalendar.preview.payroll.unpaid_prorata_estimated':
    'Unpaid leave: estimated deduction {amount} (daily basis {dailyRate}).',
  'hr.leaveCalendar.preview.payroll.unpaid_no_prior_payslip':
    'Unpaid leave: prorated when payroll runs (no prior payslip to estimate).',
  'hr.leaveCalendar.preview.payroll.vn_bhxh_social_insurance_fund':
    'Vietnam SI leave: employer does not pay these days; benefits are claimed from Vietnam Social Insurance.',
  'hr.leaveCalendar.preview.payroll.global_statutory_or_unpaid_policy':
    'Handled under local statutory or organization leave policy.',
  'hr.leaveCalendar.preview.attendanceBonusAtRisk':
    'Note: unpaid leave may affect your monthly attendance bonus.',

  'hr.leaveCalendar.card.title': 'Team Leave & OOO Calendar',
  'hr.leaveCalendar.card.subtitlePeer':
    'See teammates out of office and holidays (leave types and reasons stay private).',
  'hr.leaveCalendar.card.subtitleManager':
    'Track daily coverage, pending leave overlays, and 4 deterministic risk checks from Ly.',
  'hr.leaveCalendar.card.refresh': 'Refresh',
  'hr.leaveCalendar.card.loading': 'Loading team OOO calendar...',
  'hr.leaveCalendar.card.offlineBanner':
    'Offline: live calendar reads and approval actions are paused.',
  'hr.leaveCalendar.card.viewTwoWeek': '2 weeks',
  'hr.leaveCalendar.card.viewMonth': 'Month',
  'hr.leaveCalendar.card.prevPeriodA11y': 'Previous calendar period',
  'hr.leaveCalendar.card.nextPeriodA11y': 'Next calendar period',
  'hr.leaveCalendar.card.periodRange': '{start} -> {end}',
  'hr.leaveCalendar.card.deptAll': 'All departments',
  'hr.leaveCalendar.card.branchAll': 'All branches',
  'hr.leaveCalendar.card.showPending': 'Show pending',
  'hr.leaveCalendar.card.hidePending': 'Approved only',
  'hr.leaveCalendar.card.outTodayHeading': 'Out today ({count})',
  'hr.leaveCalendar.card.outTodayEmpty': 'Everyone is scheduled in today.',
  'hr.leaveCalendar.card.outTodayRow': '{name} · {source} ({start} -> {end})',
  'hr.leaveCalendar.card.outTodaySingle': '{name} · {source} ({date})',
  'hr.leaveCalendar.card.stripHeading': 'Next 14 days coverage',
  'hr.leaveCalendar.card.stripCoverage': '{pct}% coverage',
  'hr.leaveCalendar.card.stripProjected': 'If approved: {pct}%',
  'hr.leaveCalendar.card.stripCounts': '{approved} approved · {pending} pending',
  'hr.leaveCalendar.card.holidayBadge': 'Holiday',
  'hr.leaveCalendar.card.compWorkdayBadge': 'Comp workday',
  'hr.leaveCalendar.card.holidaysHeading': 'Holidays in window ({count})',
  'hr.leaveCalendar.card.entriesHeading': 'Schedule entries ({count})',
  'hr.leaveCalendar.card.entriesEmpty':
    'No leave or business trip entries in this window.',
  'hr.leaveCalendar.card.sourceLeave': 'Out of office',
  'hr.leaveCalendar.card.sourceTrip': 'Business trip',
  'hr.leaveCalendar.card.selfBadge': 'Mine',
  'hr.leaveCalendar.card.pendingBadge': 'Pending',
  'hr.leaveCalendar.card.approvedBadge': 'Approved',
  'hr.leaveCalendar.card.coverageDelta': 'Dept coverage: {before}% -> {after}%',
  'hr.leaveCalendar.card.overlapCount': 'Overlaps {count} teammate(s)',
  'hr.leaveCalendar.card.selfBlocked':
    'Self-approval is blocked (four-eyes rule).',
  'hr.leaveCalendar.card.cancelOwn': 'Cancel my request',
  'hr.leaveCalendar.card.cancelling': 'Cancelling...',
  'hr.leaveCalendar.card.cancelledSuccess': 'Your leave request was cancelled.',
  'hr.leaveCalendar.card.reviewAction': 'Approve / Reject',
  'hr.leaveCalendar.card.closeReview': 'Close review',
  'hr.leaveCalendar.card.approveOneTap': 'Approve',
  'hr.leaveCalendar.card.approving': 'Approving...',
  'hr.leaveCalendar.card.rejectOneTap': 'Reject',
  'hr.leaveCalendar.card.rejecting': 'Rejecting...',
  'hr.leaveCalendar.card.noteLabel':
    'Approval note or rejection reason (optional)',
  'hr.leaveCalendar.card.notePlaceholder': 'Enter a short note...',
  'hr.leaveCalendar.card.approvedSuccess': 'Approved leave request for {name}.',
  'hr.leaveCalendar.card.rejectedSuccess': 'Rejected leave request for {name}.',
  'hr.leaveCalendar.card.batchCleanBtn': 'Batch approve {count} clean',
  'hr.leaveCalendar.card.batchCleanConfirmTitle':
    'Confirm batch approval of {count} clean request(s)?',
  'hr.leaveCalendar.card.batchCleanConfirmBody':
    'Approves only requests with no teammate overlaps, no self-approval block, and safe coverage.',
  'hr.leaveCalendar.card.batchCleanConfirmBtn': 'Confirm approve ({count})',
  'hr.leaveCalendar.card.batchCleanCancel': 'Cancel',
  'hr.leaveCalendar.card.batchCleanWorking': 'Batch approving...',
  'hr.leaveCalendar.card.batchCleanSuccess':
    'Approved {approved} clean request(s) ({skipped} skipped).',

  'hr.leaveCalendar.ly.heading': 'Leave calendar risk checks (Ly)',
  'hr.leaveCalendar.ly.zeroCostBadge': '0 AI cost · Deterministic checks',
  'hr.leaveCalendar.ly.humanApprovalNote':
    'Ly is an operational AI coworker that surfaces risk checks and summaries for reference; managers and HR always make approval decisions.',
  'hr.leaveCalendar.ly.check.leave_department_coverage_drop':
    'Department coverage drop risk',
  'hr.leaveCalendar.ly.check.leave_pending_sla_overdue':
    'Pending leave SLA overdue',
  'hr.leaveCalendar.ly.check.leave_balance_or_carryover_risk':
    'Leave balance or Q1 carryover risk',
  'hr.leaveCalendar.ly.check.leave_vn_global_pack_guard':
    'VN / Global pack isolation check',
  'hr.leaveCalendar.ly.severity.info': 'OK',
  'hr.leaveCalendar.ly.severity.warn': 'Warning',
  'hr.leaveCalendar.ly.severity.block': 'Action needed',
  'hr.leaveCalendar.ly.briefButton': 'Generate Ly calendar brief',
  'hr.leaveCalendar.ly.briefRunning': 'Ly is generating brief...',
  'hr.leaveCalendar.ly.aiOffBadge': 'AI off (deterministic checks active)',
  'hr.leaveCalendar.ly.aiBudgetBadge':
    'AI budget spent (deterministic fallback)',
  'hr.leaveCalendar.ly.taintedBadge':
    'AI advisory draft (human review required)',
  'hr.leaveCalendar.ly.mode.used': 'Summarized by Ly',
  'hr.leaveCalendar.ly.mode.off': 'Deterministic (AI off)',
  'hr.leaveCalendar.ly.mode.over_budget': 'Deterministic (AI budget spent)',
  'hr.leaveCalendar.ly.mode.rate_limited': 'Deterministic (rate limited)',
  'hr.leaveCalendar.ly.mode.refused': 'Deterministic (safety guard)',
  'hr.leaveCalendar.ly.mode.unavailable': 'Deterministic (AI unavailable)',
  'hr.leaveCalendar.ly.mode.not_requested': '4 deterministic checks (0 AI cost)',
  'hr.leaveCalendar.ly.highlightsHeading': 'Key highlights',
  'hr.leaveCalendar.ly.nextActionsHeading': 'Suggested next actions',

  'hr.leaveCalendar.error.invalidRange':
    'Invalid calendar date range (maximum 93 days).',
  'hr.leaveCalendar.error.rateLimited':
    'Too many requests right now. Please try again shortly.',
  'hr.leaveCalendar.error.generic':
    'Could not load leave calendar data. Please try again.',
};

export const HR_LEAVE_CALENDAR_MESSAGES = {
  vi,
  en,
} as const;
