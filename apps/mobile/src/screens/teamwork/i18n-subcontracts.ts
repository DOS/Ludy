// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese and English copy for Mobile Subcontractor Work Packages, Progress Acceptance
// Certificates, and Click-Only Metered @{gm} Payment Certificate Audit Advisor (Wave 41A S1, #12505).
// Uses {gm} placeholder only (zero hardcoded coworker name), zero "Hỏi <coworker>" wording,
// zero em/en dashes, and 100% key + placeholder parity across locales.

const vi = {
  'teamwork.subcontracts.trigger': 'Thầu phụ',
  'teamwork.subcontracts.triggerA11y': 'Mở quản lý gói thầu phụ và biên bản nghiệm thu cho dự án {name}',
  'teamwork.subcontracts.title': 'Thầu phụ & Nghiệm thu',
  'teamwork.subcontracts.back': 'Quay lại dự án',
  'teamwork.subcontracts.loading': 'Đang tải danh sách gói thầu phụ...',
  'teamwork.subcontracts.loadingDetail': 'Đang tải chi tiết gói thầu và biên bản...',
  'teamwork.subcontracts.refresh': 'Làm mới',
  'teamwork.subcontracts.loadMore': 'Tải thêm gói thầu',
  'teamwork.subcontracts.loadingMore': 'Đang tải thêm...',
  'teamwork.subcontracts.restrictedBanner':
    'Chỉ quản lý dự án mới được xem giá trị hợp đồng thầu phụ và phê duyệt biên bản nghiệm thu.',
  'teamwork.subcontracts.archivedBanner':
    'Dự án đã lưu trữ (chỉ đọc). Bạn vẫn xem được gói thầu và lịch sử nghiệm thu nhưng không thể tạo, sửa hoặc phê duyệt.',
  'teamwork.subcontracts.offlineBanner':
    'Đang ngoại tuyến hoặc ở chế độ chỉ đọc. Cần kết nối mạng trực tiếp tới máy chủ để xem số liệu mới nhất, duyệt biên bản hoặc gọi {gm}.',
  'teamwork.subcontracts.offlineWriteBlocked':
    'Cần kết nối mạng trực tiếp tới máy chủ để thực hiện thao tác thầu phụ hoặc gọi {gm}.',
  'teamwork.subcontracts.unsupportedCurrencyBanner':
    'Dự án đang dùng đơn vị tiền tệ {currency}. Gói thầu phụ hiện chỉ hỗ trợ VND hoặc USD.',

  // KPI Summary
  'teamwork.subcontracts.kpi.heading': 'Tổng hợp thầu phụ',
  'teamwork.subcontracts.kpi.totalContracted': 'Tổng giá trị hợp đồng',
  'teamwork.subcontracts.kpi.totalCertified': 'Đã nghiệm thu (gộp)',
  'teamwork.subcontracts.kpi.totalNetPayable': 'Thực trả ròng',
  'teamwork.subcontracts.kpi.totalRetention': 'Giữ lại bảo hành',
  'teamwork.subcontracts.kpi.totalRemaining': 'Còn lại theo HĐ',
  'teamwork.subcontracts.kpi.pendingCerts': 'Biên bản chờ duyệt: {count}',
  'teamwork.subcontracts.kpi.packageCounts': '{total} gói ({active} đang chạy · {completed} hoàn tất)',
  'teamwork.subcontracts.kpi.overContractBadge': 'Vượt giá trị hợp đồng',
  'teamwork.subcontracts.kpi.boqVarianceHealthy': 'BOQ [{code}]: còn dư {amount}',
  'teamwork.subcontracts.kpi.boqVarianceOver': 'BOQ [{code}]: vượt {amount}',
  'teamwork.subcontracts.kpi.boqArchivedWarning': 'Hạng mục BOQ [{code}] đã lưu trữ',
  'teamwork.subcontracts.kpi.boqUnlinked': 'Chưa gắn hạng mục BOQ',

  // Filters & statuses
  'teamwork.subcontracts.filter.all': 'Tất cả',
  'teamwork.subcontracts.status.draft': 'Nháp',
  'teamwork.subcontracts.status.active': 'Đang thực hiện',
  'teamwork.subcontracts.status.completed': 'Hoàn tất',
  'teamwork.subcontracts.status.terminated': 'Đã chấm dứt',
  'teamwork.subcontracts.certStatus.draft': 'Nháp',
  'teamwork.subcontracts.certStatus.submitted': 'Chờ duyệt',
  'teamwork.subcontracts.certStatus.approved': 'Đã duyệt',
  'teamwork.subcontracts.certStatus.rejected': 'Đã từ chối',

  // List & Empty
  'teamwork.subcontracts.listHeading': 'Gói thầu phụ ({count})',
  'teamwork.subcontracts.emptyTitle': 'Chưa có gói thầu phụ nào',
  'teamwork.subcontracts.emptyBody':
    'Tạo gói thầu phụ để theo dõi giá trị hợp đồng, tỷ lệ giữ lại bảo hành và phê duyệt biên bản nghiệm thu ngay tại công trường.',
  'teamwork.subcontracts.emptyFilter': 'Không có gói thầu nào khớp bộ lọc trạng thái này.',
  'teamwork.subcontracts.card.vendor': 'Nhà thầu: {name}',
  'teamwork.subcontracts.card.contract': 'Hợp đồng: {amount}',
  'teamwork.subcontracts.card.certifiedProgress': 'Đã nghiệm thu {pct}% ({certified})',
  'teamwork.subcontracts.card.pendingPill': '{count} chờ duyệt',
  'teamwork.subcontracts.card.boqLine': 'BOQ: [{code}] {name}',
  'teamwork.subcontracts.card.selectA11y': 'Chọn gói thầu {code} {title}',

  // Package Detail & Actions
  'teamwork.subcontracts.detail.heading': 'Chi tiết gói thầu',
  'teamwork.subcontracts.detail.backToList': 'Danh sách gói thầu',
  'teamwork.subcontracts.detail.vendorContact': 'Liên hệ: {contact}',
  'teamwork.subcontracts.detail.retentionRate': 'Giữ lại bảo hành: {pct}%',
  'teamwork.subcontracts.detail.schedule': 'Thời gian: {from} đến {to}',
  'teamwork.subcontracts.detail.scopeLabel': 'Phạm vi công việc',
  'teamwork.subcontracts.detail.contractAmount': 'Giá trị HĐ: {amount}',
  'teamwork.subcontracts.detail.certifiedGross': 'Lũy kế nghiệm thu: {amount} ({pct}%)',
  'teamwork.subcontracts.detail.retentionHeld': 'Giữ lại bảo hành: {amount}',
  'teamwork.subcontracts.detail.netPayable': 'Lũy kế thực trả: {amount}',
  'teamwork.subcontracts.detail.remaining': 'Còn lại: {amount}',
  'teamwork.subcontracts.detail.boqLinked': 'Hạng mục BOQ: [{code}] {name} (Hạn mức {revised})',
  'teamwork.subcontracts.detail.boqStatusArchived': 'BOQ đã lưu trữ',
  'teamwork.subcontracts.detail.boqStatusActive': 'BOQ đang hoạt động',
  'teamwork.subcontracts.detail.boqStatusLocked': 'BOQ đã khóa',
  'teamwork.subcontracts.action.newPackage': 'Thêm gói thầu',
  'teamwork.subcontracts.action.editPackage': 'Sửa gói thầu',
  'teamwork.subcontracts.action.deletePackage': 'Xóa gói thầu',
  'teamwork.subcontracts.action.newCert': 'Tạo biên bản nghiệm thu',
  'teamwork.subcontracts.action.editCert': 'Sửa biên bản',
  'teamwork.subcontracts.action.decideCert': 'Duyệt / Từ chối',
  'teamwork.subcontracts.action.deleteCert': 'Xóa biên bản',
  'teamwork.subcontracts.action.reloadLatest': 'Tải bản mới nhất',
  'teamwork.subcontracts.action.cancel': 'Hủy',
  'teamwork.subcontracts.action.save': 'Lưu thay đổi',
  'teamwork.subcontracts.action.create': 'Tạo mới',

  // Certificates List
  'teamwork.subcontracts.certs.heading': 'Biên bản nghiệm thu ({count})',
  'teamwork.subcontracts.certs.empty':
    'Chưa có biên bản nghiệm thu nào cho gói thầu này.',
  'teamwork.subcontracts.certs.number': 'Đợt #{num}',
  'teamwork.subcontracts.certs.period': 'Kỳ: {from} đến {to}',
  'teamwork.subcontracts.certs.claimed': 'Đề nghị: {amount}',
  'teamwork.subcontracts.certs.certified': 'Nghiệm thu: {amount}',
  'teamwork.subcontracts.certs.retention': 'Giữ lại: {amount}',
  'teamwork.subcontracts.certs.netPayable': 'Thực trả ròng: {amount}',
  'teamwork.subcontracts.certs.siteLogBadge': 'Nhật ký CT: {date} ({photos} ảnh)',
  'teamwork.subcontracts.certs.siteLogNoLink': 'Chưa gắn nhật ký công trường',
  'teamwork.subcontracts.certs.siteLogInspect': 'Xem tóm tắt nhật ký',
  'teamwork.subcontracts.certs.siteLogHide': 'Ẩn tóm tắt nhật ký',
  'teamwork.subcontracts.certs.siteLogDetailTitle': 'Nhật ký: {title}',
  'teamwork.subcontracts.certs.siteLogDetailMeta': 'Ngày {date} · {photos} ảnh hiện trường',
  'teamwork.subcontracts.certs.expenseLinked': 'Đã ghi nhận chi phí dự án',
  'teamwork.subcontracts.certs.approvedBy': 'Đã duyệt bởi {name} lúc {time}',
  'teamwork.subcontracts.certs.workSummary': 'Khối lượng: {text}',
  'teamwork.subcontracts.certs.inspectionNotes': 'Ghi chú nghiệm thu: {text}',

  // Delete confirmations
  'teamwork.subcontracts.deletePackage.title': 'Xóa gói thầu phụ?',
  'teamwork.subcontracts.deletePackage.body':
    'Xóa gói thầu [{code}] {title}? Chỉ xóa được khi chưa có biên bản nào được phê duyệt.',
  'teamwork.subcontracts.deletePackage.confirm': 'Xác nhận xóa',
  'teamwork.subcontracts.deleteCert.title': 'Xóa biên bản nghiệm thu?',
  'teamwork.subcontracts.deleteCert.body':
    'Xóa biên bản đợt #{num}? Biên bản đã phê duyệt không thể xóa.',
  'teamwork.subcontracts.deleteCert.confirm': 'Xác nhận xóa',

  // Package Form
  'teamwork.subcontracts.pkgForm.createTitle': 'Thêm gói thầu phụ mới',
  'teamwork.subcontracts.pkgForm.editTitle': 'Sửa gói thầu [{code}]',
  'teamwork.subcontracts.pkgForm.codeLabel': 'Mã gói thầu (tùy chọn, tự sinh nếu để trống)',
  'teamwork.subcontracts.pkgForm.codePlaceholder': 'Ví dụ: SC-01',
  'teamwork.subcontracts.pkgForm.statusLabel': 'Trạng thái gói thầu',
  'teamwork.subcontracts.pkgForm.vendorNameLabel': 'Tên nhà thầu phụ (bắt buộc)',
  'teamwork.subcontracts.pkgForm.vendorNamePlaceholder': 'Ví dụ: Công ty Cơ điện Minh An',
  'teamwork.subcontracts.pkgForm.vendorContactLabel': 'Người liên hệ / SĐT (tùy chọn)',
  'teamwork.subcontracts.pkgForm.vendorContactPlaceholder': 'Ví dụ: Anh Nam - 0909...',
  'teamwork.subcontracts.pkgForm.titleLabel': 'Tên gói công việc (bắt buộc)',
  'teamwork.subcontracts.pkgForm.titlePlaceholder': 'Ví dụ: Thi công hệ thống điện nước tầng 1-3',
  'teamwork.subcontracts.pkgForm.budgetLineLabel': 'Hạng mục dự toán BOQ (tùy chọn)',
  'teamwork.subcontracts.pkgForm.noBudgetLine': 'Không gắn dòng BOQ',
  'teamwork.subcontracts.pkgForm.contractAmountLabel': 'Giá trị hợp đồng ({currency})',
  'teamwork.subcontracts.pkgForm.contractAmountPlaceholder': 'Ví dụ: 250000000',
  'teamwork.subcontracts.pkgForm.retentionLabel': 'Tỷ lệ giữ lại bảo hành % (0 đến 50)',
  'teamwork.subcontracts.pkgForm.startDateLabel': 'Ngày bắt đầu (YYYY-MM-DD, tùy chọn)',
  'teamwork.subcontracts.pkgForm.dueDateLabel': 'Ngày hoàn thành dự kiến (YYYY-MM-DD, tùy chọn)',
  'teamwork.subcontracts.pkgForm.scopeLabel': 'Mô tả phạm vi công việc (tùy chọn)',
  'teamwork.subcontracts.pkgForm.scopePlaceholder': 'Hạng mục nghiệm thu, tiêu chuẩn kỹ thuật...',

  // Certificate Form
  'teamwork.subcontracts.certForm.createTitle': 'Tạo biên bản nghiệm thu mới',
  'teamwork.subcontracts.certForm.editTitle': 'Sửa biên bản đợt #{num}',
  'teamwork.subcontracts.certForm.statusLabel': 'Trạng thái biên bản',
  'teamwork.subcontracts.certForm.periodFromLabel': 'Từ ngày (YYYY-MM-DD)',
  'teamwork.subcontracts.certForm.periodToLabel': 'Đến ngày (YYYY-MM-DD)',
  'teamwork.subcontracts.certForm.siteLogLabel': 'Nhật ký công trường làm căn cứ (tùy chọn)',
  'teamwork.subcontracts.certForm.noSiteLog': 'Không gắn nhật ký công trường',
  'teamwork.subcontracts.certForm.siteLogOption': '{date} · {title} ({photos} ảnh)',
  'teamwork.subcontracts.certForm.claimedLabel': 'Giá trị nhà thầu đề nghị ({currency})',
  'teamwork.subcontracts.certForm.certifiedLabel': 'Giá trị nghiệm thu ({currency}, để trống = bằng đề nghị)',
  'teamwork.subcontracts.certForm.retentionLabel':
    'Giữ lại bảo hành ({currency}, để trống = tự tính {pct}%, nhập 0 để miễn giữ lại)',
  'teamwork.subcontracts.certForm.previewTitle': 'Tính toán thanh toán (chính xác theo từng đồng)',
  'teamwork.subcontracts.certForm.previewAutoRetention': 'Giữ lại tự động ({pct}%)',
  'teamwork.subcontracts.certForm.previewManualRetention': 'Giữ lại nhập tay',
  'teamwork.subcontracts.certForm.previewOverContract':
    'Cảnh báo: lũy kế nghiệm thu sẽ vượt giá trị hợp đồng thêm {over}.',
  'teamwork.subcontracts.certForm.workSummaryLabel': 'Khối lượng đã thực hiện (tùy chọn)',
  'teamwork.subcontracts.certForm.workSummaryPlaceholder': 'Liệt kê hạng mục đã hoàn thành trong đợt...',
  'teamwork.subcontracts.certForm.inspectionNotesLabel': 'Ghi chú kiểm tra hiện trường (tùy chọn)',
  'teamwork.subcontracts.certForm.inspectionNotesPlaceholder': 'Kết quả kiểm tra, tồn đọng cần khắc phục...',

  // Decide Certificate Modal
  'teamwork.subcontracts.decide.title': 'Quyết định biên bản đợt #{num}',
  'teamwork.subcontracts.decide.humanApprovalNotice':
    'Xác nhận phê duyệt tài chính: chỉ quản lý dự án mới được phê duyệt hoặc từ chối biên bản nghiệm thu. Sau khi duyệt, số liệu nghiệm thu sẽ được khóa cố định.',
  'teamwork.subcontracts.decide.approveTab': 'Phê duyệt',
  'teamwork.subcontracts.decide.rejectTab': 'Từ chối',
  'teamwork.subcontracts.decide.certifiedLabel': 'Giá trị nghiệm thu duyệt ({currency})',
  'teamwork.subcontracts.decide.retentionLabel':
    'Giữ lại bảo hành ({currency}, để trống = tự tính {pct}%, nhập 0 = miễn giữ lại)',
  'teamwork.subcontracts.decide.breakdownTitle': 'Đối chiếu thanh toán & hạn mức hợp đồng',
  'teamwork.subcontracts.decide.previousCumulative': 'Lũy kế đã duyệt trước đó: {amount}',
  'teamwork.subcontracts.decide.projectedCumulative': 'Lũy kế sau đợt này: {amount} ({pct}%)',
  'teamwork.subcontracts.decide.contractCap': 'Trần hợp đồng: {amount}',
  'teamwork.subcontracts.decide.remainingAfter': 'Còn lại sau duyệt: {amount}',
  'teamwork.subcontracts.decide.overContractTitle': 'Cảnh báo vượt giá trị hợp đồng',
  'teamwork.subcontracts.decide.overContractBody':
    'Duyệt đợt này sẽ đưa lũy kế lên {projected}, vượt hợp đồng ({contract}) thêm {over}.',
  'teamwork.subcontracts.decide.allowOverContractLabel':
    'Tôi xác nhận cho phép nghiệm thu vượt giá trị hợp đồng',
  'teamwork.subcontracts.decide.recordExpenseLabel':
    'Tự động ghi nhận chi phí dự án (khoản thực trả ròng)',
  'teamwork.subcontracts.decide.recordExpenseZeroHint':
    'Thực trả ròng bằng 0 nên không tạo chi phí dự án.',
  'teamwork.subcontracts.decide.recordExpenseBoqArchivedHint':
    'Hạng mục BOQ [{code}] đã lưu trữ nên đã tắt tự động ghi chi phí. Bạn vẫn có thể duyệt biên bản mà không tạo chi phí, hoặc khôi phục dòng BOQ trước.',
  'teamwork.subcontracts.decide.incurredOnLabel': 'Ngày phát sinh chi phí (YYYY-MM-DD)',
  'teamwork.subcontracts.decide.billableLabel': 'Chi phí có thể xuất hóa đơn lại cho khách hàng',
  'teamwork.subcontracts.decide.rejectHint':
    'Biên bản bị từ chối sẽ không cộng vào lũy kế nghiệm thu và không tạo chi phí dự án.',
  'teamwork.subcontracts.decide.notesLabel': 'Ghi chú phê duyệt / Lý do từ chối (tùy chọn)',
  'teamwork.subcontracts.decide.notesPlaceholder': 'Nhập căn cứ phê duyệt hoặc lý do từ chối...',
  'teamwork.subcontracts.decide.confirmApproveBtn': 'Xác nhận phê duyệt',
  'teamwork.subcontracts.decide.confirmRejectBtn': 'Xác nhận từ chối',
  'teamwork.subcontracts.decide.confirmAlertTitle': 'Xác nhận phê duyệt biên bản #{num}?',
  'teamwork.subcontracts.decide.confirmAlertApproveBody':
    'Phê duyệt giá trị nghiệm thu {certified}, giữ lại {retention}, thực trả ròng {net}. Hành động này không thể hoàn tác.',
  'teamwork.subcontracts.decide.confirmAlertRejectBody':
    'Từ chối biên bản nghiệm thu đợt #{num}? Hành động này sẽ đóng biên bản.',
  'teamwork.subcontracts.decide.confirmAlertProceed': 'Đồng ý thực hiện',

  // Feedbacks & Errors
  'teamwork.subcontracts.feedback.packageCreated': 'Đã tạo gói thầu [{code}].',
  'teamwork.subcontracts.feedback.packageUpdated': 'Đã cập nhật gói thầu [{code}].',
  'teamwork.subcontracts.feedback.packageDeleted': 'Đã xóa gói thầu phụ.',
  'teamwork.subcontracts.feedback.certCreated': 'Đã tạo biên bản nghiệm thu đợt #{num}.',
  'teamwork.subcontracts.feedback.certUpdated': 'Đã cập nhật biên bản đợt #{num}.',
  'teamwork.subcontracts.feedback.certDeleted': 'Đã xóa biên bản nghiệm thu.',
  'teamwork.subcontracts.feedback.certApproved': 'Đã phê duyệt biên bản đợt #{num}.',
  'teamwork.subcontracts.feedback.certApprovedWithExpense':
    'Đã phê duyệt biên bản đợt #{num} và ghi nhận chi phí dự án.',
  'teamwork.subcontracts.feedback.certRejected': 'Đã từ chối biên bản đợt #{num}.',
  'teamwork.subcontracts.error.generic': 'Chưa tải hoặc cập nhật được dữ liệu thầu phụ. Hãy thử lại.',
  'teamwork.subcontracts.error.loadMoreFailed': 'Không tải thêm được danh sách gói thầu. Hãy thử lại.',
  'teamwork.subcontracts.error.stalePackage':
    'Gói thầu vừa được cập nhật ở nơi khác. Hãy bấm "Tải bản mới nhất" rồi kiểm tra lại trước khi lưu.',
  'teamwork.subcontracts.error.staleCert':
    'Biên bản nghiệm thu hoặc gói thầu vừa thay đổi ở nơi khác. Hãy bấm "Tải bản mới nhất" để đồng bộ trước khi quyết định.',
  'teamwork.subcontracts.error.overContractRequired':
    'Cần tích xác nhận vượt hạn mức hợp đồng trước khi phê duyệt.',
  'teamwork.subcontracts.error.boqArchived':
    'Hạng mục BOQ gắn với gói thầu đã lưu trữ nên không thể tạo chi phí tự động. Hãy bỏ chọn ghi chi phí hoặc khôi phục dòng BOQ.',
  'teamwork.subcontracts.error.codeExists': 'Mã gói thầu này đã tồn tại trong dự án.',
  'teamwork.subcontracts.error.amountBelowCertified':
    'Giá trị hợp đồng mới không được nhỏ hơn tổng giá trị đã nghiệm thu.',
  'teamwork.subcontracts.error.hasApprovedCerts':
    'Không thể xóa gói thầu đã có biên bản nghiệm thu được phê duyệt.',
  'teamwork.subcontracts.error.vendorRequired': 'Vui lòng nhập tên nhà thầu phụ.',
  'teamwork.subcontracts.error.titleRequired': 'Vui lòng nhập tên gói công việc.',
  'teamwork.subcontracts.error.codeInvalid':
    'Mã gói thầu dài tối đa 32 ký tự, chỉ gồm chữ, số và ký tự . _ -.',
  'teamwork.subcontracts.error.contractAmountInvalid': 'Giá trị hợp đồng phải lớn hơn 0 và đúng định dạng tiền tệ.',
  'teamwork.subcontracts.error.retentionInvalid': 'Tỷ lệ giữ lại phải từ 0 đến 50%.',
  'teamwork.subcontracts.error.dateInvalid': 'Ngày phải theo định dạng YYYY-MM-DD hợp lệ.',
  'teamwork.subcontracts.error.dateOrderInvalid': 'Ngày kết thúc không được sớm hơn ngày bắt đầu.',
  'teamwork.subcontracts.error.claimedInvalid': 'Giá trị đề nghị phải lớn hơn 0.',
  'teamwork.subcontracts.error.certifiedInvalid': 'Giá trị nghiệm thu không hợp lệ.',
  'teamwork.subcontracts.error.certifiedPositiveRequired': 'Giá trị nghiệm thu khi phê duyệt phải lớn hơn 0.',
  'teamwork.subcontracts.error.certifiedExceedsClaimed':
    'Giá trị nghiệm thu không được lớn hơn giá trị nhà thầu đề nghị.',
  'teamwork.subcontracts.error.retentionHeldInvalid': 'Số tiền giữ lại bảo hành không hợp lệ.',
  'teamwork.subcontracts.error.retentionExceedsCertified':
    'Số tiền giữ lại bảo hành không được vượt quá giá trị nghiệm thu.',

  // Click-Only @Vy Payment Certificate Audit Advisor
  'teamwork.subcontracts.vy.heading': 'Kiểm tra rủi ro nghiệm thu cùng {gm}',
  'teamwork.subcontracts.vy.subtitle':
    'Chỉ chạy khi bạn bấm nút. Đối chiếu nhật ký công trường, hạn mức hợp đồng, giữ lại bảo hành và dòng BOQ.',
  'teamwork.subcontracts.vy.scopeAll': 'Tất cả gói thầu',
  'teamwork.subcontracts.vy.scopeSelected': 'Gói [{code}]',
  'teamwork.subcontracts.vy.runBtn': 'Kiểm tra biên bản với {gm}',
  'teamwork.subcontracts.vy.refreshBtn': 'Chạy kiểm tra lại với {gm}',
  'teamwork.subcontracts.vy.running': 'Đang rà soát biên bản...',
  'teamwork.subcontracts.vy.idleHint':
    'Chưa chạy kiểm tra. Bấm nút phía trên để {gm} đối chiếu các biên bản chờ duyệt (không tự chạy khi mở màn hình).',
  'teamwork.subcontracts.vy.badgeAi': 'AI ({gm})',
  'teamwork.subcontracts.vy.badgeDeterministic': 'Kiểm tra quy tắc (Deterministic)',
  'teamwork.subcontracts.vy.humanApprovalNotice':
    'Đề xuất từ {gm} chỉ mang tính tham khảo (cần người duyệt). Áp dụng đề xuất chỉ tạo đầu việc xác minh, tuyệt đối không tự duyệt tiền hay tạo chi phí.',
  'teamwork.subcontracts.vy.aiState.off': 'AI đang tắt. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.subcontracts.vy.aiState.paused': 'AI đang tạm dừng. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.subcontracts.vy.aiState.budget': 'Đã hết ngân sách AI. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.subcontracts.vy.aiState.forbidden': 'Không có quyền dùng AI. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.subcontracts.vy.aiState.busy': 'Hệ thống AI đang bận. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.subcontracts.vy.aiState.refused': 'AI từ chối yêu cầu. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.subcontracts.vy.aiState.unavailable': 'AI tạm không khả dụng. Hiển thị kết quả kiểm tra bằng quy tắc.',
  'teamwork.subcontracts.vy.statsLine':
    'Quét {packages} gói · {pending} biên bản chờ duyệt · {critical} nghiêm trọng · {warn} cảnh báo',
  'teamwork.subcontracts.vy.statsMoneyLine': 'Thực trả chờ duyệt: {pendingNet} · Còn lại HĐ: {remaining}',
  'teamwork.subcontracts.vy.highlightsHeading': 'Tóm tắt điểm chính',
  'teamwork.subcontracts.vy.findingsHeading': 'Phát hiện rủi ro ({count})',
  'teamwork.subcontracts.vy.findingsEmpty': 'Không phát hiện rủi ro đáng chú ý nào trong phạm vi đã quét.',
  'teamwork.subcontracts.vy.severity.critical': 'Nghiêm trọng',
  'teamwork.subcontracts.vy.severity.warn': 'Cảnh báo',
  'teamwork.subcontracts.vy.severity.info': 'Thông tin',
  'teamwork.subcontracts.vy.priority.high': 'Ưu tiên cao',
  'teamwork.subcontracts.vy.priority.medium': 'Ưu tiên vừa',
  'teamwork.subcontracts.vy.priority.low': 'Ưu tiên thấp',
  'teamwork.subcontracts.vy.kind.create_verification_task': 'Việc xác minh hiện trường',
  'teamwork.subcontracts.vy.kind.create_audit_checklist_task': 'Checklist đối chiếu thanh toán',
  'teamwork.subcontracts.vy.flag.NO_SUBCONTRACTS': 'Chưa có gói thầu',
  'teamwork.subcontracts.vy.flag.NO_PENDING_CERTS': 'Không có biên bản chờ duyệt',
  'teamwork.subcontracts.vy.flag.MISSING_SITE_LOG': 'Thiếu nhật ký công trường',
  'teamwork.subcontracts.vy.flag.DRAFT_SITE_LOG': 'Nhật ký còn nháp',
  'teamwork.subcontracts.vy.flag.SITE_LOG_NO_PHOTOS': 'Nhật ký chưa có ảnh',
  'teamwork.subcontracts.vy.flag.OVER_CONTRACT_CLAIM': 'Vượt giá trị hợp đồng',
  'teamwork.subcontracts.vy.flag.NEAR_CONTRACT_CEILING': 'Gần chạm trần hợp đồng',
  'teamwork.subcontracts.vy.flag.RETENTION_BELOW_CONTRACT': 'Giữ lại thấp hơn hợp đồng',
  'teamwork.subcontracts.vy.flag.BOQ_LINE_ARCHIVED': 'Dòng BOQ đã lưu trữ',
  'teamwork.subcontracts.vy.flag.BOQ_UNALLOCATED': 'Chưa gắn dòng BOQ',
  'teamwork.subcontracts.vy.flag.BOQ_HEADROOM_EXCEEDED': 'Vượt hạn mức dòng BOQ',
  'teamwork.subcontracts.vy.flag.STALE_SUBMITTED_CERT': 'Biên bản chờ duyệt quá hạn',
  'teamwork.subcontracts.vy.flag.INCOMPLETE_CERT_PERIOD': 'Thiếu kỳ nghiệm thu',
  'teamwork.subcontracts.vy.checklistHeading': 'Danh sách làm rõ với nhà thầu (bản nháp)',
  'teamwork.subcontracts.vy.copyChecklistBtn': 'Sao chép danh sách làm rõ',
  'teamwork.subcontracts.vy.copiedChecklistToast': 'Đã sao chép danh sách làm rõ vào bộ nhớ tạm.',
  'teamwork.subcontracts.vy.copyChecklistFailed': 'Không sao chép được nội dung. Hãy thử lại.',
  'teamwork.subcontracts.vy.checklistNoAutoSend':
    'Bản nháp chỉ để bạn sao chép kiểm tra, ứng dụng không bao giờ tự gửi cho nhà thầu.',
  'teamwork.subcontracts.vy.proposalsHeading': 'Đề xuất tạo việc xác minh ({count})',
  'teamwork.subcontracts.vy.proposalsEmpty': 'Không có đề xuất tạo việc xác minh mới.',
  'teamwork.subcontracts.vy.applyProposalBtn': 'Áp dụng (tạo việc xác minh)',
  'teamwork.subcontracts.vy.proposalAppliedBadge': 'Đã tạo việc xác minh',
  'teamwork.subcontracts.vy.applyConfirmTitle': 'Tạo việc xác minh từ đề xuất của {gm}?',
  'teamwork.subcontracts.vy.applyConfirmBody':
    'Tạo công việc "{title}" trong dự án để kiểm tra trước khi duyệt thanh toán? Việc này không duyệt tiền.',
  'teamwork.subcontracts.vy.applyConfirmProceed': 'Tạo công việc',
  'teamwork.subcontracts.vy.proposalAppliedFeedback': 'Đã tạo việc xác minh từ đề xuất của {gm}.',
  'teamwork.subcontracts.vy.archivedApplyDisabled':
    'Dự án đã lưu trữ nên không thể áp dụng đề xuất tạo việc mới.',
} as const;

