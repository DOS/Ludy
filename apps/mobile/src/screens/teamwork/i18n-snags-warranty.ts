// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese and English copy for Mobile Project Snag/Punch List, Post-Handover Warranty,
// Retention Holdback, QR Lookup, and click-only metered @{gm} Warranty Advisor (Wave 38B Slice 1, issue #12052).
// Strictly uses {gm} placeholder (zero hardcoded coworker names), zero em/en dashes, and 100% VI/EN parity.

export const SNAGS_WARRANTY_MESSAGES_VI = {
  'teamwork.snagsWarranty.trigger': 'Lỗi & Bảo hành',
  'teamwork.snagsWarranty.triggerA11y': 'Mở danh sách lỗi bàn giao và bảo hành cho dự án {name}',
  'teamwork.snagsWarranty.back': 'Quay lại dự án',
  'teamwork.snagsWarranty.title': 'Lỗi bàn giao & Bảo hành',
  'teamwork.snagsWarranty.refresh': 'Làm mới',
  'teamwork.snagsWarranty.loading': 'Đang tải danh sách lỗi và thẻ bảo hành...',
  'teamwork.snagsWarranty.aiOffHint':
    'Danh sách lỗi bàn giao, bảo hành, giữ lại bảo hành và tra cứu mã hoạt động đầy đủ ngay cả khi tắt AI.',
  'teamwork.snagsWarranty.offlineBanner':
    'Đang ngoại tuyến hoặc ở chế độ chỉ đọc. Hiển thị bản lưu bảo mật lúc {time}; mọi thao tác tạo, cập nhật, giải tỏa giữ lại hoặc gọi {gm} cần có mạng.',
  'teamwork.snagsWarranty.offlineNoCache':
    'Đang ngoại tuyến và chưa có dữ liệu lỗi bàn giao hoặc bảo hành lưu bảo mật cho dự án này.',
  'teamwork.snagsWarranty.offlineWriteBlocked':
    'Đang ngoại tuyến hoặc ở chế độ chỉ đọc. Kết nối mạng trước khi thực hiện thao tác này.',
  'teamwork.snagsWarranty.cachedHint': 'Bản lưu bảo mật lúc {time}.',
  'teamwork.snagsWarranty.partialWarning':
    'Một phần dữ liệu lỗi hoặc bảo hành chưa tải đủ. Kéo để làm mới hoặc mở trên web.',
  'teamwork.snagsWarranty.truncatedBanner':
    'Đang hiển thị {shown}/{total} phiếu lỗi do giới hạn tải hoặc bộ nhớ tạm ngoại tuyến. Làm mới hoặc mở trên web để xem đầy đủ.',
  'teamwork.snagsWarranty.warrantiesTruncatedBanner':
    'Đang hiển thị {shown} thẻ bảo hành đầu tiên do giới hạn bộ nhớ tạm ngoại tuyến. Kết nối mạng và làm mới để xem đầy đủ.',
  'teamwork.snagsWarranty.errorGeneric': 'Chưa tải được dữ liệu lỗi và bảo hành. Hãy thử lại.',
  'teamwork.snagsWarranty.actionFailed': 'Thao tác chưa hoàn tất. Hãy thử lại.',
  'teamwork.snagsWarranty.conflictReload':
    'Dữ liệu vừa thay đổi ở nơi khác. Danh sách đã được làm mới.',
  'teamwork.snagsWarranty.forbidden': 'Bạn không có quyền thực hiện thao tác này.',
  'teamwork.snagsWarranty.managerOnlyHint': 'Thao tác này chỉ dành cho quản lý dự án.',
  'teamwork.snagsWarranty.stepUpCancelled': 'Bạn đã hủy xác nhận sinh trắc học hoặc xác minh hai bước.',
  'teamwork.snagsWarranty.stepUpAccountMismatch':
    'Tài khoản xác minh không khớp phiên hiện tại. Hãy xác minh đúng tài khoản đang dùng.',
  'teamwork.snagsWarranty.stepUpFailed':
    'Xác minh hai bước chưa thành công. Hãy kiểm tra kết nối và thử lại.',
  'teamwork.snagsWarranty.tabs.snags': 'Lỗi ({count})',
  'teamwork.snagsWarranty.tabs.warranties': 'Bảo hành ({count})',
  'teamwork.snagsWarranty.tabs.advisor': 'Cố vấn {gm}',
  'teamwork.snagsWarranty.preHandoverBanner':
    'Cảnh báo trước bàn giao: còn {open} lỗi bàn giao đang mở ({critical} nghiêm trọng). Hãy xử lý và nghiệm thu trước khi đóng bàn giao.',

  // Snags tab
  'teamwork.snagsWarranty.snag.summaryOpen': 'Đang mở: {count}',
  'teamwork.snagsWarranty.snag.summaryInProgress': 'Đang sửa: {count}',
  'teamwork.snagsWarranty.snag.summaryFixed': 'Đã sửa: {count}',
  'teamwork.snagsWarranty.snag.summaryVerified': 'Đã nghiệm thu: {count}',
  'teamwork.snagsWarranty.snag.summaryCritical': 'Nghiêm trọng: {count}',
  'teamwork.snagsWarranty.snag.summarySlaBreached': 'Quá SLA: {count}',
  'teamwork.snagsWarranty.snag.filterPhaseLabel': 'Giai đoạn',
  'teamwork.snagsWarranty.snag.phase.all': 'Tất cả',
  'teamwork.snagsWarranty.snag.phase.pre_handover': 'Trước bàn giao',
  'teamwork.snagsWarranty.snag.phase.post_handover': 'Sau bàn giao',
  'teamwork.snagsWarranty.snag.filterStatusLabel': 'Trạng thái',
  'teamwork.snagsWarranty.snag.filterSeverityLabel': 'Mức độ',
  'teamwork.snagsWarranty.snag.severity.critical': 'Nghiêm trọng',
  'teamwork.snagsWarranty.snag.severity.major': 'Quan trọng',
  'teamwork.snagsWarranty.snag.severity.minor': 'Nhỏ',
  'teamwork.snagsWarranty.snag.status.open': 'Mới mở',
  'teamwork.snagsWarranty.snag.status.in_progress': 'Đang xử lý',
  'teamwork.snagsWarranty.snag.status.fixed': 'Đã khắc phục',
  'teamwork.snagsWarranty.snag.status.verified': 'Đã nghiệm thu',
  'teamwork.snagsWarranty.snag.status.wont_fix': 'Không sửa',
  'teamwork.snagsWarranty.snag.verdict.unassessed': 'Chưa phân loại',
  'teamwork.snagsWarranty.snag.verdict.covered': 'Thuộc bảo hành',
  'teamwork.snagsWarranty.snag.verdict.out_of_scope': 'Ngoài phạm vi',
  'teamwork.snagsWarranty.snag.verdict.billable_change': 'Phát sinh tính phí',
  'teamwork.snagsWarranty.snag.originPortal': 'Khách báo qua cổng',
  'teamwork.snagsWarranty.snag.taintedNotice':
    'Phiếu lỗi do khách gửi từ cổng bên ngoài. Hãy kiểm tra thực tế trước khi duyệt sửa hoặc tạo lệnh thầu phụ.',
  'teamwork.snagsWarranty.snag.slaBreachedBadge': 'Quá hạn SLA',
  'teamwork.snagsWarranty.snag.photoAttached': 'Có ảnh hiện trường: {name}',
  'teamwork.snagsWarranty.snag.photoAttachedFallback': 'Có ảnh hiện trường đính kèm',
  'teamwork.snagsWarranty.snag.resolvedPhotoAttached': 'Có ảnh sau khắc phục',
  'teamwork.snagsWarranty.snag.locationLabel': 'Vị trí: {location}',
  'teamwork.snagsWarranty.snag.dueLabel': 'Hạn xử lý: {date}',
  'teamwork.snagsWarranty.snag.assigneeLabel': 'Phụ trách: {name}',
  'teamwork.snagsWarranty.snag.linkedTaskBadge': 'Đã gắn việc',
  'teamwork.snagsWarranty.snag.linkedWoBadge': 'Đã tạo lệnh thầu phụ',
  'teamwork.snagsWarranty.snag.emptyTitle': 'Chưa có lỗi nào khớp bộ lọc',
  'teamwork.snagsWarranty.snag.emptyBody':
    'Tạo lỗi bàn giao mới ngay tại công trình hoặc điều chỉnh bộ lọc phía trên.',
  'teamwork.snagsWarranty.snag.newBtn': '+ Báo lỗi mới',
  'teamwork.snagsWarranty.snag.closeFormBtn': 'Đóng biểu mẫu',
  'teamwork.snagsWarranty.snag.formTitleLabel': 'Tiêu đề lỗi',
  'teamwork.snagsWarranty.snag.formTitlePlaceholder': 'Ví dụ: Thấm nước chân tường phòng kỹ thuật...',
  'teamwork.snagsWarranty.snag.formLocationLabel': 'Vị trí hiện trường (tùy chọn)',
  'teamwork.snagsWarranty.snag.formLocationPlaceholder': 'Ví dụ: Tầng 2, khu bếp...',
  'teamwork.snagsWarranty.snag.formDescLabel': 'Mô tả chi tiết (tùy chọn)',
  'teamwork.snagsWarranty.snag.formDescPlaceholder': 'Ghi rõ hiện trạng, hạng mục bị ảnh hưởng...',
  'teamwork.snagsWarranty.snag.formDueLabel': 'Hạn xử lý YYYY-MM-DD (tùy chọn)',
  'teamwork.snagsWarranty.snag.formWarrantyLabel': 'Gắn thẻ bảo hành (nếu là lỗi sau bàn giao)',
  'teamwork.snagsWarranty.snag.formWarrantyNone': 'Không gắn (lỗi trước bàn giao)',
  'teamwork.snagsWarranty.snag.createSubmitBtn': 'Lưu lỗi bàn giao',
  'teamwork.snagsWarranty.snag.createdFeedback': 'Đã tạo phiếu lỗi {code}.',
  'teamwork.snagsWarranty.snag.transitionToInProgress': 'Bắt đầu xử lý',
  'teamwork.snagsWarranty.snag.transitionToFixed': 'Đánh dấu đã sửa',
  'teamwork.snagsWarranty.snag.transitionToVerified': 'Nghiệm thu đạt',
  'teamwork.snagsWarranty.snag.transitionToWontFix': 'Không sửa',
  'teamwork.snagsWarranty.snag.transitionNoteLabel': 'Ghi chú khắc phục (tùy chọn)',
  'teamwork.snagsWarranty.snag.transitionNotePlaceholder': 'Ghi ngắn cách đã xử lý hoặc lý do...',
  'teamwork.snagsWarranty.snag.transitionConfirmTitle': 'Xác nhận chuyển trạng thái lỗi',
  'teamwork.snagsWarranty.snag.transitionConfirmBody':
    'Xác nhận chuyển phiếu {code} sang trạng thái "{status}"?',
  'teamwork.snagsWarranty.snag.transitionedFeedback': 'Đã cập nhật trạng thái {code}.',
  'teamwork.snagsWarranty.snag.linkTaskBtn': 'Tạo việc theo dõi',
  'teamwork.snagsWarranty.snag.linkedTaskFeedback': 'Đã gắn phiếu lỗi {code} vào công việc dự án.',
  'teamwork.snagsWarranty.snag.photoCaptureBtn': 'Chụp ảnh hiện trường',
  'teamwork.snagsWarranty.snag.photoLibraryBtn': 'Chọn ảnh / PDF',
  'teamwork.snagsWarranty.snag.photoValidatedHint':
    'Ảnh hợp lệ ({name}, {size}). Đã sẵn sàng tải lên qua công việc liên kết của phiếu lỗi.',
  'teamwork.snagsWarranty.snag.photoQueuedFeedback':
    'Đã đưa ảnh "{name}" vào hàng đợi tải lên cho công việc gắn với phiếu lỗi {code}.',
  'teamwork.snagsWarranty.snag.photoNeedTaskHint':
    'Hãy tạo việc theo dõi cho phiếu lỗi này để đính kèm ảnh hiện trường từ di động.',
  'teamwork.snagsWarranty.snag.photoUnavailable': 'Thiết bị không hỗ trợ chọn ảnh hoặc chụp ảnh lúc này.',
  'teamwork.snagsWarranty.snag.photoPermissionDenied': 'Bạn đã từ chối quyền máy ảnh hoặc thư viện ảnh.',
  'teamwork.snagsWarranty.snag.photoInvalid':
    'Tệp không hợp lệ. Chỉ chấp nhận PNG, JPEG, WEBP hoặc PDF tối đa 10 MB.',
  'teamwork.snagsWarranty.snag.dispatchWoBtn': 'Giao thầu phụ',
  'teamwork.snagsWarranty.snag.redispatchWoBtn': 'Giao lại thầu phụ',
  'teamwork.snagsWarranty.snag.dispatchWoTitle': 'Tạo lệnh thầu phụ cho {code}',
  'teamwork.snagsWarranty.snag.woVendorNameLabel': 'Tên nhà thầu phụ',
  'teamwork.snagsWarranty.snag.woVendorNamePlaceholder': 'Ví dụ: Đội điện lạnh Minh Tâm',
  'teamwork.snagsWarranty.snag.woVendorKindPerson': 'Cá nhân',
  'teamwork.snagsWarranty.snag.woVendorKindCompany': 'Công ty',
  'teamwork.snagsWarranty.snag.woAmountLabel': 'Giá trị khoán ({currency})',
  'teamwork.snagsWarranty.snag.woAmountLabelUnknown': 'Giá trị khoán (theo tiền tệ dự án)',
  'teamwork.snagsWarranty.snag.woVatLabel': 'Thuế GTGT',
  'teamwork.snagsWarranty.snag.woDueLabel': 'Hạn hoàn thành YYYY-MM-DD (tùy chọn)',
  'teamwork.snagsWarranty.snag.woScopeLabel': 'Phạm vi công việc (tùy chọn)',
  'teamwork.snagsWarranty.snag.woConfirmCheck':
    'Tôi xác nhận thông tin nhà thầu và đơn giá khoán trước khi phát hành lệnh thầu phụ.',
  'teamwork.snagsWarranty.snag.woSubmitBtn': 'Xác nhận tạo lệnh thầu phụ',
  'teamwork.snagsWarranty.snag.woDispatchedFeedback': 'Đã phát hành lệnh thầu phụ cho phiếu lỗi {code}.',
  'teamwork.snagsWarranty.snag.openAdvisorBtn': 'Mở phân tích {gm}',

  // Warranties & Retention tab
  'teamwork.snagsWarranty.warranty.qrLookupHeading': 'Tra cứu nhanh mã bảo hành / QR',
  'teamwork.snagsWarranty.warranty.qrLookupPlaceholder': 'Nhập mã WAR-001, ID hoặc dán liên kết cổng bảo hành...',
  'teamwork.snagsWarranty.warranty.qrPasteBtn': 'Dán',
  'teamwork.snagsWarranty.warranty.qrSearchBtn': 'Tra cứu',
  'teamwork.snagsWarranty.warranty.qrClearBtn': 'Xóa',
  'teamwork.snagsWarranty.warranty.qrPasteEmpty': 'Bộ nhớ tạm đang trống hoặc không đọc được.',
  'teamwork.snagsWarranty.warranty.qrInvalid':
    'Mã hoặc liên kết bảo hành không hợp lệ. Chỉ hỗ trợ mã WAR-xxx, mã UUID hoặc liên kết cổng Ludy hợp lệ.',
  'teamwork.snagsWarranty.warranty.qrNotFound': 'Không tìm thấy thẻ bảo hành khớp với mã vừa nhập trong dự án này.',
  'teamwork.snagsWarranty.warranty.qrNotFoundTruncated':
    'Không tìm thấy mã này trong {shown} thẻ bảo hành đang lưu tạm. Hãy kết nối mạng và làm mới để tra cứu toàn bộ thẻ bảo hành của dự án.',
  'teamwork.snagsWarranty.warranty.qrPortalLinkNoCode':
    'Liên kết cổng hợp lệ nhưng không chứa mã thẻ bảo hành cụ thể. Hãy nhập mã WAR-xxx hoặc ID để định vị thẻ bảo hành trong dự án này.',
  'teamwork.snagsWarranty.warranty.qrMatchedBanner': 'Đã tìm thấy thẻ bảo hành {code}: {title}.',
  'teamwork.snagsWarranty.warranty.portalCardHint':
    'Có {count} liên kết cổng khách hàng đang bật thẻ bảo hành. Bạn có thể dán liên kết cổng từ mục Chia sẻ để chép hoặc gửi nhanh.',
  'teamwork.snagsWarranty.warranty.noPortalCardHint':
    'Dự án chưa có liên kết cổng khách hàng bật thẻ bảo hành. Hãy bật trong mục Chia sẻ cổng trên web hoặc di động.',
  'teamwork.snagsWarranty.warranty.copyCardLinkBtn': 'Chép liên kết thẻ',
  'teamwork.snagsWarranty.warranty.shareCardBtn': 'Chia sẻ thông tin bảo hành',
  'teamwork.snagsWarranty.warranty.copiedLinkFeedback': 'Đã chép liên kết thẻ bảo hành hợp lệ.',
  'teamwork.snagsWarranty.warranty.sharedCardFeedback': 'Đã mở hộp thoại chia sẻ thông tin bảo hành.',
  'teamwork.snagsWarranty.warranty.copyShareFailed': 'Không chép hoặc chia sẻ được trên thiết bị này.',
  'teamwork.snagsWarranty.warranty.summaryActive': 'Đang hiệu lực: {count}',
  'teamwork.snagsWarranty.warranty.summaryExpiring': 'Sắp hết hạn: {count}',
  'teamwork.snagsWarranty.warranty.summaryExpired': 'Hết hạn: {count}',
  'teamwork.snagsWarranty.warranty.summaryRetentionHeld': 'Đang giữ lại: {amount}',
  'teamwork.snagsWarranty.warranty.state.active': 'Đang hiệu lực',
  'teamwork.snagsWarranty.warranty.state.expiring_soon': 'Sắp hết hạn',
  'teamwork.snagsWarranty.warranty.state.expired': 'Đã hết hạn',
  'teamwork.snagsWarranty.warranty.state.closed': 'Đã đóng',
  'teamwork.snagsWarranty.warranty.state.voided': 'Đã hủy',
  'teamwork.snagsWarranty.warranty.daysRemaining': 'Còn {days} ngày',
  'teamwork.snagsWarranty.warranty.daysExpired': 'Quá hạn {days} ngày',
  'teamwork.snagsWarranty.warranty.periodLabel': 'Thời hạn: {start} đến {end}',
  'teamwork.snagsWarranty.warranty.slaLabel': 'SLA phản hồi: {hours} giờ',
  'teamwork.snagsWarranty.warranty.slaResolutionLabel': 'SLA khắc phục: {hours} giờ',
  'teamwork.snagsWarranty.warranty.openSnagsCount': 'Lỗi bảo hành đang mở: {count}',
  'teamwork.snagsWarranty.warranty.retentionHeading': 'Tiền giữ lại bảo hành',
  'teamwork.snagsWarranty.warranty.retentionAmountLabel': 'Số tiền giữ lại: {amount}',
  'teamwork.snagsWarranty.warranty.retentionDueLabel': 'Ngày dự kiến giải tỏa: {date}',
  'teamwork.snagsWarranty.warranty.retentionStatus.none': 'Không giữ lại',
  'teamwork.snagsWarranty.warranty.retentionStatus.held': 'Đang giữ lại',
  'teamwork.snagsWarranty.warranty.retentionStatus.release_proposed': 'Đã đề nghị giải tỏa',
  'teamwork.snagsWarranty.warranty.retentionStatus.released': 'Đã giải tỏa',
  'teamwork.snagsWarranty.warranty.retentionStatus.forfeited': 'Khấu trừ bảo hành',
  'teamwork.snagsWarranty.warranty.newBtn': '+ Tạo thẻ bảo hành',
  'teamwork.snagsWarranty.warranty.formTitleLabel': 'Tên thẻ bảo hành',
  'teamwork.snagsWarranty.warranty.formTitlePlaceholder': 'Ví dụ: Bảo hành hạng mục cơ điện 12 tháng',
  'teamwork.snagsWarranty.warranty.formStartLabel': 'Ngày bắt đầu (YYYY-MM-DD)',
  'teamwork.snagsWarranty.warranty.formEndLabel': 'Ngày kết thúc (YYYY-MM-DD)',
  'teamwork.snagsWarranty.warranty.formSlaResponseLabel': 'SLA phản hồi (giờ)',
  'teamwork.snagsWarranty.warranty.formScopeLabel': 'Phạm vi bảo hành (tùy chọn)',
  'teamwork.snagsWarranty.warranty.formScopePlaceholder': 'Mô tả hạng mục được bảo hành và loại trừ...',
  'teamwork.snagsWarranty.warranty.formRetentionAmountLabel': 'Số tiền giữ lại (0 nếu không có)',
  'teamwork.snagsWarranty.warranty.formRetentionDueLabel': 'Ngày giải tỏa giữ lại YYYY-MM-DD (tùy chọn)',
  'teamwork.snagsWarranty.warranty.createSubmitBtn': 'Lưu thẻ bảo hành',
  'teamwork.snagsWarranty.warranty.createdFeedback': 'Đã tạo thẻ bảo hành {code}.',
  'teamwork.snagsWarranty.warranty.releaseBtn': 'Đề nghị giải tỏa giữ lại',
  'teamwork.snagsWarranty.warranty.releaseStepUpPrompt':
    'Xác nhận sinh trắc học để gửi đề nghị giải tỏa tiền giữ lại bảo hành {code}',
  'teamwork.snagsWarranty.warranty.releaseFxLabel': 'Tỷ giá quy đổi VND (bắt buộc nếu ngoại tệ)',
  'teamwork.snagsWarranty.warranty.releaseDateLabel': 'Ngày chứng từ (YYYY-MM-DD)',
  'teamwork.snagsWarranty.warranty.releaseConfirmCheck':
    'Tôi đã đối chiếu tình trạng nghiệm thu bảo hành và xác nhận gửi đề nghị giải tỏa giữ lại sang Tài chính duyệt.',
  'teamwork.snagsWarranty.warranty.releaseSubmitBtn': 'Xác nhận gửi Tài chính (Bước 2)',
  'teamwork.snagsWarranty.warranty.releasedProposalFeedback':
    'Đã tạo đề nghị Tài chính giải tỏa tiền giữ lại cho {code} ({amount}).',
  'teamwork.snagsWarranty.warranty.markStatusBtn': 'Cập nhật trạng thái giữ lại',
  'teamwork.snagsWarranty.warranty.markStatusStepUpPrompt':
    'Xác nhận sinh trắc học để cập nhật trạng thái tiền giữ lại bảo hành {code}',
  'teamwork.snagsWarranty.warranty.markStatusConfirmCheck':
    'Tôi xác nhận thay đổi trạng thái tiền giữ lại bảo hành này.',
  'teamwork.snagsWarranty.warranty.markStatusSubmitBtn': 'Xác nhận cập nhật (Bước 2)',
  'teamwork.snagsWarranty.warranty.markStatusFeedback':
    'Đã cập nhật trạng thái tiền giữ lại cho {code}.',
  'teamwork.snagsWarranty.warranty.spawnMaintenanceBtn': 'Tạo việc bảo trì định kỳ',
  'teamwork.snagsWarranty.warranty.spawnedMaintenanceFeedback':
    'Đã tạo hạng mục bảo trì định kỳ cho {code}.',
  'teamwork.snagsWarranty.warranty.emptyTitle': 'Chưa có thẻ bảo hành nào',
  'teamwork.snagsWarranty.warranty.emptyBody':
    'Tạo thẻ bảo hành sau bàn giao để theo dõi thời hạn, SLA và tiền giữ lại bảo hành.',

  // Click-only @{gm} Warranty Advisor tab
  'teamwork.snagsWarranty.advisor.heading': 'Phân tích bảo hành cùng {gm}',
  'teamwork.snagsWarranty.advisor.subtitle':
    'Chỉ chạy khi quản lý bấm nút. Hoạt động bình thường ngay cả khi tắt AI nhờ bộ kiểm tra quy tắc cố định.',
  'teamwork.snagsWarranty.advisor.pickSnagLabel': 'Chọn phiếu lỗi cần phân tích',
  'teamwork.snagsWarranty.advisor.noSnagsHint':
    'Dự án chưa có phiếu lỗi nào. Hãy tạo lỗi ở tab Lỗi trước khi phân tích.',
  'teamwork.snagsWarranty.advisor.triggerBtn': 'Phân tích bảo hành với {gm}',
  'teamwork.snagsWarranty.advisor.refreshBtn': 'Phân tích lại với {gm}',
  'teamwork.snagsWarranty.advisor.loading': 'Đang chạy phân tích bảo hành cùng {gm}...',
  'teamwork.snagsWarranty.advisor.idleHint':
    'Chạm nút phía trên để {gm} đối chiếu thời hạn bảo hành, gợi ý điều phối và soạn phản hồi nháp. Chưa tốn hạn mức AI cho đến khi bạn bấm.',
  'teamwork.snagsWarranty.advisor.badgeAi': '{gm} (AI)',
  'teamwork.snagsWarranty.advisor.badgeDeterministic': 'Quy tắc cố định (Không AI)',
  'teamwork.snagsWarranty.advisor.taintedNotice':
    'Đề xuất do {gm} tổng hợp chỉ mang tính tham khảo. Con người luôn kiểm tra và xác nhận trước khi lưu kết luận, tạo lệnh thầu phụ, lập phát sinh hay gửi khách.',
  'teamwork.snagsWarranty.advisor.verdictHeading': 'Đánh giá phạm vi bảo hành',
  'teamwork.snagsWarranty.advisor.verdict.in_warranty': 'Trong phạm vi bảo hành',
  'teamwork.snagsWarranty.advisor.verdict.out_of_warranty': 'Ngoài phạm vi bảo hành',
  'teamwork.snagsWarranty.advisor.verdict.needs_inspection': 'Cần kiểm tra hiện trường',
  'teamwork.snagsWarranty.advisor.needsInspectionNote':
    'Kết luận cần kiểm tra hiện trường nên chưa thể ghi đè tự động lên phiếu lỗi.',
  'teamwork.snagsWarranty.advisor.applyVerdictBtn': 'Áp dụng kết luận bảo hành',
  'teamwork.snagsWarranty.advisor.applyVerdictConfirm':
    'Xác nhận cập nhật phiếu lỗi thành "{verdict}"?',
  'teamwork.snagsWarranty.advisor.alsoLinkWarranty':
    'Đồng thời gắn thẻ bảo hành {code} vào phiếu lỗi này',
  'teamwork.snagsWarranty.advisor.confirmActionBtn': 'Xác nhận',
  'teamwork.snagsWarranty.advisor.cancelActionBtn': 'Hủy',
  'teamwork.snagsWarranty.advisor.verdictAppliedFeedback': 'Đã áp dụng kết luận bảo hành cho phiếu lỗi.',
  'teamwork.snagsWarranty.advisor.dispatchHeading': 'Gợi ý điều phối xử lý',
  'teamwork.snagsWarranty.advisor.dispatchKindMember': 'Nhân sự nội bộ',
  'teamwork.snagsWarranty.advisor.dispatchKindSubcontractor': 'Nhà thầu phụ',
  'teamwork.snagsWarranty.advisor.assignMemberBtn': 'Giao phụ trách',
  'teamwork.snagsWarranty.advisor.assignMemberConfirm':
    'Xác nhận giao phiếu lỗi này cho {name}?',
  'teamwork.snagsWarranty.advisor.memberAssignedFeedback': 'Đã giao phiếu lỗi cho {name}.',
  'teamwork.snagsWarranty.advisor.prefillWoBtn': 'Điền sẵn lệnh thầu phụ',
  'teamwork.snagsWarranty.advisor.woPrefilledFeedback':
    'Đã điền sẵn thông tin nhà thầu phụ. Hãy kiểm tra và xác nhận trong tab Lỗi.',
  'teamwork.snagsWarranty.advisor.quoteHeading': 'Ước tính hạng mục ngoài bảo hành',
  'teamwork.snagsWarranty.advisor.quoteTotalLabel': 'Tổng ước tính nội bộ: {amount}',
  'teamwork.snagsWarranty.advisor.coCreateBtn': 'Tạo đề nghị phát sinh nháp',
  'teamwork.snagsWarranty.advisor.coAmountLabel': 'Đơn giá chào khách hàng ({currency})',
  'teamwork.snagsWarranty.advisor.coConfirmCheck':
    'Tôi xác nhận đơn giá chào khách và tạo đề nghị phát sinh nháp (chỉ mô tả phạm vi an toàn, không lộ chi phí nội bộ).',
  'teamwork.snagsWarranty.advisor.coSubmitBtn': 'Xác nhận tạo phát sinh nháp',
  'teamwork.snagsWarranty.advisor.coCreatedFeedback': 'Đã tạo đề nghị phát sinh nháp cho {code}.',
  'teamwork.snagsWarranty.advisor.coDraftTitle': 'Phát sinh ngoài bảo hành {code}',
  'teamwork.snagsWarranty.advisor.replyHeading': 'Nội dung phản hồi khách hàng (nháp)',
  'teamwork.snagsWarranty.advisor.replyNotice':
    'Hệ thống không bao giờ tự gửi tin nhắn. Hãy đọc kỹ và xác nhận chép sang bộ nhớ tạm để tự gửi.',
  'teamwork.snagsWarranty.advisor.copyReplyBtn': 'Xác nhận chép phản hồi nháp',
  'teamwork.snagsWarranty.advisor.replyConfirmTitle': 'Xác nhận chép nội dung phản hồi',
  'teamwork.snagsWarranty.advisor.replyConfirmBody':
    'Bạn đã đọc kỹ nội dung do {gm} soạn và muốn chép vào bộ nhớ tạm để tự gửi khách hàng?',
  'teamwork.snagsWarranty.advisor.copiedReplyFeedback': 'Đã chép nội dung phản hồi nháp vào bộ nhớ tạm.',
  'teamwork.snagsWarranty.advisor.flag.WITHIN_WARRANTY_WINDOW': 'Trong hạn bảo hành',
  'teamwork.snagsWarranty.advisor.flag.WARRANTY_EXPIRED': 'Hết hạn bảo hành',
  'teamwork.snagsWarranty.advisor.flag.WARRANTY_VOIDED_OR_CLOSED': 'Thẻ đã đóng/hủy',
  'teamwork.snagsWarranty.advisor.flag.NO_ACTIVE_WARRANTY': 'Chưa có thẻ hiệu lực',
  'teamwork.snagsWarranty.advisor.flag.OUT_OF_SCOPE_SIGNAL': 'Dấu hiệu ngoài phạm vi',
  'teamwork.snagsWarranty.advisor.flag.SLA_BREACHED': 'Quá SLA',
  'teamwork.snagsWarranty.advisor.flag.CRITICAL_DEFECT': 'Lỗi nghiêm trọng',
  'teamwork.snagsWarranty.advisor.flag.PORTAL_TAINTED_DEFECT': 'Nguồn cổng khách hàng',

  // Validation
  'teamwork.snagsWarranty.validation.requiredFields':
    'Vui lòng điền đủ các trường bắt buộc và không chứa ký tự điều khiển.',
  'teamwork.snagsWarranty.validation.invalidAmount':
    'Số tiền không hợp lệ (số thập phân dương tối đa 4 chữ số thập phân).',
  'teamwork.snagsWarranty.validation.invalidRetentionAmount':
    'Số tiền giữ lại không hợp lệ (số không âm tối đa 4 chữ số thập phân).',
  'teamwork.snagsWarranty.validation.invalidDate': 'Ngày phải theo định dạng YYYY-MM-DD hợp lệ.',
  'teamwork.snagsWarranty.validation.invalidDateRange':
    'Ngày kết thúc bảo hành phải bằng hoặc sau ngày bắt đầu.',
  'teamwork.snagsWarranty.validation.invalidSla': 'Số giờ SLA phải là số nguyên dương hợp lệ.',
  'teamwork.snagsWarranty.validation.invalidFxRate':
    'Tỷ giá quy đổi sang VND phải là số thập phân dương hợp lệ.',
  'teamwork.snagsWarranty.validation.confirmRequired':
    'Vui lòng đánh dấu ô xác nhận trước khi thực hiện thao tác này.',
} as const;

