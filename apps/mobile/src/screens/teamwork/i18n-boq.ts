// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese and English copy for Mobile Project BOQ Budget Lines, Variance Tracking,
// Cost-Line Pickers, and Metered @Vy BOQ Advisor (issue #12053, Wave 38B Slice 2).
// Uses {gm} placeholder only (zero hardcoded Vy), coworker-only terminology, zero em/en dashes,
// and 100% key and placeholder parity across locales.

const vi = {
  'teamwork.boq.trigger': 'Dự toán BOQ',
  'teamwork.boq.triggerA11y': 'Mở bảng dự toán BOQ và chênh lệch cho dự án {name}',
  'teamwork.boq.title': 'Dự toán BOQ & Chênh lệch',
  'teamwork.boq.back': 'Quay lại dự án',
  'teamwork.boq.loading': 'Đang tải bảng dự toán BOQ...',
  'teamwork.boq.refresh': 'Làm mới',
  'teamwork.boq.offlineBanner':
    'Đang ngoại tuyến hoặc chỉ đọc. Bạn đang xem bản lưu dự toán lúc {time}; mọi thao tác tạo, sửa, lưu trữ và gọi {gm} đều tạm khóa.',
  'teamwork.boq.offlineNoCache':
    'Đang ngoại tuyến và chưa có bản lưu dự toán BOQ cho dự án này trên thiết bị.',
  'teamwork.boq.offlineWriteBlocked':
    'Cần kết nối mạng trực tiếp tới máy chủ để cập nhật dự toán BOQ hoặc gọi {gm}.',
  'teamwork.boq.unknownResultWarning':
    'Kết nối bị gián đoạn sau khi gửi yêu cầu. Hệ thống đang tải lại dữ liệu mới nhất để kiểm tra kết quả.',
  'teamwork.boq.cachedHint': 'Bản lưu ngoại tuyến lúc {time}.',
  'teamwork.boq.truncatedCacheBanner':
    'Đang hiển thị {shown} / {total} dòng dự toán trong bản lưu ngoại tuyến. Kết nối mạng để xem đầy đủ.',
  'teamwork.boq.errorGeneric': 'Chưa tải được dữ liệu dự toán BOQ. Hãy thử lại.',
  'teamwork.boq.actionFailed': 'Không hoàn tất được thao tác dự toán BOQ. Hãy thử lại.',
  'teamwork.boq.conflictFeedback':
    'Dữ liệu dự toán đã thay đổi trên máy chủ hoặc trùng mã dòng. Đang tải lại bản mới nhất.',

  // KPI & Unallocated summary
  'teamwork.boq.kpi.heading': 'Tổng hợp dự toán',
  'teamwork.boq.kpi.planned': 'Kế hoạch ban đầu: {amount}',
  'teamwork.boq.kpi.revised': 'Dự toán hiệu lực: {amount}',
  'teamwork.boq.kpi.actual': 'Thực chi: {amount}',
  'teamwork.boq.kpi.committed': 'Cam kết mở: {amount}',
  'teamwork.boq.kpi.exposure': 'Tổng áp lực chi: {amount}',
  'teamwork.boq.kpi.remaining': 'Còn lại: {amount}',
  'teamwork.boq.kpi.counts':
    '{active} dòng hoạt động · {warning} cảnh báo · {over} vượt ngân sách',
  'teamwork.boq.kpi.allocationDelta': 'Chênh lệch so với ngân sách dự án: {delta}',
  'teamwork.boq.unallocated.heading': 'Chi phí chưa gán dòng BOQ',
  'teamwork.boq.unallocated.summary':
    'Thực chi {actual} · Cam kết {committed} · Tổng {exposure}',
  'teamwork.boq.unallocated.counts':
    '{expenses} chi phí · {materials} vật tư · {workOrders} gói thầu · {advances} tạm ứng',

  // Filters
  'teamwork.boq.filter.all': 'Tất cả ({count})',
  'teamwork.boq.filter.active': 'Hoạt động ({count})',
  'teamwork.boq.filter.attention': 'Cảnh báo / Vượt ({count})',
  'teamwork.boq.filter.archived': 'Lưu trữ ({count})',

  // Categories
  'teamwork.boq.category.materials': 'Vật tư',
  'teamwork.boq.category.subcontractor': 'Thầu phụ',
  'teamwork.boq.category.labor': 'Nhân công',
  'teamwork.boq.category.equipment': 'Thiết bị',
  'teamwork.boq.category.travel': 'Đi lại',
  'teamwork.boq.category.software': 'Phần mềm',
  'teamwork.boq.category.overhead': 'Chi phí chung',
  'teamwork.boq.category.other': 'Khác',

  // Line statuses
  'teamwork.boq.status.active': 'Đang dùng',
  'teamwork.boq.status.locked': 'Đã khóa',
  'teamwork.boq.status.archived': 'Đã lưu trữ',

  // Variance display statuses
  'teamwork.boq.variance.no_budget': 'Chưa có ngân sách',
  'teamwork.boq.variance.under': 'Trong ngân sách',
  'teamwork.boq.variance.warning': 'Gần chạm trần',
  'teamwork.boq.variance.over_committed': 'Cam kết vượt trần',
  'teamwork.boq.variance.over_budget': 'Vượt ngân sách',

  // Line list & card
  'teamwork.boq.emptyTitle': 'Chưa có dòng dự toán BOQ',
  'teamwork.boq.emptyBody':
    'Tạo các dòng hạng mục chi phí để theo dõi thực chi, cam kết mở và cảnh báo vượt ngân sách.',
  'teamwork.boq.emptyFilter': 'Không có dòng BOQ nào khớp bộ lọc này.',
  'teamwork.boq.line.plannedRevised': 'Kế hoạch: {planned} · Hiệu lực: {revised}',
  'teamwork.boq.line.actualCommitted': 'Thực chi: {actual} · Cam kết: {committed}',
  'teamwork.boq.line.remaining': 'Còn lại: {remaining}',
  'teamwork.boq.line.utilization': 'Đã dùng {pct}% · Ngưỡng cảnh báo {threshold}%',
  'teamwork.boq.line.utilizationNoBudget': 'Chưa đặt hạn mức · Ngưỡng {threshold}%',
  'teamwork.boq.line.qtyRate': 'Khối lượng {qty} {unit} x Đơn giá {rate}',
  'teamwork.boq.line.linkedCounts':
    '{expenses} chi phí · {materials} vật tư · {workOrders} gói thầu · {advances} tạm ứng',
  'teamwork.boq.line.editAction': 'Sửa dòng',
  'teamwork.boq.line.lockAction': 'Khóa dòng',
  'teamwork.boq.line.unlockAction': 'Mở khóa',
  'teamwork.boq.line.archiveAction': 'Lưu trữ',
  'teamwork.boq.line.restoreAction': 'Khôi phục',
  'teamwork.boq.line.archiveConfirmTitle': 'Lưu trữ dòng BOQ?',
  'teamwork.boq.line.archiveConfirmBody':
    'Lưu trữ dòng [{code}] {name}? Các chi phí đã gán trước đó vẫn giữ nguyên nhưng dòng này không hiện khi chọn hạng mục mới.',
  'teamwork.boq.line.archiveConfirmAction': 'Lưu trữ dòng',
  'teamwork.boq.line.archivedFeedback': 'Đã lưu trữ dòng BOQ [{code}].',
  'teamwork.boq.line.restoredFeedback': 'Đã khôi phục dòng BOQ [{code}].',
  'teamwork.boq.line.lockedFeedback': 'Đã khóa dòng BOQ [{code}].',
  'teamwork.boq.line.unlockedFeedback': 'Đã mở khóa dòng BOQ [{code}].',

  // Create / Edit form
  'teamwork.boq.form.newTrigger': 'Thêm dòng BOQ',
  'teamwork.boq.form.closeTrigger': 'Đóng biểu mẫu',
  'teamwork.boq.form.createHeading': 'Thêm dòng dự toán BOQ mới',
  'teamwork.boq.form.editHeading': 'Cập nhật dòng BOQ [{code}]',
  'teamwork.boq.form.codeLabel': 'Mã dòng (bắt buộc)',
  'teamwork.boq.form.codePlaceholder': 'Ví dụ: MAT-01',
  'teamwork.boq.form.nameLabel': 'Tên hạng mục (bắt buộc)',
  'teamwork.boq.form.namePlaceholder': 'Ví dụ: Vật tư thép kết cấu',
  'teamwork.boq.form.categoryLabel': 'Nhóm chi phí',
  'teamwork.boq.form.unitLabel': 'Đơn vị tính (tùy chọn)',
  'teamwork.boq.form.unitPlaceholder': 'Ví dụ: m2, bộ, công',
  'teamwork.boq.form.plannedAmountLabel': 'Dự toán ban đầu ({currency})',
  'teamwork.boq.form.revisedAmountLabel': 'Dự toán hiệu lực ({currency})',
  'teamwork.boq.form.amountPlaceholder': '0',
  'teamwork.boq.form.thresholdLabel': 'Ngưỡng cảnh báo % (1 đến 200)',
  'teamwork.boq.form.noteLabel': 'Ghi chú (tùy chọn)',
  'teamwork.boq.form.notePlaceholder': 'Mô tả phạm vi hoặc căn cứ dự toán...',
  'teamwork.boq.form.createSubmit': 'Lưu dòng BOQ',
  'teamwork.boq.form.updateSubmit': 'Cập nhật dòng BOQ',
  'teamwork.boq.form.cancelEdit': 'Hủy sửa',
  'teamwork.boq.form.createdFeedback': 'Đã tạo dòng BOQ [{code}] {name}.',
  'teamwork.boq.form.updatedFeedback': 'Đã cập nhật dòng BOQ [{code}] {name}.',
  'teamwork.boq.validation.invalidCode': 'Mã dòng cần từ 1 đến 32 ký tự hợp lệ.',
  'teamwork.boq.validation.invalidName': 'Tên hạng mục cần từ 1 đến 200 ký tự hợp lệ.',
  'teamwork.boq.validation.invalidAmount': 'Số tiền không hợp lệ cho đơn vị tiền tệ dự án.',
  'teamwork.boq.validation.invalidThreshold': 'Ngưỡng cảnh báo phải là số nguyên từ 1 đến 200.',
  'teamwork.boq.validation.requiredFields': 'Vui lòng kiểm tra lại các trường bắt buộc.',

  // Click-only metered @Vy BOQ Advisor
  'teamwork.boq.vy.heading': 'Gợi ý dự toán & rà soát BOQ cùng {gm}',
  'teamwork.boq.vy.description':
    'Chỉ gọi {gm} khi bạn nhấn nút. Tính năng vẫn chạy đầy đủ bằng bộ kiểm tra quy tắc kể cả khi tắt AI.',
  'teamwork.boq.vy.starterAction': 'Gọi {gm} gợi ý khung BOQ',
  'teamwork.boq.vy.varianceAction': 'Gọi {gm} rà soát chênh lệch & gán dòng',
  'teamwork.boq.vy.running': 'Đang phân tích...',
  'teamwork.boq.vy.sourceAi': 'Nguồn: AI ({gm})',
  'teamwork.boq.vy.sourceDeterministic': 'Nguồn: Kiểm tra quy tắc (không tốn AI)',
  'teamwork.boq.vy.aiState.off': 'AI đang tắt. Hiển thị kết quả tính toán quy tắc.',
  'teamwork.boq.vy.aiState.paused': 'AI đang tạm dừng. Hiển thị kết quả tính toán quy tắc.',
  'teamwork.boq.vy.aiState.budget': 'Đã chạm hạn mức AI. Hiển thị kết quả tính toán quy tắc.',
  'teamwork.boq.vy.aiState.forbidden': 'Không có quyền gọi AI. Hiển thị kết quả tính toán quy tắc.',
  'teamwork.boq.vy.aiState.busy': 'Hệ thống AI đang bận. Hiển thị kết quả tính toán quy tắc.',
  'teamwork.boq.vy.aiState.refused': 'AI từ chối yêu cầu. Hiển thị kết quả tính toán quy tắc.',
  'teamwork.boq.vy.aiState.unavailable': 'AI tạm không khả dụng. Hiển thị kết quả tính toán quy tắc.',
  'teamwork.boq.vy.taintedNotice':
    'Gợi ý từ {gm} chỉ để tham khảo. Không có dòng BOQ hay chi phí nào thay đổi cho đến khi bạn trực tiếp xác nhận.',
  'teamwork.boq.vy.truncatedNotice':
    'Dự án có nhiều mục chưa gán dòng hơn giới hạn quét nhanh. Hãy áp dụng đợt này rồi chạy lại để quét tiếp.',
  'teamwork.boq.vy.highlightsHeading': 'Điểm cần lưu ý',
  'teamwork.boq.vy.flagsHeading': 'Cảnh báo chênh lệch',
  'teamwork.boq.vy.actionsHeading': 'Đề xuất hành động',
  'teamwork.boq.vy.starterRowsHeading': 'Khung BOQ gợi ý ({count} dòng)',
  'teamwork.boq.vy.starterTotal': 'Tổng dự toán dự kiến: {total}',
  'teamwork.boq.vy.starterApplyAction': 'Xác nhận tạo {count} dòng BOQ',
  'teamwork.boq.vy.starterConfirmTitle': 'Tạo các dòng BOQ từ gợi ý của {gm}?',
  'teamwork.boq.vy.starterConfirmBody':
    'Tạo {count} dòng dự toán mới với tổng {total}? Các mã dòng đã tồn tại sẽ được bỏ qua an toàn.',
  'teamwork.boq.vy.starterConfirmAction': 'Xác nhận tạo',
  'teamwork.boq.vy.starterAppliedFeedback':
    'Đã tạo {created} dòng BOQ mới (bỏ qua {skipped} mã đã tồn tại).',
  'teamwork.boq.vy.retagHeading': 'Gợi ý gán dòng cho chi phí chưa phân bổ ({count} mục)',
  'teamwork.boq.vy.retagTarget': 'Đề xuất gán vào: [{code}] {name}',
  'teamwork.boq.vy.retagApplyAction': 'Xác nhận gán {count} mục đã chọn',
  'teamwork.boq.vy.retagConfirmTitle': 'Gán dòng BOQ cho {count} mục?',
  'teamwork.boq.vy.retagConfirmBody':
    'Chỉ áp dụng cho các mục hiện chưa có dòng BOQ để tránh ghi đè dữ liệu đã phân bổ.',
  'teamwork.boq.vy.retagConfirmAction': 'Xác nhận gán dòng',
  'teamwork.boq.vy.retagAppliedFeedback':
    'Đã gán dòng BOQ cho {updated} mục (bỏ qua {skipped} mục đã được gán).',
  'teamwork.boq.vy.retagPartialFailureFeedback':
    'Đã gán dòng BOQ cho {updated} mục trước khi gặp lỗi ở đợt tiếp theo. Đang tải lại dữ liệu mới nhất.',
  'teamwork.boq.vy.retagEmptySelection': 'Chọn ít nhất 1 mục để gán dòng BOQ.',
  'teamwork.boq.vy.confidence.high': 'Độ tin cậy cao',
  'teamwork.boq.vy.confidence.medium': 'Độ tin cậy trung bình',
  'teamwork.boq.vy.confidence.low': 'Độ tin cậy thấp',
  'teamwork.boq.vy.kind.expense': 'Chi phí',
  'teamwork.boq.vy.kind.material_issue': 'Xuất vật tư',
  'teamwork.boq.vy.kind.work_order': 'Gói thầu',
  'teamwork.boq.vy.kind.cash_advance': 'Tạm ứng',
  'teamwork.boq.vy.flag.LINE_OVER_BUDGET': '{count} dòng đã vượt ngân sách',
  'teamwork.boq.vy.flag.LINE_NEAR_THRESHOLD': '{count} dòng gần chạm ngưỡng cảnh báo',
  'teamwork.boq.vy.flag.COMMITTED_EXPOSURE_SPIKE': 'Cam kết mở tăng cao ({count} dòng)',
  'teamwork.boq.vy.flag.UNALLOCATED_COST_POOL': '{count} mục chi phí chưa gán dòng BOQ',
  'teamwork.boq.vy.flag.BUDGET_ALLOCATION_MISMATCH': 'Tổng BOQ lệch so với ngân sách dự án',
  'teamwork.boq.vy.flag.NO_BUDGET_LINES': 'Dự án chưa có dòng dự toán BOQ nào',

  // Cost-line picker & badges inside Field Ops
  'teamwork.boq.picker.label': 'Hạng mục dự toán BOQ (tùy chọn)',
  'teamwork.boq.picker.none': 'Chưa gán dòng BOQ',
  'teamwork.boq.picker.empty': 'Chưa có dòng BOQ đang hoạt động cho dự án này.',
  'teamwork.boq.picker.linkedBadge': 'BOQ: [{code}] {name}',
  'teamwork.boq.picker.linkedUnknown': 'Đã gán dòng BOQ',
} as const;