const en: Record<keyof typeof vi, string> = {
  'teamwork.subcontracts.trigger': 'Subcontracts',
  'teamwork.subcontracts.triggerA11y': 'Open subcontractor work packages and acceptance certificates for project {name}',
  'teamwork.subcontracts.title': 'Subcontracts & Acceptance',
  'teamwork.subcontracts.back': 'Back to project',
  'teamwork.subcontracts.loading': 'Loading subcontractor work packages...',
  'teamwork.subcontracts.loadingDetail': 'Loading package details and certificates...',
  'teamwork.subcontracts.refresh': 'Refresh',
  'teamwork.subcontracts.loadMore': 'Load more packages',
  'teamwork.subcontracts.loadingMore': 'Loading more...',
  'teamwork.subcontracts.restrictedBanner':
    'Only project managers can view subcontract amounts and approve acceptance certificates.',
  'teamwork.subcontracts.archivedBanner':
    'This project is archived (read-only). You can review work packages and certificate history, but cannot create, edit, or approve.',
  'teamwork.subcontracts.offlineBanner':
    'Offline or read-only mode. A live network connection is required to view current balances, decide certificates, or run {gm}.',
  'teamwork.subcontracts.offlineWriteBlocked':
    'A live network connection is required to mutate subcontracts or run {gm}.',
  'teamwork.subcontracts.unsupportedCurrencyBanner':
    'This project uses {currency}. Subcontractor work packages currently support VND or USD only.',

  // KPI Summary
  'teamwork.subcontracts.kpi.heading': 'Subcontracts overview',
  'teamwork.subcontracts.kpi.totalContracted': 'Total contracted',
  'teamwork.subcontracts.kpi.totalCertified': 'Certified gross',
  'teamwork.subcontracts.kpi.totalNetPayable': 'Net payable',
  'teamwork.subcontracts.kpi.totalRetention': 'Retention held',
  'teamwork.subcontracts.kpi.totalRemaining': 'Remaining balance',
  'teamwork.subcontracts.kpi.pendingCerts': 'Pending certificates: {count}',
  'teamwork.subcontracts.kpi.packageCounts': '{total} packages ({active} active · {completed} completed)',
  'teamwork.subcontracts.kpi.overContractBadge': 'Over contracted value',
  'teamwork.subcontracts.kpi.boqVarianceHealthy': 'BOQ [{code}]: {amount} headroom left',
  'teamwork.subcontracts.kpi.boqVarianceOver': 'BOQ [{code}]: over by {amount}',
  'teamwork.subcontracts.kpi.boqArchivedWarning': 'Linked BOQ line [{code}] is archived',
  'teamwork.subcontracts.kpi.boqUnlinked': 'No BOQ line linked',

  // Filters & statuses
  'teamwork.subcontracts.filter.all': 'All',
  'teamwork.subcontracts.status.draft': 'Draft',
  'teamwork.subcontracts.status.active': 'Active',
  'teamwork.subcontracts.status.completed': 'Completed',
  'teamwork.subcontracts.status.terminated': 'Terminated',
  'teamwork.subcontracts.certStatus.draft': 'Draft',
  'teamwork.subcontracts.certStatus.submitted': 'Submitted',
  'teamwork.subcontracts.certStatus.approved': 'Approved',
  'teamwork.subcontracts.certStatus.rejected': 'Rejected',

  // List & Empty
  'teamwork.subcontracts.listHeading': 'Work packages ({count})',
  'teamwork.subcontracts.emptyTitle': 'No subcontractor work packages yet',
  'teamwork.subcontracts.emptyBody':
    'Create subcontractor packages to track contract caps, retention holdbacks, and approve acceptance certificates on-site.',
  'teamwork.subcontracts.emptyFilter': 'No work packages match this status filter.',
  'teamwork.subcontracts.card.vendor': 'Vendor: {name}',
  'teamwork.subcontracts.card.contract': 'Contract: {amount}',
  'teamwork.subcontracts.card.certifiedProgress': 'Certified {pct}% ({certified})',
  'teamwork.subcontracts.card.pendingPill': '{count} pending',
  'teamwork.subcontracts.card.boqLine': 'BOQ: [{code}] {name}',
  'teamwork.subcontracts.card.selectA11y': 'Select work package {code} {title}',

  // Package Detail & Actions
  'teamwork.subcontracts.detail.heading': 'Package details',
  'teamwork.subcontracts.detail.backToList': 'All packages',
  'teamwork.subcontracts.detail.vendorContact': 'Contact: {contact}',
  'teamwork.subcontracts.detail.retentionRate': 'Retention rate: {pct}%',
  'teamwork.subcontracts.detail.schedule': 'Schedule: {from} to {to}',
  'teamwork.subcontracts.detail.scopeLabel': 'Scope summary',
  'teamwork.subcontracts.detail.contractAmount': 'Contract value: {amount}',
  'teamwork.subcontracts.detail.certifiedGross': 'Cumulative certified: {amount} ({pct}%)',
  'teamwork.subcontracts.detail.retentionHeld': 'Retention held: {amount}',
  'teamwork.subcontracts.detail.netPayable': 'Cumulative net payable: {amount}',
  'teamwork.subcontracts.detail.remaining': 'Remaining: {amount}',
  'teamwork.subcontracts.detail.boqLinked': 'BOQ line: [{code}] {name} (Cap {revised})',
  'teamwork.subcontracts.detail.boqStatusArchived': 'BOQ archived',
  'teamwork.subcontracts.detail.boqStatusActive': 'BOQ active',
  'teamwork.subcontracts.detail.boqStatusLocked': 'BOQ locked',
  'teamwork.subcontracts.action.newPackage': 'New package',
  'teamwork.subcontracts.action.editPackage': 'Edit package',
  'teamwork.subcontracts.action.deletePackage': 'Delete package',
  'teamwork.subcontracts.action.newCert': 'Add certificate',
  'teamwork.subcontracts.action.editCert': 'Edit certificate',
  'teamwork.subcontracts.action.decideCert': 'Approve / Reject',
  'teamwork.subcontracts.action.deleteCert': 'Delete certificate',
  'teamwork.subcontracts.action.reloadLatest': 'Reload latest',
  'teamwork.subcontracts.action.cancel': 'Cancel',
  'teamwork.subcontracts.action.save': 'Save changes',
  'teamwork.subcontracts.action.create': 'Create',

  // Certificates List
  'teamwork.subcontracts.certs.heading': 'Acceptance certificates ({count})',
  'teamwork.subcontracts.certs.empty':
    'No acceptance certificates recorded for this work package yet.',
  'teamwork.subcontracts.certs.number': 'Cert #{num}',
  'teamwork.subcontracts.certs.period': 'Period: {from} to {to}',
  'teamwork.subcontracts.certs.claimed': 'Claimed: {amount}',
  'teamwork.subcontracts.certs.certified': 'Certified: {amount}',
  'teamwork.subcontracts.certs.retention': 'Retention: {amount}',
  'teamwork.subcontracts.certs.netPayable': 'Net payable: {amount}',
  'teamwork.subcontracts.certs.siteLogBadge': 'Site log: {date} ({photos} photos)',
  'teamwork.subcontracts.certs.siteLogNoLink': 'No site log linked',
  'teamwork.subcontracts.certs.siteLogInspect': 'Inspect site log',
  'teamwork.subcontracts.certs.siteLogHide': 'Hide site log',
  'teamwork.subcontracts.certs.siteLogDetailTitle': 'Site log: {title}',
  'teamwork.subcontracts.certs.siteLogDetailMeta': 'Date {date} · {photos} field photos',
  'teamwork.subcontracts.certs.expenseLinked': 'Project expense recorded',
  'teamwork.subcontracts.certs.approvedBy': 'Approved by {name} at {time}',
  'teamwork.subcontracts.certs.workSummary': 'Work summary: {text}',
  'teamwork.subcontracts.certs.inspectionNotes': 'Inspection notes: {text}',

  // Delete confirmations
  'teamwork.subcontracts.deletePackage.title': 'Delete work package?',
  'teamwork.subcontracts.deletePackage.body':
    'Delete work package [{code}] {title}? Only packages with zero approved certificates can be deleted.',
  'teamwork.subcontracts.deletePackage.confirm': 'Delete package',
  'teamwork.subcontracts.deleteCert.title': 'Delete acceptance certificate?',
  'teamwork.subcontracts.deleteCert.body':
    'Delete certificate #{num}? Approved certificates cannot be deleted.',
  'teamwork.subcontracts.deleteCert.confirm': 'Delete certificate',

  // Package Form
  'teamwork.subcontracts.pkgForm.createTitle': 'Add subcontractor work package',
  'teamwork.subcontracts.pkgForm.editTitle': 'Edit package [{code}]',
  'teamwork.subcontracts.pkgForm.codeLabel': 'Package code (optional, auto-generated if blank)',
  'teamwork.subcontracts.pkgForm.codePlaceholder': 'Example: SC-01',
  'teamwork.subcontracts.pkgForm.statusLabel': 'Package status',
  'teamwork.subcontracts.pkgForm.vendorNameLabel': 'Subcontractor name (required)',
  'teamwork.subcontracts.pkgForm.vendorNamePlaceholder': 'Example: Minh An MEP Co.',
  'teamwork.subcontracts.pkgForm.vendorContactLabel': 'Contact person / phone (optional)',
  'teamwork.subcontracts.pkgForm.vendorContactPlaceholder': 'Example: Mr. Nam - 0909...',
  'teamwork.subcontracts.pkgForm.titleLabel': 'Work package title (required)',
  'teamwork.subcontracts.pkgForm.titlePlaceholder': 'Example: Floors 1-3 electrical and plumbing',
  'teamwork.subcontracts.pkgForm.budgetLineLabel': 'BOQ budget line (optional)',
  'teamwork.subcontracts.pkgForm.noBudgetLine': 'No BOQ line linked',
  'teamwork.subcontracts.pkgForm.contractAmountLabel': 'Contract amount ({currency})',
  'teamwork.subcontracts.pkgForm.contractAmountPlaceholder': 'Example: 250000000',
  'teamwork.subcontracts.pkgForm.retentionLabel': 'Retention % (0 to 50)',
  'teamwork.subcontracts.pkgForm.startDateLabel': 'Start date (YYYY-MM-DD, optional)',
  'teamwork.subcontracts.pkgForm.dueDateLabel': 'Due date (YYYY-MM-DD, optional)',
  'teamwork.subcontracts.pkgForm.scopeLabel': 'Scope summary (optional)',
  'teamwork.subcontracts.pkgForm.scopePlaceholder': 'Deliverables, acceptance standards...',

  // Certificate Form
  'teamwork.subcontracts.certForm.createTitle': 'New acceptance certificate',
  'teamwork.subcontracts.certForm.editTitle': 'Edit certificate #{num}',
  'teamwork.subcontracts.certForm.statusLabel': 'Certificate status',
  'teamwork.subcontracts.certForm.periodFromLabel': 'Period from (YYYY-MM-DD)',
  'teamwork.subcontracts.certForm.periodToLabel': 'Period to (YYYY-MM-DD)',
  'teamwork.subcontracts.certForm.siteLogLabel': 'Linked Daily Site Log evidence (optional)',
  'teamwork.subcontracts.certForm.noSiteLog': 'No site log linked',
  'teamwork.subcontracts.certForm.siteLogOption': '{date} · {title} ({photos} photos)',
  'teamwork.subcontracts.certForm.claimedLabel': 'Claimed amount ({currency})',
  'teamwork.subcontracts.certForm.certifiedLabel': 'Certified amount ({currency}, blank = same as claimed)',
  'teamwork.subcontracts.certForm.retentionLabel':
    'Retention held ({currency}, blank = auto {pct}%, enter 0 to waive)',
  'teamwork.subcontracts.certForm.previewTitle': 'Exact payment calculation preview',
  'teamwork.subcontracts.certForm.previewAutoRetention': 'Auto retention ({pct}%)',
  'teamwork.subcontracts.certForm.previewManualRetention': 'Manual retention override',
  'teamwork.subcontracts.certForm.previewOverContract':
    'Warning: cumulative certified will exceed contract value by {over}.',
  'teamwork.subcontracts.certForm.workSummaryLabel': 'Work completed summary (optional)',
  'teamwork.subcontracts.certForm.workSummaryPlaceholder': 'Describe completed quantities for this period...',
  'teamwork.subcontracts.certForm.inspectionNotesLabel': 'Field inspection notes (optional)',
  'teamwork.subcontracts.certForm.inspectionNotesPlaceholder': 'Site check findings, punch items...',

  // Decide Certificate Modal
  'teamwork.subcontracts.decide.title': 'Decide certificate #{num}',
  'teamwork.subcontracts.decide.humanApprovalNotice':
    'Human financial approval: only project managers can approve or reject acceptance certificates. Approved amounts are locked after submission.',
  'teamwork.subcontracts.decide.approveTab': 'Approve',
  'teamwork.subcontracts.decide.rejectTab': 'Reject',
  'teamwork.subcontracts.decide.certifiedLabel': 'Approved certified amount ({currency})',
  'teamwork.subcontracts.decide.retentionLabel':
    'Retention held ({currency}, blank = auto {pct}%, enter 0 to waive)',
  'teamwork.subcontracts.decide.breakdownTitle': 'Payment and contract cap breakdown',
  'teamwork.subcontracts.decide.previousCumulative': 'Prior approved cumulative: {amount}',
  'teamwork.subcontracts.decide.projectedCumulative': 'Projected cumulative: {amount} ({pct}%)',
  'teamwork.subcontracts.decide.contractCap': 'Contract cap: {amount}',
  'teamwork.subcontracts.decide.remainingAfter': 'Remaining after approval: {amount}',
  'teamwork.subcontracts.decide.overContractTitle': 'Over-contract warning',
  'teamwork.subcontracts.decide.overContractBody':
    'Approving this certificate brings cumulative certified to {projected}, exceeding contract cap ({contract}) by {over}.',
  'teamwork.subcontracts.decide.allowOverContractLabel':
    'I confirm approving this certificate above the contract cap',
  'teamwork.subcontracts.decide.recordExpenseLabel':
    'Atomically record project expense for net payable',
  'teamwork.subcontracts.decide.recordExpenseZeroHint':
    'Net payable is zero, so no project expense will be recorded.',
  'teamwork.subcontracts.decide.recordExpenseBoqArchivedHint':
    'Linked BOQ line [{code}] is archived, so automatic expense posting is disabled. You can approve without posting an expense, or restore the BOQ line first.',
  'teamwork.subcontracts.decide.incurredOnLabel': 'Expense incurred date (YYYY-MM-DD)',
  'teamwork.subcontracts.decide.billableLabel': 'Expense is billable to client',
  'teamwork.subcontracts.decide.rejectHint':
    'Rejected certificates do not add to cumulative certified totals and do not create project expenses.',
  'teamwork.subcontracts.decide.notesLabel': 'Approval notes / Rejection reason (optional)',
  'teamwork.subcontracts.decide.notesPlaceholder': 'Add decision basis or rejection notes...',
  'teamwork.subcontracts.decide.confirmApproveBtn': 'Confirm approval',
  'teamwork.subcontracts.decide.confirmRejectBtn': 'Confirm rejection',
  'teamwork.subcontracts.decide.confirmAlertTitle': 'Confirm decision for certificate #{num}?',
  'teamwork.subcontracts.decide.confirmAlertApproveBody':
    'Approve certified {certified}, retention {retention}, net payable {net}. This action cannot be undone.',
  'teamwork.subcontracts.decide.confirmAlertRejectBody':
    'Reject acceptance certificate #{num}? This will close the certificate.',
  'teamwork.subcontracts.decide.confirmAlertProceed': 'Confirm',

  // Feedbacks & Errors
  'teamwork.subcontracts.feedback.packageCreated': 'Created work package [{code}].',
  'teamwork.subcontracts.feedback.packageUpdated': 'Updated work package [{code}].',
  'teamwork.subcontracts.feedback.packageDeleted': 'Deleted subcontractor work package.',
  'teamwork.subcontracts.feedback.certCreated': 'Created acceptance certificate #{num}.',
  'teamwork.subcontracts.feedback.certUpdated': 'Updated certificate #{num}.',
  'teamwork.subcontracts.feedback.certDeleted': 'Deleted acceptance certificate.',
  'teamwork.subcontracts.feedback.certApproved': 'Approved certificate #{num}.',
  'teamwork.subcontracts.feedback.certApprovedWithExpense':
    'Approved certificate #{num} and recorded project expense.',
  'teamwork.subcontracts.feedback.certRejected': 'Rejected certificate #{num}.',
  'teamwork.subcontracts.error.generic': 'Could not load or update subcontract data. Try again.',
  'teamwork.subcontracts.error.loadMoreFailed': 'Could not load more work packages. Try again.',
  'teamwork.subcontracts.error.stalePackage':
    'This work package was updated elsewhere. Tap "Reload latest" and review before saving.',
  'teamwork.subcontracts.error.staleCert':
    'This certificate or work package changed elsewhere. Tap "Reload latest" before deciding.',
  'teamwork.subcontracts.error.overContractRequired':
    'Confirm the over-contract override checkbox before approving.',
  'teamwork.subcontracts.error.boqArchived':
    'The linked BOQ line is archived, so automatic expense posting was blocked. Uncheck expense recording or restore the BOQ line first.',
  'teamwork.subcontracts.error.codeExists': 'This package code already exists in the project.',
  'teamwork.subcontracts.error.amountBelowCertified':
    'Contract amount cannot be lower than the already approved cumulative certified total.',
  'teamwork.subcontracts.error.hasApprovedCerts':
    'Cannot delete a work package that has approved acceptance certificates.',
  'teamwork.subcontracts.error.vendorRequired': 'Please enter the subcontractor name.',
  'teamwork.subcontracts.error.titleRequired': 'Please enter the work package title.',
  'teamwork.subcontracts.error.codeInvalid':
    'Package code must be at most 32 characters using letters, digits, ., _, or -.',
  'teamwork.subcontracts.error.contractAmountInvalid': 'Contract amount must be positive and match the currency.',
  'teamwork.subcontracts.error.retentionInvalid': 'Retention percent must be between 0 and 50.',
  'teamwork.subcontracts.error.dateInvalid': 'Date must be a valid YYYY-MM-DD value.',
  'teamwork.subcontracts.error.dateOrderInvalid': 'End date cannot be earlier than start date.',
  'teamwork.subcontracts.error.claimedInvalid': 'Claimed amount must be greater than 0.',
  'teamwork.subcontracts.error.certifiedInvalid': 'Certified amount is invalid.',
  'teamwork.subcontracts.error.certifiedPositiveRequired': 'Approved certified amount must be greater than 0.',
  'teamwork.subcontracts.error.certifiedExceedsClaimed':
    'Certified amount cannot exceed the claimed amount.',
  'teamwork.subcontracts.error.retentionHeldInvalid': 'Retention held amount is invalid.',
  'teamwork.subcontracts.error.retentionExceedsCertified':
    'Retention held cannot exceed the certified amount.',

  // Click-Only @Vy Payment Certificate Audit Advisor
  'teamwork.subcontracts.vy.heading': 'Payment Certificate Audit with {gm}',
  'teamwork.subcontracts.vy.subtitle':
    'Runs strictly on tap. Cross-checks site logs, contract caps, retention holdbacks, and BOQ lines.',
  'teamwork.subcontracts.vy.scopeAll': 'All packages',
  'teamwork.subcontracts.vy.scopeSelected': 'Package [{code}]',
  'teamwork.subcontracts.vy.runBtn': 'Audit certificates with {gm}',
  'teamwork.subcontracts.vy.refreshBtn': 'Re-run audit with {gm}',
  'teamwork.subcontracts.vy.running': 'Auditing certificates...',
  'teamwork.subcontracts.vy.idleHint':
    'Not run yet. Tap the button above to have {gm} cross-check pending certificates (never runs automatically on open).',
  'teamwork.subcontracts.vy.badgeAi': 'AI ({gm})',
  'teamwork.subcontracts.vy.badgeDeterministic': 'Deterministic checks',
  'teamwork.subcontracts.vy.humanApprovalNotice':
    'Proposals from {gm} are advisory only and require human approval. Applying a proposal only creates a verification task and never approves money or posts expenses.',
  'teamwork.subcontracts.vy.aiState.off': 'AI is off. Showing deterministic audit results.',
  'teamwork.subcontracts.vy.aiState.paused': 'AI is paused. Showing deterministic audit results.',
  'teamwork.subcontracts.vy.aiState.budget': 'AI budget reached. Showing deterministic audit results.',
  'teamwork.subcontracts.vy.aiState.forbidden': 'AI not permitted. Showing deterministic audit results.',
  'teamwork.subcontracts.vy.aiState.busy': 'AI is busy. Showing deterministic audit results.',
  'teamwork.subcontracts.vy.aiState.refused': 'AI refused the request. Showing deterministic audit results.',
  'teamwork.subcontracts.vy.aiState.unavailable': 'AI is unavailable. Showing deterministic audit results.',
  'teamwork.subcontracts.vy.statsLine':
    'Scanned {packages} packages · {pending} pending certs · {critical} critical · {warn} warnings',
  'teamwork.subcontracts.vy.statsMoneyLine': 'Pending net payable: {pendingNet} · Remaining cap: {remaining}',
  'teamwork.subcontracts.vy.highlightsHeading': 'Key highlights',
  'teamwork.subcontracts.vy.findingsHeading': 'Audit findings ({count})',
  'teamwork.subcontracts.vy.findingsEmpty': 'No risk findings detected in the scanned scope.',
  'teamwork.subcontracts.vy.severity.critical': 'Critical',
  'teamwork.subcontracts.vy.severity.warn': 'Warning',
  'teamwork.subcontracts.vy.severity.info': 'Info',
  'teamwork.subcontracts.vy.priority.high': 'High priority',
  'teamwork.subcontracts.vy.priority.medium': 'Medium priority',
  'teamwork.subcontracts.vy.priority.low': 'Low priority',
  'teamwork.subcontracts.vy.kind.create_verification_task': 'Field verification task',
  'teamwork.subcontracts.vy.kind.create_audit_checklist_task': 'Payment audit checklist',
  'teamwork.subcontracts.vy.flag.NO_SUBCONTRACTS': 'No work packages',
  'teamwork.subcontracts.vy.flag.NO_PENDING_CERTS': 'No pending certificates',
  'teamwork.subcontracts.vy.flag.MISSING_SITE_LOG': 'Missing site log',
  'teamwork.subcontracts.vy.flag.DRAFT_SITE_LOG': 'Draft site log',
  'teamwork.subcontracts.vy.flag.SITE_LOG_NO_PHOTOS': 'Site log has no photos',
  'teamwork.subcontracts.vy.flag.OVER_CONTRACT_CLAIM': 'Over-contract claim',
  'teamwork.subcontracts.vy.flag.NEAR_CONTRACT_CEILING': 'Near contract ceiling',
  'teamwork.subcontracts.vy.flag.RETENTION_BELOW_CONTRACT': 'Retention below contract',
  'teamwork.subcontracts.vy.flag.BOQ_LINE_ARCHIVED': 'BOQ line archived',
  'teamwork.subcontracts.vy.flag.BOQ_UNALLOCATED': 'No BOQ line linked',
  'teamwork.subcontracts.vy.flag.BOQ_HEADROOM_EXCEEDED': 'BOQ headroom exceeded',
  'teamwork.subcontracts.vy.flag.STALE_SUBMITTED_CERT': 'Stale submitted certificate',
  'teamwork.subcontracts.vy.flag.INCOMPLETE_CERT_PERIOD': 'Incomplete certificate period',
  'teamwork.subcontracts.vy.checklistHeading': 'Subcontractor clarification checklist (draft)',
  'teamwork.subcontracts.vy.copyChecklistBtn': 'Copy clarification checklist',
  'teamwork.subcontracts.vy.copiedChecklistToast': 'Copied clarification checklist to clipboard.',
  'teamwork.subcontracts.vy.copyChecklistFailed': 'Could not copy checklist. Try again.',
  'teamwork.subcontracts.vy.checklistNoAutoSend':
    'Draft only for manual review and copy; Ludy never sends messages to subcontractors automatically.',
  'teamwork.subcontracts.vy.proposalsHeading': 'Verification task proposals ({count})',
  'teamwork.subcontracts.vy.proposalsEmpty': 'No new verification task proposals.',
  'teamwork.subcontracts.vy.applyProposalBtn': 'Apply (create verification task)',
  'teamwork.subcontracts.vy.proposalAppliedBadge': 'Verification task created',
  'teamwork.subcontracts.vy.applyConfirmTitle': 'Create verification task from {gm}?',
  'teamwork.subcontracts.vy.applyConfirmBody':
    'Create task "{title}" to verify before approving payment? This never approves money.',
  'teamwork.subcontracts.vy.applyConfirmProceed': 'Create task',
  'teamwork.subcontracts.vy.proposalAppliedFeedback': 'Created verification task from {gm} proposal.',
  'teamwork.subcontracts.vy.archivedApplyDisabled':
    'Project is archived; creating new tasks from proposals is disabled.',
};

export const SUBCONTRACTS_MESSAGES_VI = vi;
export const SUBCONTRACTS_MESSAGES_EN = en;