export const SNAGS_WARRANTY_MESSAGES_EN: Record<keyof typeof SNAGS_WARRANTY_MESSAGES_VI, string> = {
  'teamwork.snagsWarranty.trigger': 'Snags & Warranty',
  'teamwork.snagsWarranty.triggerA11y': 'Open snag punch list and warranty for project {name}',
  'teamwork.snagsWarranty.back': 'Back to project',
  'teamwork.snagsWarranty.title': 'Snags & Warranty',
  'teamwork.snagsWarranty.refresh': 'Refresh',
  'teamwork.snagsWarranty.loading': 'Loading snag list and warranty records...',
  'teamwork.snagsWarranty.aiOffHint':
    'Snag tracking, warranty records, retention holdback, and code lookup work in full even with AI turned off.',
  'teamwork.snagsWarranty.offlineBanner':
    'Offline or read-only mode. Showing encrypted snapshot saved at {time}; creating, updating, releasing retention, or invoking {gm} requires a live connection.',
  'teamwork.snagsWarranty.offlineNoCache':
    'Offline and no encrypted snag or warranty snapshot is cached for this project.',
  'teamwork.snagsWarranty.offlineWriteBlocked':
    'Offline or read-only mode. Reconnect to the server before performing this action.',
  'teamwork.snagsWarranty.cachedHint': 'Encrypted snapshot saved at {time}.',
  'teamwork.snagsWarranty.partialWarning':
    'Some snag or warranty sections could not finish loading. Pull to refresh or open on web.',
  'teamwork.snagsWarranty.truncatedBanner':
    'Showing {shown} of {total} snags due to load or offline cache limits. Refresh or open on the web to view all records.',
  'teamwork.snagsWarranty.warrantiesTruncatedBanner':
    'Showing the first {shown} warranty records due to offline cache limits. Reconnect and refresh to view all records.',
  'teamwork.snagsWarranty.errorGeneric': 'Could not load snags and warranties. Try again.',
  'teamwork.snagsWarranty.actionFailed': 'Action could not be completed. Try again.',
  'teamwork.snagsWarranty.conflictReload':
    'This record was updated elsewhere. The list has been refreshed.',
  'teamwork.snagsWarranty.forbidden': 'You do not have permission to perform this action.',
  'teamwork.snagsWarranty.managerOnlyHint': 'This action is restricted to project managers.',
  'teamwork.snagsWarranty.stepUpCancelled': 'Biometric or two-step verification was cancelled.',
  'teamwork.snagsWarranty.stepUpAccountMismatch':
    'Verified account does not match the signed-in session. Verify with the active account.',
  'teamwork.snagsWarranty.stepUpFailed':
    'Two-step verification could not complete. Check your connection and try again.',
  'teamwork.snagsWarranty.tabs.snags': 'Snags ({count})',
  'teamwork.snagsWarranty.tabs.warranties': 'Warranties ({count})',
  'teamwork.snagsWarranty.tabs.advisor': '{gm} Advisor',
  'teamwork.snagsWarranty.preHandoverBanner':
    'Pre-handover warning: {open} open pre-handover snags remain ({critical} critical). Resolve and verify before completing handover.',

  // Snags tab
  'teamwork.snagsWarranty.snag.summaryOpen': 'Open: {count}',
  'teamwork.snagsWarranty.snag.summaryInProgress': 'In progress: {count}',
  'teamwork.snagsWarranty.snag.summaryFixed': 'Fixed: {count}',
  'teamwork.snagsWarranty.snag.summaryVerified': 'Verified: {count}',
  'teamwork.snagsWarranty.snag.summaryCritical': 'Critical: {count}',
  'teamwork.snagsWarranty.snag.summarySlaBreached': 'SLA breached: {count}',
  'teamwork.snagsWarranty.snag.filterPhaseLabel': 'Phase',
  'teamwork.snagsWarranty.snag.phase.all': 'All',
  'teamwork.snagsWarranty.snag.phase.pre_handover': 'Pre-handover',
  'teamwork.snagsWarranty.snag.phase.post_handover': 'Post-handover',
  'teamwork.snagsWarranty.snag.filterStatusLabel': 'Status',
  'teamwork.snagsWarranty.snag.filterSeverityLabel': 'Severity',
  'teamwork.snagsWarranty.snag.severity.critical': 'Critical',
  'teamwork.snagsWarranty.snag.severity.major': 'Major',
  'teamwork.snagsWarranty.snag.severity.minor': 'Minor',
  'teamwork.snagsWarranty.snag.status.open': 'Open',
  'teamwork.snagsWarranty.snag.status.in_progress': 'In progress',
  'teamwork.snagsWarranty.snag.status.fixed': 'Fixed',
  'teamwork.snagsWarranty.snag.status.verified': 'Verified',
  'teamwork.snagsWarranty.snag.status.wont_fix': 'Wont fix',
  'teamwork.snagsWarranty.snag.verdict.unassessed': 'Unassessed',
  'teamwork.snagsWarranty.snag.verdict.covered': 'Covered',
  'teamwork.snagsWarranty.snag.verdict.out_of_scope': 'Out of scope',
  'teamwork.snagsWarranty.snag.verdict.billable_change': 'Billable change',
  'teamwork.snagsWarranty.snag.originPortal': 'Client portal report',
  'teamwork.snagsWarranty.snag.taintedNotice':
    'Submitted by a client via external portal. Verify on site before approving repairs or dispatching subcontractors.',
  'teamwork.snagsWarranty.snag.slaBreachedBadge': 'SLA breached',
  'teamwork.snagsWarranty.snag.photoAttached': 'Field photo: {name}',
  'teamwork.snagsWarranty.snag.photoAttachedFallback': 'Field photo attached',
  'teamwork.snagsWarranty.snag.resolvedPhotoAttached': 'Resolution photo attached',
  'teamwork.snagsWarranty.snag.locationLabel': 'Location: {location}',
  'teamwork.snagsWarranty.snag.dueLabel': 'Due: {date}',
  'teamwork.snagsWarranty.snag.assigneeLabel': 'Assignee: {name}',
  'teamwork.snagsWarranty.snag.linkedTaskBadge': 'Task linked',
  'teamwork.snagsWarranty.snag.linkedWoBadge': 'Work order dispatched',
  'teamwork.snagsWarranty.snag.emptyTitle': 'No snags match these filters',
  'teamwork.snagsWarranty.snag.emptyBody':
    'Log a new punch-list snag on site or adjust the active filters above.',
  'teamwork.snagsWarranty.snag.newBtn': '+ Log Snag',
  'teamwork.snagsWarranty.snag.closeFormBtn': 'Close form',
  'teamwork.snagsWarranty.snag.formTitleLabel': 'Snag title',
  'teamwork.snagsWarranty.snag.formTitlePlaceholder': 'For example: Water seepage at mechanical room wall...',
  'teamwork.snagsWarranty.snag.formLocationLabel': 'Site location (optional)',
  'teamwork.snagsWarranty.snag.formLocationPlaceholder': 'For example: Level 2, kitchen area...',
  'teamwork.snagsWarranty.snag.formDescLabel': 'Details (optional)',
  'teamwork.snagsWarranty.snag.formDescPlaceholder': 'Describe the defect and affected scope...',
  'teamwork.snagsWarranty.snag.formDueLabel': 'Due date YYYY-MM-DD (optional)',
  'teamwork.snagsWarranty.snag.formWarrantyLabel': 'Link warranty record (post-handover defect)',
  'teamwork.snagsWarranty.snag.formWarrantyNone': 'None (pre-handover snag)',
  'teamwork.snagsWarranty.snag.createSubmitBtn': 'Save snag',
  'teamwork.snagsWarranty.snag.createdFeedback': 'Created snag {code}.',
  'teamwork.snagsWarranty.snag.transitionToInProgress': 'Start work',
  'teamwork.snagsWarranty.snag.transitionToFixed': 'Mark fixed',
  'teamwork.snagsWarranty.snag.transitionToVerified': 'Verify fixed',
  'teamwork.snagsWarranty.snag.transitionToWontFix': 'Mark wont fix',
  'teamwork.snagsWarranty.snag.transitionNoteLabel': 'Resolution note (optional)',
  'teamwork.snagsWarranty.snag.transitionNotePlaceholder': 'Briefly note how it was resolved or why...',
  'teamwork.snagsWarranty.snag.transitionConfirmTitle': 'Confirm snag status change',
  'teamwork.snagsWarranty.snag.transitionConfirmBody':
    'Confirm moving snag {code} to "{status}"?',
  'teamwork.snagsWarranty.snag.transitionedFeedback': 'Updated status for {code}.',
  'teamwork.snagsWarranty.snag.linkTaskBtn': 'Link tracking task',
  'teamwork.snagsWarranty.snag.linkedTaskFeedback': 'Linked snag {code} to a project task.',
  'teamwork.snagsWarranty.snag.photoCaptureBtn': 'Take field photo',
  'teamwork.snagsWarranty.snag.photoLibraryBtn': 'Pick photo / PDF',
  'teamwork.snagsWarranty.snag.photoValidatedHint':
    'Valid file ({name}, {size}). Ready to upload to the snag linked task.',
  'teamwork.snagsWarranty.snag.photoQueuedFeedback':
    'Queued photo "{name}" for upload on the task linked to snag {code}.',
  'teamwork.snagsWarranty.snag.photoNeedTaskHint':
    'Link a tracking task to this snag first to upload mobile field photos.',
  'teamwork.snagsWarranty.snag.photoUnavailable': 'Camera or photo picker is unavailable on this device.',
  'teamwork.snagsWarranty.snag.photoPermissionDenied': 'Camera or photo library permission was denied.',
  'teamwork.snagsWarranty.snag.photoInvalid':
    'Invalid file. Only PNG, JPEG, WEBP, or PDF up to 10 MB is accepted.',
  'teamwork.snagsWarranty.snag.dispatchWoBtn': 'Dispatch subcontractor',
  'teamwork.snagsWarranty.snag.redispatchWoBtn': 'Re-dispatch subcontractor',
  'teamwork.snagsWarranty.snag.dispatchWoTitle': 'Dispatch subcontractor work order for {code}',
  'teamwork.snagsWarranty.snag.woVendorNameLabel': 'Subcontractor name',
  'teamwork.snagsWarranty.snag.woVendorNamePlaceholder': 'For example: Minh Tam HVAC Team',
  'teamwork.snagsWarranty.snag.woVendorKindPerson': 'Individual',
  'teamwork.snagsWarranty.snag.woVendorKindCompany': 'Company',
  'teamwork.snagsWarranty.snag.woAmountLabel': 'Agreed amount ({currency})',
  'teamwork.snagsWarranty.snag.woAmountLabelUnknown': 'Agreed amount (project currency)',
  'teamwork.snagsWarranty.snag.woVatLabel': 'VAT rate',
  'teamwork.snagsWarranty.snag.woDueLabel': 'Due date YYYY-MM-DD (optional)',
  'teamwork.snagsWarranty.snag.woScopeLabel': 'Work scope (optional)',
  'teamwork.snagsWarranty.snag.woConfirmCheck':
    'I confirm the subcontractor details and agreed price before issuing this work order.',
  'teamwork.snagsWarranty.snag.woSubmitBtn': 'Confirm & dispatch work order',
  'teamwork.snagsWarranty.snag.woDispatchedFeedback': 'Dispatched subcontractor work order for {code}.',
  'teamwork.snagsWarranty.snag.openAdvisorBtn': 'Open {gm} analysis',

  // Warranties & Retention tab
  'teamwork.snagsWarranty.warranty.qrLookupHeading': 'Quick Warranty QR / Code Lookup',
  'teamwork.snagsWarranty.warranty.qrLookupPlaceholder': 'Enter WAR-001, ID, or paste warranty portal URL...',
  'teamwork.snagsWarranty.warranty.qrPasteBtn': 'Paste',
  'teamwork.snagsWarranty.warranty.qrSearchBtn': 'Lookup',
  'teamwork.snagsWarranty.warranty.qrClearBtn': 'Clear',
  'teamwork.snagsWarranty.warranty.qrPasteEmpty': 'Clipboard is empty or unavailable.',
  'teamwork.snagsWarranty.warranty.qrInvalid':
    'Invalid warranty code or link. Enter a WAR-xxx code, UUID, or valid Ludy portal URL.',
  'teamwork.snagsWarranty.warranty.qrNotFound': 'No warranty record in this project matches that code.',
  'teamwork.snagsWarranty.warranty.qrNotFoundTruncated':
    'No match in the {shown} cached warranty records. Reconnect and refresh to search all project warranties.',
  'teamwork.snagsWarranty.warranty.qrPortalLinkNoCode':
    'Valid portal link, but it does not identify a specific warranty card. Enter a WAR-xxx code or ID to match a record in this project.',
  'teamwork.snagsWarranty.warranty.qrMatchedBanner': 'Matched warranty {code}: {title}.',
  'teamwork.snagsWarranty.warranty.portalCardHint':
    '{count} live client portal link(s) have the warranty card enabled. Paste a portal link from Share to copy or forward.',
  'teamwork.snagsWarranty.warranty.noPortalCardHint':
    'No live client portal link has the warranty card enabled yet. Enable it in Portal Share on web or mobile.',
  'teamwork.snagsWarranty.warranty.copyCardLinkBtn': 'Copy card link',
  'teamwork.snagsWarranty.warranty.shareCardBtn': 'Share warranty summary',
  'teamwork.snagsWarranty.warranty.copiedLinkFeedback': 'Copied validated warranty card link.',
  'teamwork.snagsWarranty.warranty.sharedCardFeedback': 'Opened native share sheet for warranty info.',
  'teamwork.snagsWarranty.warranty.copyShareFailed': 'Could not copy or share on this device.',
  'teamwork.snagsWarranty.warranty.summaryActive': 'Active: {count}',
  'teamwork.snagsWarranty.warranty.summaryExpiring': 'Expiring soon: {count}',
  'teamwork.snagsWarranty.warranty.summaryExpired': 'Expired: {count}',
  'teamwork.snagsWarranty.warranty.summaryRetentionHeld': 'Retention held: {amount}',
  'teamwork.snagsWarranty.warranty.state.active': 'Active',
  'teamwork.snagsWarranty.warranty.state.expiring_soon': 'Expiring soon',
  'teamwork.snagsWarranty.warranty.state.expired': 'Expired',
  'teamwork.snagsWarranty.warranty.state.closed': 'Closed',
  'teamwork.snagsWarranty.warranty.state.voided': 'Voided',
  'teamwork.snagsWarranty.warranty.daysRemaining': '{days}d left',
  'teamwork.snagsWarranty.warranty.daysExpired': '{days}d overdue',
  'teamwork.snagsWarranty.warranty.periodLabel': 'Coverage: {start} to {end}',
  'teamwork.snagsWarranty.warranty.slaLabel': 'Response SLA: {hours}h',
  'teamwork.snagsWarranty.warranty.slaResolutionLabel': 'Resolution SLA: {hours}h',
  'teamwork.snagsWarranty.warranty.openSnagsCount': 'Open linked snags: {count}',
  'teamwork.snagsWarranty.warranty.retentionHeading': 'Retention holdback',
  'teamwork.snagsWarranty.warranty.retentionAmountLabel': 'Retention amount: {amount}',
  'teamwork.snagsWarranty.warranty.retentionDueLabel': 'Release due: {date}',
  'teamwork.snagsWarranty.warranty.retentionStatus.none': 'No retention',
  'teamwork.snagsWarranty.warranty.retentionStatus.held': 'Held',
  'teamwork.snagsWarranty.warranty.retentionStatus.release_proposed': 'Release proposed',
  'teamwork.snagsWarranty.warranty.retentionStatus.released': 'Released',
  'teamwork.snagsWarranty.warranty.retentionStatus.forfeited': 'Forfeited',
  'teamwork.snagsWarranty.warranty.newBtn': '+ New Warranty',
  'teamwork.snagsWarranty.warranty.formTitleLabel': 'Warranty title',
  'teamwork.snagsWarranty.warranty.formTitlePlaceholder': 'For example: 12-month MEP installation warranty',
  'teamwork.snagsWarranty.warranty.formStartLabel': 'Start date (YYYY-MM-DD)',
  'teamwork.snagsWarranty.warranty.formEndLabel': 'End date (YYYY-MM-DD)',
  'teamwork.snagsWarranty.warranty.formSlaResponseLabel': 'Response SLA (hours)',
  'teamwork.snagsWarranty.warranty.formScopeLabel': 'Coverage scope (optional)',
  'teamwork.snagsWarranty.warranty.formScopePlaceholder': 'Describe covered items and exclusions...',
  'teamwork.snagsWarranty.warranty.formRetentionAmountLabel': 'Retention amount (0 if none)',
  'teamwork.snagsWarranty.warranty.formRetentionDueLabel': 'Retention release due YYYY-MM-DD (optional)',
  'teamwork.snagsWarranty.warranty.createSubmitBtn': 'Save warranty',
  'teamwork.snagsWarranty.warranty.createdFeedback': 'Created warranty {code}.',
  'teamwork.snagsWarranty.warranty.releaseBtn': 'Request retention release',
  'teamwork.snagsWarranty.warranty.releaseStepUpPrompt':
    'Confirm biometrics to propose retention holdback release for {code}',
  'teamwork.snagsWarranty.warranty.releaseFxLabel': 'FX rate to VND (required for non-VND)',
  'teamwork.snagsWarranty.warranty.releaseDateLabel': 'Voucher date (YYYY-MM-DD)',
  'teamwork.snagsWarranty.warranty.releaseConfirmCheck':
    'I verified warranty sign-off and confirm sending this retention release proposal to Finance.',
  'teamwork.snagsWarranty.warranty.releaseSubmitBtn': 'Confirm & submit to Finance (Step-Up)',
  'teamwork.snagsWarranty.warranty.releasedProposalFeedback':
    'Created Finance retention release proposal for {code} ({amount}).',
  'teamwork.snagsWarranty.warranty.markStatusBtn': 'Update retention status',
  'teamwork.snagsWarranty.warranty.markStatusStepUpPrompt':
    'Confirm biometrics to update retention holdback status for {code}',
  'teamwork.snagsWarranty.warranty.markStatusConfirmCheck':
    'I confirm changing the retention holdback status for this warranty.',
  'teamwork.snagsWarranty.warranty.markStatusSubmitBtn': 'Confirm update (Step-Up)',
  'teamwork.snagsWarranty.warranty.markStatusFeedback': 'Updated retention status for {code}.',
  'teamwork.snagsWarranty.warranty.spawnMaintenanceBtn': 'Spawn maintenance task',
  'teamwork.snagsWarranty.warranty.spawnedMaintenanceFeedback':
    'Created scheduled maintenance item for {code}.',
  'teamwork.snagsWarranty.warranty.emptyTitle': 'No warranty records yet',
  'teamwork.snagsWarranty.warranty.emptyBody':
    'Create a post-handover warranty record to track expiry countdown, SLA, and retention holdback.',

  // Click-only @{gm} Warranty Advisor tab
  'teamwork.snagsWarranty.advisor.heading': 'Warranty analysis with {gm}',
  'teamwork.snagsWarranty.advisor.subtitle':
    'Runs strictly on explicit manager tap. Works in full with AI off using deterministic checks.',
  'teamwork.snagsWarranty.advisor.pickSnagLabel': 'Select a snag to analyze',
  'teamwork.snagsWarranty.advisor.noSnagsHint':
    'No snags exist in this project yet. Log a snag in the Snags tab first.',
  'teamwork.snagsWarranty.advisor.triggerBtn': 'Analyze warranty with {gm}',
  'teamwork.snagsWarranty.advisor.refreshBtn': 'Re-analyze with {gm}',
  'teamwork.snagsWarranty.advisor.loading': 'Running warranty analysis with {gm}...',
  'teamwork.snagsWarranty.advisor.idleHint':
    'Tap above for {gm} to check warranty coverage, recommend dispatch, and draft a client reply. Zero AI usage until you tap.',
  'teamwork.snagsWarranty.advisor.badgeAi': '{gm} (AI)',
  'teamwork.snagsWarranty.advisor.badgeDeterministic': 'Deterministic (No AI)',
  'teamwork.snagsWarranty.advisor.taintedNotice':
    'Advisory output prepared by {gm} is for review only. A person always confirms before updating coverage, dispatching subcontractors, creating change orders, or messaging clients.',
  'teamwork.snagsWarranty.advisor.verdictHeading': 'Coverage assessment',
  'teamwork.snagsWarranty.advisor.verdict.in_warranty': 'In warranty',
  'teamwork.snagsWarranty.advisor.verdict.out_of_warranty': 'Out of warranty',
  'teamwork.snagsWarranty.advisor.verdict.needs_inspection': 'Needs inspection',
  'teamwork.snagsWarranty.advisor.needsInspectionNote':
    'On-site inspection is needed before overwriting the snag coverage verdict.',
  'teamwork.snagsWarranty.advisor.applyVerdictBtn': 'Apply coverage verdict',
  'teamwork.snagsWarranty.advisor.applyVerdictConfirm':
    'Confirm updating this snag coverage verdict to "{verdict}"?',
  'teamwork.snagsWarranty.advisor.alsoLinkWarranty':
    'Also link warranty record {code} to this snag',
  'teamwork.snagsWarranty.advisor.confirmActionBtn': 'Confirm',
  'teamwork.snagsWarranty.advisor.cancelActionBtn': 'Cancel',
  'teamwork.snagsWarranty.advisor.verdictAppliedFeedback': 'Applied coverage verdict to snag.',
  'teamwork.snagsWarranty.advisor.dispatchHeading': 'Dispatch recommendations',
  'teamwork.snagsWarranty.advisor.dispatchKindMember': 'Internal member',
  'teamwork.snagsWarranty.advisor.dispatchKindSubcontractor': 'Subcontractor',
  'teamwork.snagsWarranty.advisor.assignMemberBtn': 'Assign member',
  'teamwork.snagsWarranty.advisor.assignMemberConfirm':
    'Confirm assigning this snag to {name}?',
  'teamwork.snagsWarranty.advisor.memberAssignedFeedback': 'Assigned snag to {name}.',
  'teamwork.snagsWarranty.advisor.prefillWoBtn': 'Prefill work order',
  'teamwork.snagsWarranty.advisor.woPrefilledFeedback':
    'Prefilled subcontractor details. Review and confirm in the Snags tab.',
  'teamwork.snagsWarranty.advisor.quoteHeading': 'Out-of-warranty estimate lines',
  'teamwork.snagsWarranty.advisor.quoteTotalLabel': 'Internal estimate total: {amount}',
  'teamwork.snagsWarranty.advisor.coCreateBtn': 'Create draft change order',
  'teamwork.snagsWarranty.advisor.coAmountLabel': 'Client-facing billable amount ({currency})',
  'teamwork.snagsWarranty.advisor.coConfirmCheck':
    'I confirm the client-facing billable amount and creating a draft change order (client-safe scope only, excluding internal rates).',
  'teamwork.snagsWarranty.advisor.coSubmitBtn': 'Confirm draft change order',
  'teamwork.snagsWarranty.advisor.coCreatedFeedback': 'Created draft change order for {code}.',
  'teamwork.snagsWarranty.advisor.coDraftTitle': 'Out-of-warranty change order {code}',
  'teamwork.snagsWarranty.advisor.replyHeading': 'Client reply draft',
  'teamwork.snagsWarranty.advisor.replyNotice':
    'Ludy never auto-sends client messages. Review and confirm copying to clipboard to send yourself.',
  'teamwork.snagsWarranty.advisor.copyReplyBtn': 'Confirm & copy reply draft',
  'teamwork.snagsWarranty.advisor.replyConfirmTitle': 'Confirm copying reply draft',
  'teamwork.snagsWarranty.advisor.replyConfirmBody':
    'Have you reviewed the draft prepared by {gm} and want to copy it to your clipboard to send manually?',
  'teamwork.snagsWarranty.advisor.copiedReplyFeedback': 'Copied client reply draft to clipboard.',
  'teamwork.snagsWarranty.advisor.flag.WITHIN_WARRANTY_WINDOW': 'Within warranty window',
  'teamwork.snagsWarranty.advisor.flag.WARRANTY_EXPIRED': 'Warranty expired',
  'teamwork.snagsWarranty.advisor.flag.WARRANTY_VOIDED_OR_CLOSED': 'Warranty closed/voided',
  'teamwork.snagsWarranty.advisor.flag.NO_ACTIVE_WARRANTY': 'No active warranty',
  'teamwork.snagsWarranty.advisor.flag.OUT_OF_SCOPE_SIGNAL': 'Out-of-scope signal',
  'teamwork.snagsWarranty.advisor.flag.SLA_BREACHED': 'SLA breached',
  'teamwork.snagsWarranty.advisor.flag.CRITICAL_DEFECT': 'Critical defect',
  'teamwork.snagsWarranty.advisor.flag.PORTAL_TAINTED_DEFECT': 'Client portal origin',

  // Validation
  'teamwork.snagsWarranty.validation.requiredFields':
    'Fill in all required fields without control characters.',
  'teamwork.snagsWarranty.validation.invalidAmount':
    'Amount must be a valid positive decimal (up to 4 decimal places).',
  'teamwork.snagsWarranty.validation.invalidRetentionAmount':
    'Retention amount must be a valid non-negative decimal (up to 4 decimal places).',
  'teamwork.snagsWarranty.validation.invalidDate': 'Date must use YYYY-MM-DD format.',
  'teamwork.snagsWarranty.validation.invalidDateRange':
    'Warranty end date must be on or after the start date.',
  'teamwork.snagsWarranty.validation.invalidSla': 'SLA hours must be a valid positive integer.',
  'teamwork.snagsWarranty.validation.invalidFxRate':
    'Exchange rate to VND must be a valid positive decimal.',
  'teamwork.snagsWarranty.validation.confirmRequired':
    'Tick the confirmation checkbox before continuing.',
};