const en: Record<keyof typeof vi, string> = {
  'teamwork.boq.trigger': 'BOQ Budget',
  'teamwork.boq.triggerA11y': 'Open BOQ budget lines and variance tracking for project {name}',
  'teamwork.boq.title': 'BOQ Budget & Variance',
  'teamwork.boq.back': 'Back to project',
  'teamwork.boq.loading': 'Loading BOQ budget lines...',
  'teamwork.boq.refresh': 'Refresh',
  'teamwork.boq.offlineBanner':
    'Offline or read-only mode. Viewing cached BOQ snapshot from {time}; creating, editing, archiving, and calling {gm} are locked.',
  'teamwork.boq.offlineNoCache':
    'Offline and no cached BOQ snapshot is saved for this project on this device.',
  'teamwork.boq.offlineWriteBlocked':
    'A live network connection is required to edit BOQ lines or invoke {gm}.',
  'teamwork.boq.unknownResultWarning':
    'Connection dropped after sending the request. Reloading the latest server state to verify the outcome.',
  'teamwork.boq.cachedHint': 'Offline snapshot saved at {time}.',
  'teamwork.boq.truncatedCacheBanner':
    'Showing {shown} of {total} BOQ lines in the offline snapshot. Reconnect to view the full list.',
  'teamwork.boq.errorGeneric': 'Could not load BOQ budget data. Try again.',
  'teamwork.boq.actionFailed': 'Could not complete BOQ action. Try again.',
  'teamwork.boq.conflictFeedback':
    'BOQ data changed on the server or the line code already exists. Reloading the latest data.',

  // KPI & Unallocated summary
  'teamwork.boq.kpi.heading': 'Budget overview',
  'teamwork.boq.kpi.planned': 'Original planned: {amount}',
  'teamwork.boq.kpi.revised': 'Revised budget: {amount}',
  'teamwork.boq.kpi.actual': 'Actual spend: {amount}',
  'teamwork.boq.kpi.committed': 'Open committed: {amount}',
  'teamwork.boq.kpi.exposure': 'Total exposure: {amount}',
  'teamwork.boq.kpi.remaining': 'Remaining: {amount}',
  'teamwork.boq.kpi.counts': '{active} active · {warning} warning · {over} over budget',
  'teamwork.boq.kpi.allocationDelta': 'Delta vs project budget: {delta}',
  'teamwork.boq.unallocated.heading': 'Unallocated project costs',
  'teamwork.boq.unallocated.summary':
    'Actual {actual} · Committed {committed} · Exposure {exposure}',
  'teamwork.boq.unallocated.counts':
    '{expenses} expenses · {materials} materials · {workOrders} work orders · {advances} advances',

  // Filters
  'teamwork.boq.filter.all': 'All ({count})',
  'teamwork.boq.filter.active': 'Active ({count})',
  'teamwork.boq.filter.attention': 'Warning / Over ({count})',
  'teamwork.boq.filter.archived': 'Archived ({count})',

  // Categories
  'teamwork.boq.category.materials': 'Materials',
  'teamwork.boq.category.subcontractor': 'Subcontractor',
  'teamwork.boq.category.labor': 'Labor',
  'teamwork.boq.category.equipment': 'Equipment',
  'teamwork.boq.category.travel': 'Travel',
  'teamwork.boq.category.software': 'Software',
  'teamwork.boq.category.overhead': 'Overhead',
  'teamwork.boq.category.other': 'Other',

  // Line statuses
  'teamwork.boq.status.active': 'Active',
  'teamwork.boq.status.locked': 'Locked',
  'teamwork.boq.status.archived': 'Archived',

  // Variance display statuses
  'teamwork.boq.variance.no_budget': 'No budget',
  'teamwork.boq.variance.under': 'On track',
  'teamwork.boq.variance.warning': 'Near limit',
  'teamwork.boq.variance.over_committed': 'Over-committed',
  'teamwork.boq.variance.over_budget': 'Over budget',

  // Line list & card
  'teamwork.boq.emptyTitle': 'No BOQ budget lines yet',
  'teamwork.boq.emptyBody':
    'Create cost budget lines to track actual spend, open commitments, and overrun alerts.',
  'teamwork.boq.emptyFilter': 'No BOQ lines match this filter.',
  'teamwork.boq.line.plannedRevised': 'Planned: {planned} · Revised: {revised}',
  'teamwork.boq.line.actualCommitted': 'Actual: {actual} · Committed: {committed}',
  'teamwork.boq.line.remaining': 'Remaining: {remaining}',
  'teamwork.boq.line.utilization': '{pct}% used · Alert threshold {threshold}%',
  'teamwork.boq.line.utilizationNoBudget': 'No limit set · Threshold {threshold}%',
  'teamwork.boq.line.qtyRate': 'Qty {qty} {unit} x Rate {rate}',
  'teamwork.boq.line.linkedCounts':
    '{expenses} expenses · {materials} materials · {workOrders} work orders · {advances} advances',
  'teamwork.boq.line.editAction': 'Edit line',
  'teamwork.boq.line.lockAction': 'Lock line',
  'teamwork.boq.line.unlockAction': 'Unlock',
  'teamwork.boq.line.archiveAction': 'Archive',
  'teamwork.boq.line.restoreAction': 'Restore',
  'teamwork.boq.line.archiveConfirmTitle': 'Archive BOQ line?',
  'teamwork.boq.line.archiveConfirmBody':
    'Archive line [{code}] {name}? Existing tagged costs remain intact, but this line will be hidden from new cost pickers.',
  'teamwork.boq.line.archiveConfirmAction': 'Archive line',
  'teamwork.boq.line.archivedFeedback': 'Archived BOQ line [{code}].',
  'teamwork.boq.line.restoredFeedback': 'Restored BOQ line [{code}].',
  'teamwork.boq.line.lockedFeedback': 'Locked BOQ line [{code}].',
  'teamwork.boq.line.unlockedFeedback': 'Unlocked BOQ line [{code}].',

  // Create / Edit form
  'teamwork.boq.form.newTrigger': 'Add BOQ line',
  'teamwork.boq.form.closeTrigger': 'Close form',
  'teamwork.boq.form.createHeading': 'Add new BOQ budget line',
  'teamwork.boq.form.editHeading': 'Edit BOQ line [{code}]',
  'teamwork.boq.form.codeLabel': 'Line code (required)',
  'teamwork.boq.form.codePlaceholder': 'Example: MAT-01',
  'teamwork.boq.form.nameLabel': 'Line name (required)',
  'teamwork.boq.form.namePlaceholder': 'Example: Structural steel materials',
  'teamwork.boq.form.categoryLabel': 'Cost category',
  'teamwork.boq.form.unitLabel': 'Unit (optional)',
  'teamwork.boq.form.unitPlaceholder': 'Example: m2, set, day',
  'teamwork.boq.form.plannedAmountLabel': 'Planned amount ({currency})',
  'teamwork.boq.form.revisedAmountLabel': 'Revised amount ({currency})',
  'teamwork.boq.form.amountPlaceholder': '0',
  'teamwork.boq.form.thresholdLabel': 'Alert threshold % (1 to 200)',
  'teamwork.boq.form.noteLabel': 'Note (optional)',
  'teamwork.boq.form.notePlaceholder': 'Describe scope or estimate basis...',
  'teamwork.boq.form.createSubmit': 'Save BOQ line',
  'teamwork.boq.form.updateSubmit': 'Update BOQ line',
  'teamwork.boq.form.cancelEdit': 'Cancel edit',
  'teamwork.boq.form.createdFeedback': 'Created BOQ line [{code}] {name}.',
  'teamwork.boq.form.updatedFeedback': 'Updated BOQ line [{code}] {name}.',
  'teamwork.boq.validation.invalidCode': 'Line code must be 1 to 32 valid characters.',
  'teamwork.boq.validation.invalidName': 'Line name must be 1 to 200 valid characters.',
  'teamwork.boq.validation.invalidAmount': 'Invalid amount for the project currency.',
  'teamwork.boq.validation.invalidThreshold': 'Alert threshold must be a whole number from 1 to 200.',
  'teamwork.boq.validation.requiredFields': 'Please check all required fields.',

  // Click-only metered @Vy BOQ Advisor
  'teamwork.boq.vy.heading': 'BOQ Starter & Variance Advisor with {gm}',
  'teamwork.boq.vy.description':
    'Only invokes {gm} when you tap a button. Works fully with deterministic rules even when AI is off.',
  'teamwork.boq.vy.starterAction': 'Ask {gm} for BOQ starter',
  'teamwork.boq.vy.varianceAction': 'Ask {gm} to review variance & re-tag',
  'teamwork.boq.vy.running': 'Analyzing...',
  'teamwork.boq.vy.sourceAi': 'Source: AI ({gm})',
  'teamwork.boq.vy.sourceDeterministic': 'Source: Deterministic checks (no AI spend)',
  'teamwork.boq.vy.aiState.off': 'AI is off. Showing deterministic rule analysis.',
  'teamwork.boq.vy.aiState.paused': 'AI is paused. Showing deterministic rule analysis.',
  'teamwork.boq.vy.aiState.budget': 'AI budget reached. Showing deterministic rule analysis.',
  'teamwork.boq.vy.aiState.forbidden': 'AI not permitted. Showing deterministic rule analysis.',
  'teamwork.boq.vy.aiState.busy': 'AI is busy. Showing deterministic rule analysis.',
  'teamwork.boq.vy.aiState.refused': 'AI refused the request. Showing deterministic rule analysis.',
  'teamwork.boq.vy.aiState.unavailable': 'AI is unavailable. Showing deterministic rule analysis.',
  'teamwork.boq.vy.taintedNotice':
    'Proposals from {gm} are advisory only. No BOQ lines or cost tags change until you explicitly confirm.',
  'teamwork.boq.vy.truncatedNotice':
    'This project has more untagged items than the single-pass scan limit. Apply this batch and run again for the rest.',
  'teamwork.boq.vy.highlightsHeading': 'Key highlights',
  'teamwork.boq.vy.flagsHeading': 'Variance flags',
  'teamwork.boq.vy.actionsHeading': 'Recommended actions',
  'teamwork.boq.vy.starterRowsHeading': 'Suggested starter BOQ ({count} lines)',
  'teamwork.boq.vy.starterTotal': 'Estimated starter total: {total}',
  'teamwork.boq.vy.starterApplyAction': 'Confirm & create {count} BOQ lines',
  'teamwork.boq.vy.starterConfirmTitle': 'Create BOQ lines from {gm} proposal?',
  'teamwork.boq.vy.starterConfirmBody':
    'Create {count} starter budget lines totaling {total}? Existing line codes will be skipped safely.',
  'teamwork.boq.vy.starterConfirmAction': 'Confirm create',
  'teamwork.boq.vy.starterAppliedFeedback':
    'Created {created} BOQ lines (skipped {skipped} existing codes).',
  'teamwork.boq.vy.retagHeading': 'Suggested re-tags for unallocated costs ({count} items)',
  'teamwork.boq.vy.retagTarget': 'Suggested line: [{code}] {name}',
  'teamwork.boq.vy.retagApplyAction': 'Confirm & tag {count} selected items',
  'teamwork.boq.vy.retagConfirmTitle': 'Assign BOQ line to {count} items?',
  'teamwork.boq.vy.retagConfirmBody':
    'Applies only to items still unallocated so existing cost line assignments are never overwritten.',
  'teamwork.boq.vy.retagConfirmAction': 'Confirm assignment',
  'teamwork.boq.vy.retagAppliedFeedback':
    'Assigned BOQ lines to {updated} items (skipped {skipped} already tagged).',
  'teamwork.boq.vy.retagPartialFailureFeedback':
    'Assigned BOQ lines to {updated} items before a later batch failed. Reloading the latest data.',
  'teamwork.boq.vy.retagEmptySelection': 'Select at least 1 item to assign a BOQ line.',
  'teamwork.boq.vy.confidence.high': 'High confidence',
  'teamwork.boq.vy.confidence.medium': 'Medium confidence',
  'teamwork.boq.vy.confidence.low': 'Low confidence',
  'teamwork.boq.vy.kind.expense': 'Expense',
  'teamwork.boq.vy.kind.material_issue': 'Material issue',
  'teamwork.boq.vy.kind.work_order': 'Work order',
  'teamwork.boq.vy.kind.cash_advance': 'Cash advance',
  'teamwork.boq.vy.flag.LINE_OVER_BUDGET': '{count} lines are over budget',
  'teamwork.boq.vy.flag.LINE_NEAR_THRESHOLD': '{count} lines are near alert threshold',
  'teamwork.boq.vy.flag.COMMITTED_EXPOSURE_SPIKE': 'High open commitments ({count} lines)',
  'teamwork.boq.vy.flag.UNALLOCATED_COST_POOL': '{count} untagged cost items',
  'teamwork.boq.vy.flag.BUDGET_ALLOCATION_MISMATCH': 'BOQ total differs from project budget',
  'teamwork.boq.vy.flag.NO_BUDGET_LINES': 'Project has no BOQ budget lines yet',

  // Cost-line picker & badges inside Field Ops
  'teamwork.boq.picker.label': 'BOQ cost line (optional)',
  'teamwork.boq.picker.none': 'Unallocated (no BOQ line)',
  'teamwork.boq.picker.empty': 'No active BOQ lines configured for this project yet.',
  'teamwork.boq.picker.linkedBadge': 'BOQ: [{code}] {name}',
  'teamwork.boq.picker.linkedUnknown': 'Linked BOQ line',
};

export const TEAMWORK_BOQ_MESSAGES = { vi, en } as const;
